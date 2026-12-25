import { expect, test } from "vitest";
import type { OpContext } from "../src/ops/context";
import { reportWindow } from "../src/ops/report-period";

function compared(now: string, from: string, to: string) {
  const ctx = { now: () => new Date(now) } as OpContext;
  const window = reportWindow(ctx, { period: "30d", from, to });
  return [window.from, window.to, window.previousFrom, window.previousTo].map((time) =>
    time.slice(0, 16),
  );
}

test.each([
  // This month compares with the same days of the month before.
  [
    ["2026-12-25T12:30:00.000Z", "2026-12-01", "2026-12-25"],
    ["2026-12-01T00:00", "2026-12-25T12:30", "2026-11-01T00:00", "2026-11-25T12:30"],
  ],
  [
    ["2026-03-31T12:30:00.000Z", "2026-03-01", "2026-03-31"],
    ["2026-03-01T00:00", "2026-03-31T12:30", "2026-02-01T00:00", "2026-02-28T12:30"],
  ],
  [
    ["2026-02-28T12:30:00.000Z", "2026-02-01", "2026-02-28"],
    ["2026-02-01T00:00", "2026-02-28T12:30", "2026-01-01T00:00", "2026-01-28T12:30"],
  ],
  // A whole month compares with a whole one, also over a new year.
  [
    ["2027-01-10T12:30:00.000Z", "2026-11-01", "2026-11-30"],
    ["2026-11-01T00:00", "2026-11-30T23:59", "2026-10-01T00:00", "2026-10-31T23:59"],
  ],
  [
    ["2027-02-10T12:30:00.000Z", "2027-01-01", "2027-01-31"],
    ["2027-01-01T00:00", "2027-01-31T23:59", "2026-12-01T00:00", "2026-12-31T23:59"],
  ],
  // Four months compare with the four before, a leap year with the year before.
  [
    ["2026-12-25T12:30:00.000Z", "2026-09-01", "2026-12-25"],
    ["2026-09-01T00:00", "2026-12-25T12:30", "2026-05-01T00:00", "2026-08-25T12:30"],
  ],
  [
    ["2026-12-25T12:30:00.000Z", "2024-01-01", "2024-12-31"],
    ["2024-01-01T00:00", "2024-12-31T23:59", "2023-01-01T00:00", "2023-12-31T23:59"],
  ],
  // Any other range compares with as many days right before it.
  [
    ["2026-12-25T12:30:00.000Z", "2026-12-10", "2026-12-16"],
    ["2026-12-10T00:00", "2026-12-16T23:59", "2026-12-03T00:00", "2026-12-09T23:59"],
  ],
  // The request can come from a clock that is a day ahead.
  [
    ["2026-12-31T23:59:58.000Z", "2027-01-01", "2027-01-01"],
    ["2026-12-31T00:00", "2026-12-31T23:59", "2026-12-30T00:00", "2026-12-30T23:59"],
  ],
] as const)("compares %o", ([now, from, to], expected) => {
  expect(compared(now, from, to)).toEqual(expected);
});
