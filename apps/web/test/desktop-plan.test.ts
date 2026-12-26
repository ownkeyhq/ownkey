import { expect, test } from "vitest";
import { parseFeatures } from "../src/dashboard/screens/products/desktop-plan.tsx";

test("desktop features preserve identifiers and allow clearing the list", () => {
  expect(parseFeatures("  export.pdf, team_sync\r\nview-2\n\nx  ")).toEqual([
    "export.pdf",
    "team_sync",
    "view-2",
    "x",
  ]);
  expect(parseFeatures(" \n")).toEqual([]);
});

test("desktop features accept 64 names of 64 characters without truncating larger input", () => {
  const names = Array.from({ length: 64 }, (_, i) => `feature${i}`.padEnd(64, "x"));
  expect(parseFeatures(names.join("\n"))).toEqual(names);
  expect(parseFeatures([...names, "extra"].join(","))).toBeTypeOf("string");
  expect(parseFeatures("a".repeat(65))).toBeTypeOf("string");
});

test.each(["export, export", "A", "3d", "_private", "a b", "a/b", "-beta", "é"])(
  "rejects invalid or duplicate desktop features: %s",
  (value) => expect(parseFeatures(value)).toBeTypeOf("string"),
);
