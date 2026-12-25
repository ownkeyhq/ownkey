import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  periodDates,
  periodSearch,
  reportPeriod,
  shownDates,
} from "../src/dashboard/kit/period.ts";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T12:00:00Z") }));
afterEach(() => vi.useRealTimers());

const dates = (from?: string, to?: string) => ({ from, to });

test("keeps a report to whole ranges of at most a leap year, and a list to any range", () => {
  const year = dates("2024-01-01", "2024-12-31");
  const longer = dates("2024-01-01", "2025-01-01");
  expect(periodSearch(year, true)).toEqual(year);
  expect(periodSearch(longer, true)).toEqual({});
  expect(periodSearch(longer, false)).toEqual(longer);
  expect(periodSearch(dates("2026-09-01"), true)).toEqual({});
  expect(periodSearch(dates("2026-09-01"), false)).toEqual(dates("2026-09-01"));
});

test.each([
  dates("2026-12-02", "2026-12-01"),
  dates("2026-12-26", "2026-12-27"),
  dates("2026-12-01", "2026-12-26"),
  dates("2026-02-30", "2026-03-01"),
  dates("junk", "2026-12-01"),
])("a report ignores the dates %o and keeps its period", (range) => {
  expect(periodSearch({ ...range, period: "12m" }, true)).toEqual({ period: "12m" });
});

test.each([dates("2026-12-02", "2026-12-01"), dates("2027-01-01")])(
  "a list keeps the dates %o instead of showing all time",
  (range) => {
    expect(periodSearch(range, false)).toEqual(range);
  },
);

test.each([
  ["a report's range", dates("2026-11-01", "2026-11-30"), true, "2026-11-01", "2026-11-30"],
  ["a report's default", {}, true, "2026-11-26", "2026-12-25"],
  ["a report's 7 days", { period: "7d" }, true, "2026-12-19", "2026-12-25"],
  ["last month", { period: "last_month" }, true, "2026-11-01", "2026-11-30"],
  ["a list's 7 days", { period: "7d" }, false, "2026-12-18", "2026-12-25"],
  ["a list's 12 months", { period: "12m" }, false, "2025-12-25", "2026-12-25"],
  ["a list's open range", dates("2026-09-01"), false, "2026-09-01", undefined],
  ["a list's all time", {}, false, undefined, undefined],
] as const)("custom dates start from %s", (_name, search, report, from, to) => {
  expect(shownDates(search, report)).toEqual({ from, to });
});

test.each([
  ["2026-12-25T23:59:59Z", "month", "2026-12-01", "2026-12-25"],
  ["2026-12-01T00:00:00Z", "month", "2026-12-01", "2026-12-01"],
  ["2026-12-25T12:00:00Z", "last_month", "2026-11-01", "2026-11-30"],
  ["2027-01-31T12:00:00Z", "last_month", "2026-12-01", "2026-12-31"],
  ["2028-03-31T12:00:00Z", "last_month", "2028-02-01", "2028-02-29"],
] as const)("at %s %s runs from %s to %s", (now, period, from, to) => {
  vi.setSystemTime(now);
  expect(periodDates({ period })).toEqual({ from, to });
});

test("a report covers the last 30 days until a period is chosen", () => {
  expect(reportPeriod({})).toEqual({ period: "30d" });
  expect(reportPeriod({ period: "12m" })).toEqual({ period: "12m" });
  expect(reportPeriod({ period: "month" })).toEqual(dates("2026-12-01", "2026-12-25"));
});
