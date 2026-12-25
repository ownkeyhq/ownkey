import { type SQL, sql } from "drizzle-orm";
import type { OpContext } from "../ops/context";
import { eddLicenseRef } from "../providers/edd/connection";
import { eddOrderLicenseRef } from "../providers/edd/write-history";
import { addIntervalSql } from "./dates";
import { fullyRefunded } from "./ledger";
import { keepsOffSpans, livePieces } from "./off-spans";

const dayMs = 86_400_000;
const never = "9999-12-31T23:59:59.999Z";

export type HistorySeries = "valid" | "expiring" | "disabled";

type HistoryDb = Pick<OpContext, "db" | "d1">;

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
  ctx: HistoryDb,
  scope: HistoryScope,
): Promise<{ date: string; count: number }[]> {
  const history = await licenseHistory(ctx, scope, { series: ["valid"] });
  const total = historyTotal(history, "valid");
  return history.days.map((date, index) => ({ date, count: total[index] ?? 0 }));
}

export async function productionSiteCounts(
  { db, d1 }: HistoryDb,
  { sellerId, brand, from, to, now }: Omit<HistoryScope, "products">,
): Promise<{ date: string; count: number }[]> {
  const { start, days, first, last } = historyWindow(from, to, now);
  const spans = (await keepsOffSpans(d1)) ? sql`a.inactive_spans` : sql`NULL`;
  const importedAtSourceStart = sql`l.source = 'edd'
    AND coalesce(json_extract(${spans}, '$[0][0]'), a.deactivated_at, ${never}) > a.first_seen_at
    AND EXISTS (
      SELECT 1 FROM external_refs ref
      WHERE ref.target_id = l.id AND ref.seller_id = l.seller_id AND ref.kind = ${eddLicenseRef}
        AND ref.created_at = a.first_seen_at
    )`;
  const edges = await db.all<{ edge: "open" | "close"; day: string; sites: number }>(sql`
    WITH spans AS (
      SELECT a.license_id AS license, a.product_id AS product, a.site_url_normalized AS site,
        CASE WHEN ${importedAtSourceStart} THEN min(l.created_at, a.first_seen_at)
          ELSE a.first_seen_at END AS lo,
        coalesce(a.deactivated_at, ${never}) AS hi, ${spans} AS off
      FROM activations a
      JOIN products p ON p.id = a.product_id AND p.seller_id = ${sellerId}
      JOIN licenses l ON l.id = a.license_id
      WHERE a.seller_id = ${sellerId} AND a.kind = 'production'
        AND (a.deactivated_at IS NULL OR a.deactivated_at > ${first})
        ${brand === undefined ? sql`` : sql`AND p.brand_id = ${brand}`}
    ),
    live AS (${livePieces("spans", ["license", "product", "site"])}),
    ordered AS (
      SELECT license, product, site, lo, hi, max(hi) OVER (PARTITION BY license, product, site
        ORDER BY lo, hi ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS reach
      FROM live WHERE lo < hi
    ),
    islands AS (
      SELECT license, product, site, lo, hi,
        sum(CASE WHEN reach IS NULL OR lo > reach THEN 1 ELSE 0 END) OVER (
          PARTITION BY license, product, site ORDER BY lo, hi ROWS UNBOUNDED PRECEDING) AS island
      FROM ordered
    ),
    sites AS (
      SELECT min(lo) AS lo, max(hi) AS hi FROM islands GROUP BY license, product, site, island
    )
    SELECT 'open' AS edge, substr(lo, 1, 10) AS day, count(*) AS sites
    FROM sites WHERE lo <= ${last} GROUP BY substr(lo, 1, 10)
    UNION ALL
    SELECT 'close', substr(hi, 1, 10), count(*)
    FROM sites WHERE lo <= ${last} AND hi <= ${last} GROUP BY substr(hi, 1, 10)`);
  const deltas = new Array<number>(days.length).fill(0);
  for (const { edge, day, sites } of edges) {
    const index = Math.max(0, Math.round((Date.parse(day) - start) / dayMs));
    deltas[index] = (deltas[index] ?? 0) + (edge === "open" ? sites : -sites);
  }
  let count = 0;
  return days.map((date, index) => {
    count += deltas[index] ?? 0;
    return { date, count };
  });
}

function historyWindow(from: string, to: string, now: string) {
  const start = Date.parse(from);
  const days: string[] = [];
  for (let day = start; day <= Date.parse(to); day += dayMs) {
    days.push(new Date(day).toISOString().slice(0, 10));
  }
  const instant = (date: string) =>
    new Date(Math.min(Date.parse(`${date}T23:59:59.999Z`), Date.parse(now))).toISOString();
  return { start, days, first: instant(from), last: instant(to) };
}

export function historyTotal({ days, byProduct }: LicenseHistory, series: HistorySeries) {
  const total = days.map(() => 0);
  for (const counts of byProduct.values()) {
    for (const [index, count] of counts[series].entries())
      total[index] = (total[index] ?? 0) + count;
  }
  return total;
}

/**
 * When a disabled row of `licenses` went off. An import disables on its own date, so such a license
 * counts from its latest refund, else from the end of its last period, else from its creation.
 */
