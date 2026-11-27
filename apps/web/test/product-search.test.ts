import { expect, test } from "vitest";
import { productSearch } from "../src/dashboard/screens/products/search.ts";

test.each([
  [{ sort: "revenue" }, "revenue"],
  [{ sort: "valid" }, "valid"],
  [{ sort: "oldest" }, "oldest"],
  [{ sort: "sites" }, undefined],
])("reads the product sort from %o", (search, sort) => {
  expect(productSearch(search)).toEqual({ sort });
});
