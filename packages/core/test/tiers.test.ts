import { describe, expect, it } from "vitest";
import { licenseTier, monthlyDownloadThreshold } from "../src/billing/tiers";

describe("hosted tiers", () => {
  it.each([
    [0, "start"],
    [500, "start"],
    [501, "indie"],
    [1_000, "indie"],
    [1_001, "grow"],
    [2_500, "grow"],
    [2_501, "studio"],
    [5_000, "studio"],
    [5_001, "pro"],
    [10_000, "pro"],
    [10_001, "business"],
    [25_000, "business"],
    [25_001, "scale"],
    [50_000, "scale"],
    [50_001, "scale_100k"],
    [100_000, "scale_100k"],
    [100_001, "custom"],
  ] as const)("puts %i valid licenses on %s", (count, tier) => {
    expect(licenseTier(count)).toBe(tier);
  });

  it.each([
    ["start", 100_000],
    ["indie", 100_000],
    ["grow", 250_000],
    ["studio", 500_000],
    ["pro", 1_000_000],
    ["business", 2_500_000],
    ["scale", 5_000_000],
    ["scale_100k", 10_000_000],
  ] as const)("alerts %s at %i monthly downloads", (tier, threshold) => {
    expect(monthlyDownloadThreshold(tier)).toBe(threshold);
  });
});
