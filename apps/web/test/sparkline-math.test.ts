import { expect, test } from "vitest";
import { trailingAverage } from "../src/dashboard/kit/sparkline-math.ts";

const days = (values: number[]) =>
  values.map((value, index) => ({
    date: new Date(Date.UTC(2026, 10, 1 + index)).toISOString().slice(0, 10),
    value,
  }));

test("averages the trailing seven days, over fewer at the start", () => {
  expect(trailingAverage(days([7, 0, 0, 0, 0, 0, 0, 14, 0])).map(({ value }) => value)).toEqual([
    7,
    3.5,
    7 / 3,
    1.75,
    1.4,
    7 / 6,
    1,
    2,
    2,
  ]);
});

test("drops points seven or more days old, so Monday-aligned weeks stay as they are", () => {
  const weeks = [
    { date: "2026-11-02", value: 70 },
    { date: "2026-11-09", value: 7 },
  ];
  expect(trailingAverage(weeks)).toEqual(weeks);
  expect(
    trailingAverage([
      { date: "2026-11-01", value: 10 },
      { date: "2026-11-07", value: 2 },
      { date: "2026-11-08", value: 6 },
    ]).map(({ value }) => value),
  ).toEqual([10, 6, 4]);
});
