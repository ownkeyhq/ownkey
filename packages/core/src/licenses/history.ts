import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../ops/context";
import { addIntervalSql } from "./dates";
import { fullyRefunded } from "./ledger";

const dayMs = 86_400_000;
const never = "9999-12-31T23:59:59.999Z";

export type HistorySeries = "valid" | "expiring" | "disabled";

interface HistoryScope {
  sellerId: string;
  brand?: string | undefined;
  products?: readonly string[] | undefined;
  from: string;
  to: string;
  now: string;
}

export interface LicenseHistory {
  days: string[];
  byProduct: Map<string, Record<HistorySeries, number[]>>;
}

export async function validLicenseCounts(
  db: Db,
  scope: HistoryScope,
): Promise<{ date: string; count: number }[]> {
  const history = await licenseHistory(db, scope, { series: ["valid"] });
  const total = historyTotal(history, "valid");
  return history.days.map((date, index) => ({ date, count: total[index] ?? 0 }));
}

export function historyTotal({ days, byProduct }: LicenseHistory, series: HistorySeries) {
  const total = days.map(() => 0);
  for (const counts of byProduct.values()) {
    for (const [index, count] of counts[series].entries())
      total[index] = (total[index] ?? 0) + count;
  }
  return total;
}

export async function licenseHistory(
  db: Db,
  { sellerId, brand, products, from, to, now }: HistoryScope,
  { series, pastDue }: { series: readonly HistorySeries[]; pastDue?: SQL },
): Promise<LicenseHistory> {
  const start = Date.parse(from);
  const days: string[] = [];
  for (let day = start; day <= Date.parse(to); day += dayMs) {
    days.push(new Date(day).toISOString().slice(0, 10));
  }
  const instant = (date: string) =>
    new Date(Math.min(Date.parse(`${date}T23:59:59.999Z`), Date.parse(now))).toISOString();
  const first = instant(from);
  const last = instant(to);
  const catalog = sql`${brand === undefined ? sql`` : sql`AND p.brand_id = ${brand}`}
    ${products === undefined ? sql`` : sql`AND licenses.product_id IN (SELECT value FROM json_each(${JSON.stringify(products)}))`}`;
  const importedCoverage = addIntervalSql(
    sql.raw("pay.paid_at"),
    sql.raw("pl.interval"),
    sql.raw("pl.interval_count"),
  );
  const wanted = new Set(series);
  const parts: SQL[] = [];

  if (wanted.has("valid") || wanted.has("expiring")) {
    const merge = (name: string, source: string) =>
      sql.raw(`
      ${name}_ordered AS (
        SELECT id, product, lo, hi, max(hi) OVER (PARTITION BY id ORDER BY lo, hi
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS reach
        FROM ${source}
      ),
      ${name}_islands AS (
        SELECT id, product, lo, hi, sum(CASE WHEN reach IS NULL OR lo > reach THEN 1 ELSE 0 END)
          OVER (PARTITION BY id ORDER BY lo, hi ROWS UNBOUNDED PRECEDING) AS island
        FROM ${name}_ordered
      ),
      ${name} AS (
        SELECT product, min(lo) AS lo, max(hi) AS hi FROM ${name}_islands
        GROUP BY id, product, island
      )`);
    const edges = (name: string) => sql`
      SELECT ${name} AS series, product, 'open' AS edge, substr(lo, 1, 10) AS day,
        count(*) AS licenses
      FROM ${sql.raw(name)} GROUP BY product, substr(lo, 1, 10)
      UNION ALL
      SELECT ${name}, product, 'close', substr(hi, 1, 10), count(*)
      FROM ${sql.raw(name)} WHERE hi <= ${last} GROUP BY product, substr(hi, 1, 10)`;
    const window = sql`lo < hi AND lo <= ${last} AND hi > ${first}`;
    parts.push(sql`SELECT * FROM (
      WITH scope AS (
        SELECT licenses.id, licenses.product_id AS product, licenses.plan_id,
          licenses.paid_until, licenses.created_at AS born,
          coalesce(licenses.disabled_at, ${never}) AS gone,
          ${pastDue ?? sql`0`} AS past_due
        FROM licenses JOIN products p ON p.id = licenses.product_id AND p.seller_id = ${sellerId}
        WHERE licenses.seller_id = ${sellerId} AND licenses.created_at <= ${last}
          AND (licenses.disabled_at IS NULL OR licenses.disabled_at > ${first}) ${catalog}
      ),
      spans (id, lo, ends, voided) AS (
        SELECT s.id, min(lp.starts_at, coalesce(pay.paid_at, lp.created_at)),
          coalesce(lp.ends_at, ${never}), coalesce(lp.voided_at, ${never})
        FROM scope s JOIN license_periods lp ON lp.license_id = s.id
        LEFT JOIN payments pay ON pay.id = lp.payment_id
        UNION ALL
        SELECT s.id, pay.paid_at, min(coalesce(${importedCoverage}, ip.starts_at), ip.starts_at),
          ${never}
        FROM scope s JOIN plans pl ON pl.id = s.plan_id
        JOIN license_periods ip ON ip.id = 'per_' || substr(s.id, 5) AND ip.license_id = s.id
        JOIN payments pay INDEXED BY payments_license_idx ON pay.license_id = s.id
        WHERE ip.starts_at > ${first} AND pay.paid_at <= ${last}
          AND pay.imported_at IS NOT NULL AND pay.kind IN ('new', 'renewal')
          AND pay.paid_at < ip.starts_at AND NOT ${fullyRefunded(sql.raw("pay.id"))}
          AND NOT EXISTS (SELECT 1 FROM license_periods e
            WHERE e.license_id = s.id AND e.starts_at < ip.starts_at)
        UNION ALL
        SELECT s.id, s.born, coalesce(s.paid_until, ${never}), ${never}
        FROM scope s WHERE NOT EXISTS (SELECT 1 FROM license_periods lp WHERE lp.license_id = s.id)
      ),
      clipped AS (
        SELECT spans.id, s.product, s.past_due, max(spans.lo, s.born) AS lo,
          min(spans.ends, spans.voided, s.gone) AS hi,
          min(strftime('%Y-%m-%dT%H:%M:%fZ', spans.ends, '-30 days'), spans.voided, s.gone) AS far
        FROM spans JOIN scope s ON s.id = spans.id
      ),
      covered AS (SELECT id, product, lo, hi FROM clipped WHERE ${window}),
      blocking AS (
        SELECT id, product, lo, far AS hi FROM clipped WHERE lo < far AND lo <= ${last} AND far > ${first}
        UNION ALL
        SELECT id, product, max(lo, ${now}), hi FROM clipped WHERE past_due AND hi > ${now} AND ${window}
      ),
      ${merge("valid", "covered")},
      ${merge("blocked", "blocking")}
      ${edges("valid")}
      ${wanted.has("expiring") ? sql`UNION ALL ${edges("blocked")}` : sql``}
    )`);
  }
  if (wanted.has("disabled")) {
    parts.push(sql`SELECT 'disabled' AS series, licenses.product_id AS product, 'open' AS edge,
        substr(licenses.disabled_at, 1, 10) AS day, count(*) AS licenses
      FROM licenses JOIN products p ON p.id = licenses.product_id AND p.seller_id = ${sellerId}
      WHERE licenses.seller_id = ${sellerId} AND licenses.disabled_at <= ${last} ${catalog}
      GROUP BY licenses.product_id, substr(licenses.disabled_at, 1, 10)`);
  }

  const byProduct = new Map<string, Record<HistorySeries, number[]>>();
  if (!parts.length) return { days, byProduct };
  const edges = await db.all<{
    series: "valid" | "blocked" | "disabled";
    product: string;
    edge: "open" | "close";
    day: string;
    licenses: number;
  }>(sql.join(parts, sql` UNION ALL `));

  type Edge = "valid" | "blocked" | "disabled";
  const changes = new Map<string, Record<Edge, number[]>>();
  const blank = () => new Array<number>(days.length + 1).fill(0);
  for (const { series: name, product, edge, day, licenses } of edges) {
    const entry = changes.get(product) ?? { valid: blank(), blocked: blank(), disabled: blank() };
    changes.set(product, entry);
    const index = Math.max(0, Math.round((Date.parse(day) - start) / dayMs));
    const target = entry[name];
    target[index] = (target[index] ?? 0) + (edge === "open" ? licenses : -licenses);
  }
  const sweep = (deltas: number[]) => {
    let running = 0;
    return days.map((_, index) => {
      running += deltas[index] ?? 0;
      return running;
    });
  };
  for (const [product, deltas] of changes) {
    const valid = sweep(deltas.valid);
    const blocked = sweep(deltas.blocked);
    byProduct.set(product, {
      valid,
      expiring: wanted.has("expiring")
        ? valid.map((count, index) => count - (blocked[index] ?? 0))
        : days.map(() => 0),
      disabled: sweep(deltas.disabled),
    });
  }
  return { days, byProduct };
}
