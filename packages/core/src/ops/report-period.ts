import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { connections, licenses, payments, products } from "../db/schema";
import { addInterval } from "../licenses/dates";
import type { OpContext } from "./context";
import { oldestReportDay, type ReportBucket } from "./report-buckets";
import { paymentOfBrand } from "./seller-revenue";
import { nowIso } from "./shared";

const dayMs = 86_400_000;
const periodDays = { "7d": 7, "30d": 30, "90d": 90, "12m": 365 } as const;

export const reportPeriod = z.enum(["7d", "30d", "90d", "12m"]);
type RollingPeriod = z.output<typeof reportPeriod>;

/** What a dashboard report can cover. All time starts at the seller's first payment or license. */
export const dashboardPeriod = z.enum([...reportPeriod.options, "all"]).default("30d");

/** The first and last UTC day of a report, in place of its period. */
export const reportDates = { from: z.iso.date().optional(), to: z.iso.date().optional() };

type ReportDates = { from?: string | undefined; to?: string | undefined };

export function wholeRange({ from, to }: ReportDates) {
  if (from === undefined || to === undefined) return from === to;
  return from >= oldestReportDay && from <= to;
}
export const wholeRangeMessage = `Give a first and a last day, from ${oldestReportDay} on.`;

/** The day of the first payment or license, or today without any. */
export async function firstDay(ctx: OpContext, brand: string | undefined) {
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const [[payment], [license]] = await db.batch([
    db
      .select({ at: payments.paidAt })
      .from(payments)
      .innerJoin(
        connections,
        and(eq(connections.id, payments.connectionId), eq(connections.sellerId, sellerId)),
      )
      .where(and(eq(payments.sellerId, sellerId), brand ? paymentOfBrand(brand) : undefined))
      .orderBy(asc(payments.paidAt))
      .limit(1),
    db
      .select({ at: licenses.createdAt })
      .from(licenses)
      .innerJoin(
        products,
        and(eq(products.id, licenses.productId), eq(products.sellerId, sellerId)),
      )
      .where(and(eq(licenses.sellerId, sellerId), brand ? eq(products.brandId, brand) : undefined))
      .orderBy(asc(licenses.createdAt))
      .limit(1),
  ]);
  const [first = ""] = [payment?.at, license?.at, nowIso(ctx)]
    .flatMap((at) => (at ? [at.slice(0, 10)] : []))
    .sort();
  if (first < oldestReportDay) return oldestReportDay;
  return first;
}

export function shiftDays(time: string, days: number): string {
  return new Date(Date.parse(time) + days * dayMs).toISOString();
}

/** The window of a dashboard report, which can also cover all time. */
export async function dashboardWindow(
  ctx: OpContext,
  brand: string | undefined,
  { period, ...dates }: ReportDates & { period: z.output<typeof dashboardPeriod> },
) {
  if (period !== "all" || dates.from !== undefined)
    return reportWindow(ctx, { period: period === "all" ? "30d" : period, ...dates });
  const chosen = { from: await firstDay(ctx, brand), to: nowIso(ctx).slice(0, 10) };
  return reportWindow(ctx, { period: "30d", ...chosen });
}

/**
 * The time a report covers and the time it compares with. A range that starts on the 1st compares
 * with the same days of the months before it, any other with as many days right before it.
 */
export function reportWindow(
  ctx: OpContext,
  { period, ...dates }: ReportDates & { period: RollingPeriod },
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
      comparedDay: (day: string) => shiftDays(day, days).slice(0, 10),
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
  const byMonth = start.getUTCDate() === 1;
  const before = (time: string) =>
    byMonth ? addInterval(time, "month", -months) : shiftDays(time, -days);
  return {
    period: null,
    days,
    from,
    to,
    previousFrom: before(from),
    // The end of a whole month compares with the end of another, whatever their lengths.
    previousTo:
      !ongoing && byMonth && nextDay.slice(8, 10) === "01"
        ? shiftDays(before(nextDay), -1)
        : before(to),
    ongoing,
    /**
     * The day of this report that a day of the earlier period is drawn over. 31 October has none in
     * November: it goes with the last week or month, and a daily chart leaves it out.
     */
    comparedDay: (day: string, bucket: ReportBucket) => {
      if (!byMonth) return shiftDays(day, days).slice(0, 10);
      const compared = addInterval(day, "month", months).slice(0, 10);
      return bucket === "day" && compared.slice(8) !== day.slice(8, 10) ? undefined : compared;
    },
  };
}