export function disabledSince() {
  const importDisable = sql`licenses.enabled_at IS NULL AND licenses.disabled_reason = 'manual' AND (
    (licenses.source = 'edd' AND EXISTS (
      SELECT 1 FROM external_refs ref
      WHERE ref.seller_id = licenses.seller_id AND ref.target_id = licenses.id
        AND ref.kind = ${eddLicenseRef} AND ref.created_at = licenses.disabled_at
    )) OR (licenses.source = 'lemonsqueezy' AND EXISTS (
      SELECT 1 FROM license_periods imported
      WHERE imported.id = 'per_' || substr(licenses.id, 5) AND imported.license_id = licenses.id
        AND licenses.disabled_at IN (imported.created_at, imported.updated_at)
    ))
  )`;
  const latestRefund = sql`(SELECT max(r.refunded_at) FROM refunds r WHERE r.payment_id IN (
    SELECT pay.id FROM payments pay WHERE pay.license_id = licenses.id
    UNION ALL
    SELECT pay.id FROM external_refs ref JOIN payments pay ON pay.connection_id = ref.connection_id
      AND pay.external_payment_id = 'edd-order:' || substr(ref.external_id, 1, instr(ref.external_id, ':') - 1)
      AND pay.seller_id = ref.seller_id AND pay.license_id IS NULL
    WHERE licenses.source = 'edd' AND ref.target_id = licenses.id
      AND ref.seller_id = licenses.seller_id AND ref.kind = ${eddOrderLicenseRef}
  ))`;
  return sql`CASE WHEN ${importDisable} THEN min(licenses.disabled_at, coalesce(
      ${latestRefund},
      (SELECT lp.ends_at FROM license_periods lp
        WHERE lp.license_id = licenses.id AND lp.voided_at IS NULL
        ORDER BY lp.starts_at DESC, lp.id DESC LIMIT 1),
      licenses.created_at
    )) ELSE licenses.disabled_at END`;
}

export async function licenseHistory(
  { db, d1 }: HistoryDb,
  { sellerId, brand, products, from, to, now }: HistoryScope,
  { series, pastDue }: { series: readonly HistorySeries[]; pastDue?: SQL },
): Promise<LicenseHistory> {
  const { start, days, first, last } = historyWindow(from, to, now);
  const catalog = sql`${brand === undefined ? sql`` : sql`AND p.brand_id = ${brand}`}
    ${products === undefined ? sql`` : sql`AND licenses.product_id IN (SELECT value FROM json_each(${JSON.stringify(products)}))`}`;
  const importedCoverage = addIntervalSql(
    sql.raw("pay.paid_at"),
    sql.raw("pl.interval"),
    sql.raw("pl.interval_count"),
  );
  const wanted = new Set(series);
  const disableDate = wanted.has("disabled")
    ? sql`CASE WHEN licenses.disabled_at <= ${last} THEN ${disabledSince()} ELSE licenses.disabled_at END`
    : sql`licenses.disabled_at`;
  const keepsSpans = await keepsOffSpans(d1);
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
          licenses.paid_until, licenses.created_at AS lo,
          coalesce(${disableDate}, ${never}) AS hi,
          ${keepsSpans ? sql`licenses.disabled_spans` : sql`NULL`} AS off,
          ${pastDue ?? sql`0`} AS past_due
        FROM licenses JOIN products p ON p.id = licenses.product_id AND p.seller_id = ${sellerId}
        WHERE licenses.seller_id = ${sellerId} AND licenses.created_at <= ${last}
          AND (licenses.disabled_at IS NULL OR licenses.disabled_at > ${first}) ${catalog}
      ),
      live AS (${livePieces("scope", ["id", "product", "past_due"])}),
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
        SELECT s.id, s.lo, coalesce(s.paid_until, ${never}), ${never}
        FROM scope s WHERE NOT EXISTS (SELECT 1 FROM license_periods lp WHERE lp.license_id = s.id)
      ),
      clipped AS (
        SELECT spans.id, live.product, live.past_due, max(spans.lo, live.lo) AS lo,
          min(spans.ends, spans.voided, live.hi) AS hi,
          min(strftime('%Y-%m-%dT%H:%M:%fZ', spans.ends, '-30 days'), spans.voided, live.hi) AS far
        FROM spans JOIN live ON live.id = spans.id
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
        substr(${disableDate}, 1, 10) AS day, count(*) AS licenses
      FROM licenses JOIN products p ON p.id = licenses.product_id AND p.seller_id = ${sellerId}
      WHERE licenses.seller_id = ${sellerId} AND licenses.disabled_at <= ${last} ${catalog}
      GROUP BY licenses.product_id, day`);
    if (keepsSpans) {
      for (const [edge, end] of [
        ["open", sql`json_extract(off.value, '$[0]')`],
        ["close", sql`json_extract(off.value, '$[1]')`],
      ] as const) {
        parts.push(sql`SELECT 'disabled' AS series, licenses.product_id AS product, ${edge} AS edge,
            substr(${end}, 1, 10) AS day, count(*) AS licenses
          FROM licenses JOIN products p ON p.id = licenses.product_id AND p.seller_id = ${sellerId}
          JOIN json_each(licenses.disabled_spans) off
          WHERE licenses.seller_id = ${sellerId} AND ${end} <= ${last} ${catalog}
          GROUP BY licenses.product_id, day`);
      }
    }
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
