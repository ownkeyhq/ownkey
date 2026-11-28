import { expect, test } from "vitest";
import { overviewSearch } from "../src/dashboard/screens/overview/search.ts";

test.each([
  [{ by: "product" }, "product"],
  [{ by: "junk" }, undefined],
  [{ chart: "licenses" }, undefined],
])("reads the chart breakdown from %o", (search, by) => {
  expect(overviewSearch(search)).toEqual({
    provider: undefined,
    period: undefined,
    by,
    currency: undefined,
  });
});
