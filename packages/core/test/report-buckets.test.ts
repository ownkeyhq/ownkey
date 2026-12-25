import { expect, test } from "vitest";
import {
  bucketFits,
  chartBucket,
  sampleCounts,
  sparklineBucket,
  splitDays,
} from "../src/ops/report-buckets";

test("splits days where a week starts on Monday and a month on the 1st", () => {
  // 1 January 2027 is a Friday.
  expect(splitDays("2026-12-26", "2027-01-05", "week")).toEqual([
    { date: "2026-12-26", days: 2 },
    { date: "2026-12-28", days: 7 },
    { date: "2027-01-04", days: 2 },
  ]);
  expect(splitDays("2026-12-26T00:00:00.000Z", "2027-02-01T10:00:00.000Z", "month")).toEqual([
    { date: "2026-12-26", days: 6 },
    { date: "2027-01-01", days: 31 },
    { date: "2027-02-01", days: 1 },
  ]);
});

test.each([
  ["2026-12-25", "2026-12-25", "day"],
  ["2026-09-25", "2026-12-25", "day"],
  ["2026-09-24", "2026-12-25", "week"],
  ["2025-12-26", "2026-12-25", "week"],
  ["2024-12-26", "2026-12-25", "month"],
])("draws %s to %s by %s until points are chosen", (from, to, bucket) => {
  expect(chartBucket(from, to)).toBe(bucket);
});

test("keeps chosen points while they draw 2 to 400", () => {
  expect(chartBucket("2025-12-26", "2026-12-25", "day")).toBe("day");
  expect(chartBucket("2025-11-20", "2026-12-25", "day")).toBe("week");
  expect(chartBucket("2026-12-01", "2026-12-25", "month")).toBe("day");
  expect(bucketFits("2026-11-30", "2026-12-01", "month")).toBe(true);
});

test("thins ten years of daily counts and keeps both ends", () => {
  const daily = splitDays("2016-12-26", "2026-12-25", "day").map(({ date }, count) => ({
    date,
    count,
  }));
  expect(sparklineBucket("2016-12-26", "2026-12-25")).toBe("month");
  const sampled = sampleCounts(daily);
  expect(sampled).toHaveLength(121);
  expect(sampled[0]).toEqual({ date: "2016-12-26", count: 0 });
  // The days of 26 to 31 December and of January come before 1 February.
  expect(sampled[1]).toEqual({ date: "2017-01-01", count: 36 });
  expect(sampled.at(-1)).toEqual({ date: "2026-12-01", count: daily.length - 1 });
  expect(sampleCounts(daily.slice(-366))).toEqual(daily.slice(-366));
});
