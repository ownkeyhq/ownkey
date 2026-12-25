import { z } from "zod";
import { addInterval } from "../licenses/dates";
import type { OpContext } from "./context";
import { nowIso } from "./shared";

const dayMs = 86_400_000;
const periodDays = { "7d": 7, "30d": 30, "90d": 90, "12m": 365 } as const;
/** A leap year. */
const maxDays = 366;

export const reportPeriod = z.enum(["7d", "30d", "90d", "12m"]);

/** The first and last UTC day of a report, in place of its period. */
export const reportDates = { from: z.iso.date().optional(), to: z.iso.date().optional() };

type ReportDates = { from?: string | undefined; to?: string | undefined };

export function withinYear({ from, to }: ReportDates) {
  if (from === undefined || to === undefined) return from === to;
  const span = Date.parse(to) - Date.parse(from);
  return span >= 0 && span < maxDays * dayMs;
}
export const withinYearMessage = "Give a first and a last day, at most 366 days in all.";

export function shiftDays(time: string, days: number): string {
  return new Date(Date.parse(time) + days * dayMs).toISOString();
}

/**
 * The time a report covers and the time it compares with. A range that starts on the 1st compares
 * with the same days of the months before it, any other with as many days right before it.
 */
export function reportWindow(
  ctx: OpContext,
  { period, ...dates }: ReportDates & { period: z.output<typeof reportPeriod> },
) {
  const now = nowIso(ctx);
  const today = now.slice(0, 10);
  if (dates.from === undefined || dates.to === undefined) {
    const days = periodDays[period];
    const from = shiftDays(`${today}T00:00:00.000Z`, 1 - days);
    return {
      period,
      days,
      from,
      to: now,
      previousFrom: shiftDays(from, -days),
      previousTo: shiftDays(now, -days),
      ongoing: true,
    };
  }
  // A browser whose clock runs ahead can already ask for tomorrow.
  const [last = today] = [dates.to, today].sort();
  const [first = last] = [dates.from, last].sort();
  const from = `${first}T00:00:00.000Z`;
  const ongoing = last === today;
  const to = ongoing ? now : `${last}T23:59:59.999Z`;
  const days = Math.floor((Date.parse(to) - Date.parse(from)) / dayMs) + 1;
  const [start, end] = [new Date(from), new Date(to)];
  const months =
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 +
    (end.getUTCMonth() - start.getUTCMonth()) +
    1;
  const nextDay = shiftDays(to, 1);
  const before = (time: string) =>
    start.getUTCDate() === 1 ? addInterval(time, "month", -months) : shiftDays(time, -days);
  return {
    period: null,
    days,
    from,
    to,
    previousFrom: before(from),
    // The end of a whole month compares with the end of another, whatever their lengths.
    previousTo:
      !ongoing && start.getUTCDate() === 1 && nextDay.slice(8, 10) === "01"
        ? shiftDays(before(nextDay), -1)
        : before(to),
    ongoing,
  };
}
