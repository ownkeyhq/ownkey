import { sql } from "drizzle-orm";
import type { Db } from "../ops/context";
import { addIntervalSql } from "./dates";

const dayMs = 86_400_000;
const never = "9999-12-31T23:59:59.999Z";

interface HistoryScope {
  sellerId: string;
  brand?: string | undefined;
  from: string;
  to: string;
  now: string;
}

export async function validLicenseCounts(
  db: Db,
  { sellerId, brand, from, to, now }: HistoryScope,
): Promise<{ date: string; count: number }[]> {
  const start = Date.parse(from);
  const days: string[] = [];
  for (let day = start; day <= Date.parse(to); day += dayMs) {
    days.push(new Date(day).toISOString().slice(0, 10));
  }
  const instant = (date: string) =>
    new Date(Math.min(Date.parse(`${date}T23:59:59.999Z`), Date.parse(now))).toISOString();
  const first = instant(from);
  const last = instant(to);
  const brandOnly = brand === undefined ? sql`` : sql`AND p.brand_id = ${brand}`;
  const importedCoverage = addIntervalSql(
    sql.raw("pay.paid_at"),
    sql.raw("pl.interval"),
    sql.raw("pl.interval_count"),
  );

  const edges = await db.all<{ edge: "open" | "close"; day: string; licenses: number }>(sql`
    WITH scope AS (
      SELECT l.id, l.plan_id, l.paid_until, l.created_at AS born,
        coalesce(l.disabled_at, ${never}) AS gone
      FROM licenses l JOIN products p ON p.id = l.product_id AND p.seller_id = ${sellerId}
      WHERE l.seller_id = ${sellerId} AND l.created_at <= ${last}
        AND (l.disabled_at IS NULL OR l.disabled_at > ${first}) ${brandOnly}
    ),
    spans (id, born, gone, lo, hi) AS (
      SELECT s.id, s.born, s.gone, min(lp.starts_at, coalesce(pay.paid_at, lp.created_at)),
        min(coalesce(lp.ends_at, ${never}), coalesce(lp.voided_at, ${never}))
      FROM scope s JOIN license_periods lp ON lp.license_id = s.id
      LEFT JOIN payments pay ON pay.id = lp.payment_id
      UNION ALL
      SELECT s.id, s.born, s.gone, pay.paid_at,
        min(coalesce(${importedCoverage}, ip.starts_at), ip.starts_at)
      FROM scope s JOIN plans pl ON pl.id = s.plan_id
      JOIN license_periods ip ON ip.id = 'per_' || substr(s.id, 5) AND ip.license_id = s.id
      JOIN payments pay ON pay.license_id = s.id AND pay.seller_id = ${sellerId}
      WHERE pay.imported_at IS NOT NULL AND pay.kind IN ('new', 'renewal')
        AND pay.paid_at < ip.starts_at
        AND NOT (EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = pay.id)
          AND (SELECT sum(r.amount) FROM refunds r WHERE r.payment_id = pay.id) >= pay.amount)
        AND NOT EXISTS (SELECT 1 FROM license_periods e
          WHERE e.license_id = s.id AND e.starts_at < ip.starts_at)
      UNION ALL
      SELECT s.id, s.born, s.gone, s.born, coalesce(s.paid_until, ${never})
      FROM scope s WHERE NOT EXISTS (SELECT 1 FROM license_periods lp WHERE lp.license_id = s.id)
    ),
    clipped AS (
      SELECT id, max(lo, born) AS lo, min(hi, gone) AS hi FROM spans
    ),
    ordered AS (
      SELECT id, lo, hi, max(hi) OVER (PARTITION BY id ORDER BY lo, hi
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS reach
      FROM clipped WHERE lo < hi AND lo <= ${last} AND hi > ${first}
    ),
    islands AS (
      SELECT id, lo, hi, sum(CASE WHEN reach IS NULL OR lo > reach THEN 1 ELSE 0 END)
        OVER (PARTITION BY id ORDER BY lo, hi ROWS UNBOUNDED PRECEDING) AS island
      FROM ordered
    ),
    merged AS (SELECT min(lo) AS lo, max(hi) AS hi FROM islands GROUP BY id, island)
    SELECT 'open' AS edge, substr(lo, 1, 10) AS day, count(*) AS licenses
    FROM merged GROUP BY substr(lo, 1, 10)
    UNION ALL
    SELECT 'close', substr(hi, 1, 10), count(*)
    FROM merged WHERE hi <= ${last} GROUP BY substr(hi, 1, 10)
  `);

  const changes = new Array<number>(days.length + 1).fill(0);
  for (const { edge, day, licenses } of edges) {
    const index = Math.max(0, Math.round((Date.parse(day) - start) / dayMs));
    changes[index] = (changes[index] ?? 0) + (edge === "open" ? licenses : -licenses);
  }
  let running = 0;
  return days.map((date, index) => {
    running += changes[index] ?? 0;
    return { date, count: running };
  });
}
