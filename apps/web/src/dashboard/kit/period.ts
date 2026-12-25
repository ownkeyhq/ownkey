import { oldestReportDay } from "@ownkey/core/report-buckets";

const dayMs = 86_400_000;

export const rollingPeriods = [
  { value: "7d", label: "Last 7 days", days: 7 },
  { value: "30d", label: "Last 30 days", days: 30 },
  { value: "90d", label: "Last 90 days", days: 90 },
  { value: "12m", label: "Last 12 months", days: 365 },
] as const;

export const periods = [
  ...rollingPeriods,
  { value: "mtd", label: "Month to date" },
  { value: "last_month", label: "Last month" },
  { value: "qtd", label: "Quarter to date" },
  { value: "ytd", label: "Year to date" },
  { value: "last_year", label: "Last year" },
  { value: "all", label: "All time" },
] as const;

export type Period = (typeof periods)[number]["value"];
export type Days = { from: string; to: string };
export type PeriodSearch = {
  period?: Period | undefined;
  /** The first and last UTC day of a custom range, in place of a period. */
  from?: string | undefined;
  to?: string | undefined;
};

export function shiftDays(time: number, days: number) {
  return new Date(time + days * dayMs).toISOString();
}

/** The UTC day `days` after a time. */
export function dayOf(time: number, days = 0) {
  return shiftDays(time, days).slice(0, 10);
}

function dateSearch(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time) && dayOf(time) === value) return value;
}

/** A report drops dates it can't cover. A list keeps them, so a bad link never reads as all time. */
export function periodSearch(search: Record<string, unknown>, report: boolean): PeriodSearch {
  let from = dateSearch(search.from);
  let to = dateSearch(search.to);
  if (from && to && from > to) [from, to] = [to, from];
  const covered = from && to && from >= oldestReportDay && to <= dayOf(Date.now());
  if (report ? covered : from || to) return { period: undefined, from, to };
  const period = periods.find(({ value }) => value === search.period)?.value;
  return { period, from: undefined, to: undefined };
}

/** The UTC days of a period or a custom range. All time has no first day. */
export function periodDates({ period, from, to }: PeriodSearch, now = Date.now()) {
  if (period === undefined) return { from, to };
  const today = dayOf(now);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7)) - 1;
  const day = (...date: [number, number, number]) => dayOf(Date.UTC(...date));
  switch (period) {
    case "mtd":
      return { from: day(year, month, 1), to: today };
    case "last_month":
      return { from: day(year, month - 1, 1), to: day(year, month, 0) };
    case "qtd":
      return { from: day(year, month - (month % 3), 1), to: today };
    case "ytd":
      return { from: day(year, 0, 1), to: today };
    case "last_year":
      return { from: day(year - 1, 0, 1), to: day(year - 1, 11, 31) };
    case "all":
      return { from: undefined, to: today };
    default: {
      const days = rollingPeriods.find(({ value }) => value === period)?.days ?? 1;
      return { from: dayOf(now, 1 - days), to: today };
    }
  }
}

/** What a report asks for: chosen days, or a period the server works out. */
export function reportPeriod(search: PeriodSearch) {
  const period = search.period ?? "30d";
  if (search.period === undefined && search.from && search.to)
    return { from: search.from, to: search.to };
  if (period === "all") return { period };
  const rolling = rollingPeriods.find(({ value }) => value === period);
  if (rolling) return { period: rolling.value };
  const { from, to } = periodDates({ period });
  return from && to ? { from, to } : { period: "30d" as const };
}

const range = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export function formatDates(from: string | undefined, to: string | undefined) {
  if (from && to) return range.formatRange(new Date(from), new Date(to));
  if (from) return `From ${range.format(new Date(from))}`;
  return to ? `Until ${range.format(new Date(to))}` : "";
}

const shortDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

export function formatShortDate(date: string) {
  return shortDate.format(new Date(date));
}

/** A day in words, with its year unless that is the current one. */
export function formatDay(date: string) {
  return date.slice(0, 4) === dayOf(Date.now()).slice(0, 4)
    ? formatShortDate(date)
    : range.format(new Date(date));
}
