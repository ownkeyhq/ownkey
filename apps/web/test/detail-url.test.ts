import { expect, test } from "vitest";
import { legacyDetailHref, withDetailPath } from "../src/dashboard/detail-url.ts";

test.each([
  ["/licenses", { status: "valid", id: "lic_1" }, "/licenses/lic_1?status=valid"],
  ["/settings/brands/", { id: "brd_1" }, "/settings/brands/brd_1"],
  ["/customers", { id: "cus_1", tab: "emails" }, "/customers/cus_1?tab=emails"],
  ["/licenses", { id: "bad id", sort: "oldest" }, "/licenses?sort=oldest"],
  ["/licenses", { status: "valid" }, undefined],
  ["/overview", { id: "lic_1" }, undefined],
  ["/licenses/lic_1", { id: "lic_2" }, undefined],
])("moves the legacy id of %s %o into the path", (pathname, search, href) => {
  expect(legacyDetailHref(pathname, search)).toBe(href);
});

test.each([
  ["/licenses?status=valid&id=lic_1", "/licenses/lic_1?status=valid"],
  ["/customers?id=cus_1#notes", "/customers/cus_1#notes"],
  ["/licenses/lic_1?status=valid", "/licenses/lic_1?status=valid"],
  ["/overview?period=7d", "/overview?period=7d"],
])("restores the saved return path %s as %s", (path, href) => {
  expect(withDetailPath(path)).toBe(href);
});
