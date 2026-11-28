import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBytes, formatReleaseSize } from "../src/dashboard/screens/products/format-bytes.ts";

test("quota sizes use decimal units and keep small remainders visible", () => {
  assert.equal(formatBytes(25_000_000_000, 1000), "25 GB");
  assert.equal(formatBytes(999, 1000), "999 B");
  assert.equal(formatBytes(0, 1000), "0 B");
  assert.equal(formatBytes(999_999_991_800, 1000), "1 TB");
});

test("release details show the published large-file limit and keep existing small file sizes", () => {
  assert.equal(formatReleaseSize(100_000_000), "100 MB");
  assert.equal(formatReleaseSize(500_000_000), "500 MB");
  assert.equal(formatReleaseSize(5_000_000_000), "5 GB");
  assert.equal(formatReleaseSize(4096), "4 KB");
});
