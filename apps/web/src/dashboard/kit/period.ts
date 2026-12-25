const dayMs = 86_400_000;

export const rollingPeriods = [
  { value: "7d", label: "Last 7 days", days: 7 },
  { value: "30d", label: "Last 30 days", days: 30 },
  { value: "90d", label: "Last 90 days", days: 90 },
  { value: "12m", label: "Last 12 months", days: 365 },
] as const;

export const periods = [
  ...rollingPeriods,
  { value: "month", label: "This month" },
  { value: "last_month", label: "Last month" },
] as const;

export type PeriodSearch = {
  period?: (typeof periods)[number]["value"] | undefined;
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

/** The last day of a month such as 2026-12, or today while the month lasts. */
export function monthEnd(month: string) {
  const [year = 0, number = 0] = month.split("-").map(Number);
  return dayOf(Math.min(Date.UTC(year, number, 0), Date.now()));
}

function dateSearch(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time) && dayOf(time) === value) return value;
}

/** What is wrong with a custom range. A report needs both ends within a year, a list only one. */
export function datesError({ from, to }: PeriodSearch, report: boolean) {
  if (from && from > dayOf(Date.now())) return "The start can't be in the future.";
  if (from && to && to < from) return "The end can't be before the start.";
  if (!report) return;
  if (!from || !to) return "Choose a start and an end.";
  if (to > dayOf(Date.now())) return "The end can't be in the future.";
  // 366 days, so that a leap year fits.
  if (Date.parse(to) - Date.parse(from) >= 366 * dayMs) return "Choose a year or less.";
}

/** A report drops dates it can't cover. A list keeps them, so a bad link never reads as all time. */
export function periodSearch(search: Record<string, unknown>, report: boolean): PeriodSearch {
  const from = dateSearch(search.from);
  const to = dateSearch(search.to);
  if ((from || to) && !(report && datesError({ from, to }, report)))
    return { period: undefined, from, to };
  const period = periods.find(({ value }) => value === search.period)?.value;
  return { period, from: undefined, to: undefined };
}

/** The days of a calendar month or a custom range. A rolling period has none. */
export function periodDates({ period, from, to }: PeriodSearch, now = Date.now()) {
  if (period !== "month" && period !== "last_month") return { from, to };
  const month = dayOf(now).slice(0, 7);
  if (period === "month") return { from: `${month}-01`, to: dayOf(now) };
  const last = dayOf(Date.parse(`${month}-01`), -1);
  return { from: `${last.slice(0, 7)}-01`, to: last };
}

/** The period of a report: chosen days, or the last 30 when nothing is chosen. */
export function reportPeriod(search: PeriodSearch) {
  const { from, to } = periodDates(search);
  if (from && to) return { from, to };
  return { period: rollingPeriods.find(({ value }) => value === search.period)?.value ?? "30d" };
}

/** When a rolling period of a list starts: a calendar year back for 12 months. */
export function rollingStart(period: string | undefined, time: number) {
  const rolling = rollingPeriods.find(({ value }) => value === period);
  if (rolling?.value !== "12m") return rolling && shiftDays(time, -rolling.days);
  const start = new Date(time);
  const month = start.getUTCMonth();
  start.setUTCFullYear(start.getUTCFullYear() - 1);
  if (start.getUTCMonth() !== month) start.setUTCDate(0);
  return start.toISOString();
}

/** The dates of what the page shows now, to start a custom range from. */
export function shownDates(search: PeriodSearch, report: boolean) {
  const now = Date.now();
  const period = report ? reportPeriod(search).period : search.period;
  const rolling = rollingPeriods.find(({ value }) => value === period);
  if (!rolling) return periodDates(search);
  const from = report ? shiftDays(now, 1 - rolling.days) : rollingStart(period, now);
  return { from: from?.slice(0, 10), to: dayOf(now) };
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
