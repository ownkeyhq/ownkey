import { describe, expect, it } from "vitest";
import { newId } from "../src/ids";

describe("newId", () => {
  it("prefixes 20 lower-case Crockford base32 characters with the type", () => {
    expect(newId("lic")).toMatch(/^lic_[0-9a-hjkmnp-tv-z]{20}$/);
  });

  it("does not repeat across 10,000 ids", () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => newId("cus")));
    expect(ids.size).toBe(10_000);
  });
});
