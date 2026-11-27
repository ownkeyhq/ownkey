import { expect, test } from "vitest";
import { segmentShape, valueTicks } from "../src/dashboard/screens/overview/bars.ts";

const order = ["new", "renewal", "refund"];

test("shortens an inner segment by the gap and rounds both ends of each segment", () => {
  const payload = { new: 30, renewal: 10 };
  expect(segmentShape({ x: 0, y: 70, width: 8, height: 30, payload }, "new", order)).toEqual({
    kind: "path",
    d: "M0,74A4,4 0 0 1 4,70H4A4,4 0 0 1 8,74V96A4,4 0 0 1 4,100H4A4,4 0 0 1 0,96Z",
  });
  expect(segmentShape({ x: 0, y: 60, width: 8, height: 10, payload }, "renewal", order)).toEqual({
    kind: "path",
    d: "M0,64A4,4 0 0 1 4,60H4A4,4 0 0 1 8,64V64A4,4 0 0 1 4,68H4A4,4 0 0 1 0,64Z",
  });
});

test("draws a dot on a day with nothing", () => {
  const payload = { new: 0, renewal: 0, refund: 0 };
  expect(segmentShape({ x: 10, y: 100, width: 8, height: 0, payload }, "new", order)).toEqual({
    kind: "dot",
    cx: 14,
    cy: 98,
    r: 2,
  });
  expect(segmentShape({ x: 10, y: 100, width: 8, height: 0, payload }, "renewal", order)).toBe(
    null,
  );
});

test("grows a refund below zero to at least a round cap", () => {
  const payload = { new: 0, renewal: 0, refund: -2 };
  expect(segmentShape({ x: 0, y: 100, width: 8, height: 2, payload }, "refund", order)).toEqual({
    kind: "path",
    d: "M0,104A4,4 0 0 1 4,100H4A4,4 0 0 1 8,104V104A4,4 0 0 1 4,108H4A4,4 0 0 1 0,104Z",
  });
});

test("spans negative and positive values with ticks starting below zero", () => {
  expect(valueTicks([-500, 2000])).toEqual([-1000, 0, 1000, 2000]);
});
