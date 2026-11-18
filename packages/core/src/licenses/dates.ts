import { type SQL, sql } from "drizzle-orm";

export type Interval = "month" | "year";

function monthsOf(interval: Interval, count: number): number {
  return interval === "year" ? count * 12 : count;
}

function daysIn(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

export function addInterval(iso: string, interval: Interval, count: number): string {
  const d = new Date(iso);
  const total = d.getUTCMonth() + monthsOf(interval, count);
  const year = d.getUTCFullYear() + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const day = Math.min(d.getUTCDate(), daysIn(year, month));
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      d.getUTCHours(),
      d.getUTCMinutes(),
      d.getUTCSeconds(),
      d.getUTCMilliseconds(),
    ),
  ).toISOString();
}

// SQLite's 'floor' modifier clamps an overflowing day to the end of the month instead of
// rolling into the next one.
export function addIntervalSql(base: SQL, interval: SQL, count: SQL): SQL {
  return sql`CASE WHEN ${interval} IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ${base}, '+' || ((CASE ${interval} WHEN 'year' THEN 12 ELSE 1 END) * ${count}) || ' months', 'floor') END`;
}

export function isoOf(value: string): string {
  return new Date(value).toISOString();
}
