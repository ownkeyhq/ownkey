import { expect, test } from "vitest";
import {
  nearestIndex,
  popoverLeft,
  sparklineShape,
  stepIndex,
  trailingAverage,
} from "../src/dashboard/kit/sparkline-math.ts";

const xs = [2, 70, 138];

test("picks the point nearest to x, at, between and outside the points (S1)", () => {
  expect([0, 2, 35, 37, 70, 105, 138, 200].map((x) => nearestIndex(xs, x))).toEqual([
    0, 0, 0, 1, 1, 2, 2, 2,
  ]);
  expect(nearestIndex([], 10)).toBeNull();
});

test("steps through days with the keyboard and clears with Escape (S3)", () => {
  expect(stepIndex("ArrowLeft", 0, 9)).toBe(0);
  expect(stepIndex("ArrowLeft", 5, 9)).toBe(4);
  expect(stepIndex("ArrowRight", null, 9)).toBe(9);
  expect(stepIndex("ArrowLeft", null, 9)).toBe(9);
  expect(stepIndex("ArrowRight", 9, 9)).toBe(9);
  expect(stepIndex("Home", 5, 9)).toBe(0);
  expect(stepIndex("End", 0, 9)).toBe(9);
  expect(stepIndex("Escape", 3, 9)).toBeNull();
  expect(stepIndex("Escape", null, 9)).toBeUndefined();
  expect(stepIndex("Enter", 3, 9)).toBeUndefined();
});

test("keeps a 140px popover inside a 390px viewport at both edges (S7)", () => {
  expect(popoverLeft(10, 140, 390)).toBe(8);
  expect(popoverLeft(195, 140, 390)).toBe(125);
  expect(popoverLeft(385, 140, 390)).toBe(242);
});

function sampleCurve(path: string) {
  const samples: Array<[number, number]> = [];
  const ends: Array<[number, number]> = [];
  for (const run of path.split("M").filter(Boolean)) {
    const numbers = run.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
    let x0 = numbers[0] ?? 0;
    let y0 = numbers[1] ?? 0;
    ends.push([x0, y0]);
    for (const segment of run.split("C").slice(1)) {
      const [x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] =
        segment.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
      for (let t = 0; t <= 1; t += 0.05) {
        const u = 1 - t;
        samples.push([
          u ** 3 * x0 + 3 * u ** 2 * t * x1 + 3 * u * t ** 2 * x2 + t ** 3 * x3,
          u ** 3 * y0 + 3 * u ** 2 * t * y1 + 3 * u * t ** 2 * y2 + t ** 3 * y3,
        ]);
      }
      ends.push([x3, y3]);
      x0 = x3;
      y0 = y3;
    }
  }
  return { samples, ends };
}

const days = (values: number[]) =>
  values.map((value, index) => ({
    date: new Date(Date.UTC(2026, 10, 1 + index)).toISOString().slice(0, 10),
    value,
  }));

test("keeps a smoothed spike between the lowest and highest values", () => {
  const spike = days([0, 0, 0, 120, 0, 0, 3, 3, 0]);
  const { path } = sparklineShape(spike, "2026-11-01", "2026-11-09");
  expect(path).toMatch(/^M[\d.,]+ C/);
  const ys = sampleCurve(path).samples.map(([, y]) => y);
  expect(Math.min(...ys)).toBeGreaterThanOrEqual(2 - 0.01);
  expect(Math.max(...ys)).toBeLessThanOrEqual(30 + 0.01);
});

test("passes the curve through every point the hover dot sits on", () => {
  const shape = sparklineShape(days([4, -2, 9, 9, 1]), "2026-11-01", "2026-11-05");
  expect(sampleCurve(shape.path).ends).toEqual(
    shape.xs.map((x, index) => [Number(x.toFixed(2)), Number((shape.ys[index] ?? 0).toFixed(2))]),
  );
});

test("places points by date and breaks the line on a missing day", () => {
  const shape = sparklineShape(
    [
      { date: "2026-11-01", value: 0 },
      { date: "2026-11-02", value: 10 },
      { date: "2026-11-05", value: 5 },
    ],
    "2026-11-01T00:00:00.000Z",
    "2026-11-05T12:00:00.000Z",
  );
  expect(shape.xs).toEqual([2, 36, 138]);
  expect(shape.ys).toEqual([30, 2, 16]);
  expect(shape.path).toBe(
    "M2.00,30.00 C13.33,20.67 24.67,11.33 36.00,2.00 M138.00,16.00 L138.00,16.00",
  );
});

test("joins weekly points and breaks only past a missing week", () => {
  const weeks = [
    { date: "2026-11-02", value: 1 },
    { date: "2026-11-09", value: 2 },
    { date: "2026-11-23", value: 3 },
  ];
  const { path } = sparklineShape(weeks, "2026-11-02T00:00:00.000Z", "2026-11-23T00:00:00.000Z", 7);
  expect(path.match(/M/g)).toHaveLength(2);
  expect(path.startsWith("M2.00,30.00 C17.11,25.33 32.22,20.67 47.33,16.00 M")).toBe(true);
});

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
