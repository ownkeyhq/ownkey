import { expect, test } from "vitest";
import {
  nearestIndex,
  popoverLeft,
  sparklineShape,
  stepIndex,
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
  expect(shape.path).toBe("M2.00,30.00 L2.00,30.00 L36.00,2.00 M138.00,16.00 L138.00,16.00");
});

test("joins weekly points and breaks only past a missing week", () => {
  const weeks = [
    { date: "2026-11-02", value: 1 },
    { date: "2026-11-09", value: 2 },
    { date: "2026-11-23", value: 3 },
  ];
  const { path } = sparklineShape(weeks, "2026-11-02T00:00:00.000Z", "2026-11-23T00:00:00.000Z", 7);
  expect(path.match(/M/g)).toHaveLength(2);
  expect(path.startsWith("M2.00,30.00 L2.00,30.00 L47.33,16.00 M")).toBe(true);
});
