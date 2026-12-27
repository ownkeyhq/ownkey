import { expect, test } from "vitest";
import { activationUsage } from "../src/dashboard/screens/licenses/license-usage.tsx";

test("rule-02: devices and counted sites share each granted product's slots", () => {
  const sites = [
    { product_id: "editor", kind: "production", deactivated_at: null },
    { product_id: "editor", kind: "local", deactivated_at: null },
    { product_id: "reader", kind: "staging", deactivated_at: null },
    { product_id: "reader", kind: "production", deactivated_at: "2026-10-01T00:00:00Z" },
  ] as const;
  const devices = [{ product_id: "editor" }, { product_id: "reader" }, { product_id: "reader" }];
  const grants = ["bundle", "editor", "reader"];
  expect(activationUsage(grants, sites, true, devices)).toEqual([
    { id: "editor", sites: 1, devices: 1, free: 1, used: 2 },
    { id: "reader", sites: 0, devices: 2, free: 1, used: 2 },
    { id: "bundle", sites: 0, devices: 0, free: 0, used: 0 },
  ]);
  expect(activationUsage(grants, sites, false, devices.slice(1))).toEqual([
    { id: "reader", sites: 1, devices: 2, free: 0, used: 3 },
    { id: "editor", sites: 2, devices: 0, free: 0, used: 2 },
    { id: "bundle", sites: 0, devices: 0, free: 0, used: 0 },
  ]);
});
