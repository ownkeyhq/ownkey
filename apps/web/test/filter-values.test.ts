import { expect, test } from "vitest";
import { identifier } from "../src/dashboard/detail-url.ts";
import {
  joinList,
  parseList,
  selectionText,
  toggleValue,
} from "../src/dashboard/kit/filter-values.ts";
import { parseLicenseState } from "../src/dashboard/screens/licenses/status.tsx";

const options = [
  { value: "prd_a", label: "Alpha" },
  { value: "prd_b", label: "Beta" },
  { value: "prd_c", label: "Gamma" },
];

test("toggling an option twice restores the selection and its URL value", () => {
  const before = ["prd_b"];
  const once = toggleValue(before, "prd_a");
  expect(once).toEqual(["prd_b", "prd_a"]);
  expect(joinList(once)).toBe("prd_b,prd_a");
  const twice = toggleValue(once, "prd_a");
  expect(twice).toEqual(before);
  expect(joinList(twice)).toBe("prd_b");
  expect(joinList(toggleValue(twice, "prd_b"))).toBeUndefined();
});

test.each([
  [[], "All"],
  [["prd_b"], "Beta"],
  [["prd_a", "prd_b", "prd_c"], "· 3"],
])("labels the button for %j as %s", (selected, label) => {
  expect(selectionText(options, selected)).toBe(label);
});

test.each([
  ["prd_a,prd_a,bad id!,prd_b", identifier, ["prd_a", "prd_b"]],
  ["prd_a", identifier, ["prd_a"]],
  ["valid,nope, expired ,valid", parseLicenseState, ["valid", "expired"]],
  [["valid"], parseLicenseState, []],
  [undefined, parseLicenseState, []],
])("decodes the URL value %j keeping known values once", (value, parse, expected) => {
  expect(parseList(value, parse as (item: string) => string | undefined)).toEqual(expected);
});
