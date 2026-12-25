import { type SQL, sql } from "drizzle-orm";
import { hasColumn } from "../db/migrated";

/**
 * A license enabled again and a site activated again clear the date they went off. Their earlier
 * off times stay in a JSON column as [[from, to], ...], oldest first, for the daily counts.
 */
export function keepsOffSpans(d1: D1Database): Promise<boolean> {
  // One migration adds the column to activations first, then to licenses.
  return hasColumn(d1, "licenses", "disabled_spans");
}

export function missingOffSpans(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (/no such column: \S*(disabled|inactive)_spans/.test(cause.message)) return true;
  }
  return false;
}

/**
 * The spans with one that ends now. One inside a single UTC day changes no daily count, unless the
 * site was off when first seen: an imported site that was on counts from before its import.
 */
export function withOffSpan(spans: SQL, from: SQL, now: string, firstSeen = sql`NULL`) {
  return sql`CASE WHEN substr(${from}, 1, 10) < ${now.slice(0, 10)} OR ${from} = ${firstSeen}
    THEN json_insert(coalesce(${spans}, '[]'), '$[#]', json_array(${from}, ${now})) ELSE ${spans} END`;
}

/** Cuts each row's lo to hi into the pieces between the spans in its `off` column. */
export function livePieces(table: string, columns: readonly string[]) {
  const kept = columns.map((column) => `${table}.${column}`).join(", ");
  return sql.raw(`
    SELECT ${kept}, lo, coalesce(json_extract(off, '$[0][0]'), hi) AS hi FROM ${table}
    UNION ALL
    SELECT ${kept}, json_extract(span.value, '$[1]'),
      coalesce(json_extract(off, '$[' || (span.key + 1) || '][0]'), hi)
    FROM ${table} JOIN json_each(${table}.off) span`);
}
