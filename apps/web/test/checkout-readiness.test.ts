import { expect, test } from "vitest";
import type { Output } from "../src/dashboard/api.ts";
import { checkoutReadiness } from "../src/dashboard/screens/products/checkout-readiness.ts";

type Plan = Output<"plans.list">["plans"][number];
type Brand = Output<"brands.list">["brands"][number];
type Connection = Output<"connections.list">["connections"][number];

const product = { id: "prd_a", brand_id: "brd_a", sales_only: false };
const brand = { id: "brd_a", name: "Studio", checkout_connection_id: "con_polar" } as Brand;
const polar = {
  id: "con_polar",
  brand_id: "brd_a",
  provider: "polar",
  state: "active",
  capabilities: { new_payments: true, renewals: true, price_mapping: "product" },
} as Connection;
const lemon = {
  id: "con_lemon",
  brand_id: "brd_a",
  provider: "lemonsqueezy",
  state: "active",
  capabilities: { new_payments: false, renewals: false, price_mapping: "price" },
} as Connection;

function price(connection: string, extra: Partial<Plan["provider_prices"][number]> = {}) {
  return {
    connection_id: connection,
    kind: "new",
    amount: 4900,
    currency: "USD",
    external_product_id: "polar_product",
    external_price_id: "variant",
    ...extra,
  } as Plan["provider_prices"][number];
}

function plan(extra: Partial<Plan> = {}): Plan {
  return {
    id: "pln_a",
    product_id: "prd_a",
    name: "Personal",
    kind: "single",
    interval: "year",
    interval_count: 1,
    price_amount: 4900,
    renewal_amount: 4900,
    currency: "USD",
    provider_prices: [price("con_polar")],
    ...extra,
  } as Plan;
}

function readiness(plans: Plan[] | undefined, b: Brand = brand, connections = [polar, lemon]) {
  return checkoutReadiness(product, { plans, brands: [b], connections });
}

test("a priced Polar plan on the brand's active checkout connection is ready", () => {
  expect(readiness([plan()])).toEqual({ state: "ready" });
});

test("an unloaded list is unknown, never ready", () => {
  expect(readiness(undefined)).toEqual({ state: "unknown" });
  expect(checkoutReadiness(product, { plans: [plan()], brands: [], connections: [polar] })).toEqual(
    {
      state: "unknown",
    },
  );
  expect(
    checkoutReadiness(product, { plans: [plan()], brands: [brand], connections: undefined }),
  ).toEqual({ state: "unknown" });
});

test.each([
  {
    name: "no checkout connection",
    plans: [plan()],
    brand: { ...brand, checkout_connection_id: null },
    connections: [polar],
    short: "No checkout",
  },
  {
    name: "a closed checkout connection",
    plans: [plan()],
    brand,
    connections: [{ ...polar, state: "closed" } as Connection],
    short: "Checkout off",
  },
  {
    name: "a checkout connection of another brand",
    plans: [plan()],
    brand,
    connections: [{ ...polar, brand_id: "brd_b" }],
    short: "Checkout off",
  },
  { name: "no plans", plans: [], brand, connections: [polar], short: "No plans" },
  {
    name: "a plan mapped only on another connection",
    plans: [plan({ provider_prices: [price("con_lemon")] })],
    brand,
    connections: [polar, lemon],
    short: "1 plan can't sell",
  },
  {
    name: "a first price that differs from the renewal price",
    plans: [
      plan({ price_amount: 2900 }),
      plan({ id: "pln_b", name: "Agency", renewal_amount: null }),
    ],
    brand,
    connections: [polar],
    short: "2 plans can't sell",
  },
])("$name blocks checkout", (example) => {
  const result = readiness(example.plans, example.brand, example.connections);
  expect(result.state === "blocked" && result.issue.short).toBe(example.short);
});

test("names each blocked plan with its reason", () => {
  const result = readiness([plan({ price_amount: 2900 }), plan({ id: "pln_b", name: "Agency" })]);
  expect(result).toMatchObject({
    state: "blocked",
    issue: { text: "Personal has a first price that differs from its renewal price." },
  });
});

const imported = plan({ id: "pln_old", provider_prices: [price("con_lemon")] });

test("an imported plan is no blocker when its equivalent sells on the checkout connection", () => {
  expect(readiness([plan({ name: " personal " }), imported])).toEqual({ state: "ready" });
});

test("a plan kept only for earlier renewals is no blocker beside its equivalent", () => {
  const earlier = plan({ provider_prices: [price("con_old", { kind: "renewal" })] });
  expect(readiness([plan(), earlier])).toEqual({ state: "ready" });
});

test.each([
  { name: "another name", plans: [plan({ name: "Agency" }), imported] },
  {
    name: "a name that differs in a non-ASCII letter's case",
    plans: [plan({ name: "Personal É" }), { ...imported, name: "Personal é" }],
  },
  { name: "another billing interval", plans: [plan({ interval: "month" }), imported] },
  { name: "another interval count", plans: [plan({ interval_count: 2 }), imported] },
  { name: "another kind", plans: [plan({ kind: "bundle" }), imported] },
  {
    name: "another product",
    plans: [plan({ product_id: "prd_b" }), imported],
  },
  { name: "no price anywhere", plans: [plan(), { ...imported, provider_prices: [] }] },
  {
    name: "a price that no sale can match",
    plans: [
      plan(),
      {
        ...imported,
        provider_prices: [
          price("con_lemon", { external_product_id: null, external_price_id: null }),
        ],
      },
    ],
  },
  { name: "no equivalent with a price here", plans: [imported, { ...imported, id: "pln_b" }] },
])("an imported plan with $name still blocks checkout", ({ plans }) => {
  expect(readiness(plans)).toMatchObject({
    state: "blocked",
    issue: { text: expect.stringMatching(/^Personal( é)? has no price/) },
  });
});

test("a blocked equivalent is reported once", () => {
  expect(readiness([plan({ price_amount: 2900 }), imported])).toMatchObject({
    issue: { text: "Personal has a first price that differs from its renewal price." },
  });
});

test("a Lemon Squeezy checkout needs a variant mapping, not a Polar price rule", () => {
  const lemonBrand = { ...brand, checkout_connection_id: "con_lemon" };
  expect(
    readiness(
      [
        plan({
          price_amount: 2900,
          provider_prices: [price("con_lemon", { external_product_id: null })],
        }),
      ],
      lemonBrand,
    ),
  ).toEqual({ state: "ready" });
  expect(
    readiness(
      [plan({ provider_prices: [price("con_lemon", { external_price_id: null })] })],
      lemonBrand,
    ).state,
  ).toBe("blocked");
});

test("a sales-only product needs a Polar product on each plan and no checkout", () => {
  const sales = { ...product, sales_only: true };
  const read = (plans: Plan[]) =>
    checkoutReadiness(sales, {
      plans,
      brands: [{ ...brand, checkout_connection_id: null }],
      connections: [polar],
    });
  expect(read([plan({ renewal_amount: 9900 })])).toEqual({ state: "ready" });
  expect(read([])).toMatchObject({ state: "blocked", issue: { short: "No plans" } });
  expect(
    read([
      plan(),
      plan({ name: "Team", provider_prices: [price("con_polar", { kind: "renewal" })] }),
    ]),
  ).toMatchObject({
    state: "blocked",
    issue: { short: "1 plan not mapped", text: "Team has no Polar product." },
  });
});
