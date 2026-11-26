import { expect, it } from "vitest";
import { adapterFor, capabilitiesOf } from "../src/providers/adapter";

it("gives a provider without an adapter no capability", () => {
  for (const provider of ["edd", "stripe", "toString"]) {
    const adapter = adapterFor({ provider });
    expect([
      adapter.webhook,
      adapter.checkout,
      adapter.cancelAtPeriodEnd,
      adapter.moveNextCharge,
      adapter.manage,
      adapter.receipt,
    ]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
    expect(capabilitiesOf({ provider })).toEqual({
      new_payments: false,
      renewals: false,
      price_mapping: null,
    });
  }
});

it("derives the dashboard flags from what each adapter can do", () => {
  expect(capabilitiesOf({ provider: "polar" })).toEqual({
    new_payments: true,
    renewals: true,
    price_mapping: "product",
  });
  expect(capabilitiesOf({ provider: "lemonsqueezy" })).toEqual({
    new_payments: false,
    renewals: false,
    price_mapping: "price",
  });
  expect(capabilitiesOf({ provider: "paddle_classic" })).toEqual({
    new_payments: false,
    renewals: true,
    price_mapping: "price",
  });
});
