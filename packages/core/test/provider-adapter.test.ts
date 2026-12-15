import { expect, it } from "vitest";
import { adapterFor, capabilitiesOf } from "../src/providers/adapter";

it("gives a provider without an adapter no capability", () => {
  for (const provider of ["edd", "dodo", "toString"]) {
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
  expect(capabilitiesOf({ provider: "paddle_billing" })).toEqual({
    new_payments: true,
    renewals: true,
    price_mapping: "product",
  });
  expect(capabilitiesOf({ provider: "stripe" })).toEqual({
    new_payments: true,
    renewals: true,
    price_mapping: "price",
  });
});

it("builds provider dashboard links only from verified templates", () => {
  const live = { mode: "live", storeSlug: "acme" } as const;
  const sandbox = { ...live, mode: "sandbox" } as const;
  const links = (provider: string) => adapterFor({ provider }).dashboardLinks;

  const polar = links("polar");
  expect(polar?.order?.(live, "ord 1/2")).toBe("https://polar.sh/dashboard/acme/sales/ord%201%2F2");
  expect(polar?.subscription?.(sandbox, "sub_1")).toBe(
    "https://sandbox.polar.sh/dashboard/acme/sales/subscriptions/sub_1",
  );
  expect(polar?.customer?.({ ...live, storeSlug: "a/b" }, "cus_1")).toBe(
    "https://polar.sh/dashboard/a%2Fb/customers/cus_1",
  );
  expect(polar?.order?.({ ...live, storeSlug: null }, "ord_1")).toBeNull();

  const classic = links("paddle_classic");
  expect(classic?.order?.(live, "123-456")).toBe(
    "https://vendors.paddle.com/orders/detail/123-456",
  );
  expect(classic?.order?.(sandbox, "1?x")).toBe(
    "https://sandbox-vendors.paddle.com/orders/detail/1%3Fx",
  );
  expect(classic?.subscription?.(live, "789")).toBe(
    "https://vendors.paddle.com/subscriptions/customers/manage/789",
  );
  expect(classic?.customer).toBeUndefined();

  const edd = links("edd");
  expect(edd?.order?.({ ...live, storeSlug: "shop.example.com" }, "42&x=1")).toBe(
    "https://shop.example.com/wp-admin/edit.php?post_type=download&page=edd-payment-history&view=view-order-details&id=42%26x%3D1",
  );
  expect(edd?.order?.({ ...live, storeSlug: null }, "42")).toBeNull();
  expect([edd?.subscription, edd?.customer]).toEqual([undefined, undefined]);

  expect(links("lemonsqueezy")).toBeUndefined();
  expect(links("stripe")).toBeUndefined();
});
