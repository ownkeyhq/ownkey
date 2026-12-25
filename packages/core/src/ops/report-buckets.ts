export const reportBuckets = ["day", "week", "month"] as const;
export type ReportBucket = (typeof reportBuckets)[number];

/** The oldest day a report can start on, so a mistyped year never asks for centuries of days. */
export const oldestReportDay = "2000-01-01";

const dayMs = 86_400_000;
const maxPoints = 400;

/** Which UTC day, week from Monday or calendar month a date falls in, counted from 1970. */
export function bucketNumber(date: string, bucket: ReportBucket) {
  if (bucket === "month") return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
  const day = Math.floor(Date.parse(date.slice(0, 10)) / dayMs);
  // 1 January 1970 was a Thursday.
  return bucket === "day" ? day : Math.floor((day + 3) / 7);
}

function pointCount(from: string, to: string, bucket: ReportBucket) {
  return bucketNumber(to, bucket) - bucketNumber(from, bucket) + 1;
}

/** Whether a chart of these days has a shape: at least two points, and room for each. */
export function bucketFits(from: string, to: string, bucket: ReportBucket) {
  const points = pointCount(from, to, bucket);
  return points >= 2 && points <= maxPoints;
}

/** The chosen points while they fit the days, else the ones that suit them. */
export function chartBucket(from: string, to: string, chosen?: ReportBucket): ReportBucket {
  if (chosen && bucketFits(from, to, chosen)) return chosen;
  // Three calendar months still fit a phone as daily points.
  if (pointCount(from, to, "day") <= 92) return "day";
  return pointCount(from, to, "week") <= 80 ? "week" : "month";
}

/** The points of a sparkline: days, until there are too many to send and draw. */
export function sparklineBucket(from: string, to: string): ReportBucket {
  return reportBuckets.find((bucket) => pointCount(from, to, bucket) <= maxPoints) ?? "month";
}

/** The days from one date to another, split where a new day, week or month starts. */
export function splitDays(from: string, to: string, bucket: ReportBucket) {
  const parts: { date: string; days: number }[] = [];
  let last: number | undefined;
  for (let time = Date.parse(from.slice(0, 10)); time <= Date.parse(to); time += dayMs) {
    const date = new Date(time).toISOString().slice(0, 10);
    const number = bucketNumber(date, bucket);
    const part = parts.at(-1);
    if (part && number === last) part.days += 1;
    else parts.push({ date, days: 1 });
    last = number;
  }
  return parts;
}

/** Daily counts at the points of a sparkline. Its two ends keep the first and the last day's count. */
export function sampleCounts(daily: { date: string; count: number }[]) {
  const [first, last] = [daily[0], daily.at(-1)];
  if (!first || !last) return daily;
  let end = 0;
  return splitDays(first.date, last.date, sparklineBucket(first.date, last.date)).map(
    ({ date, days }, index) => {
      end += days;
      return { date, count: (index === 0 ? first : daily[end - 1])?.count ?? 0 };
    },
  );
}
