import { env } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import type {
  DashboardCustomersInput,
  DashboardCustomersOutput,
} from "../../../packages/core/src/ops/customer-summary";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";

const path = "/app/ops/customers.listSummaries";
const old = "2026-01-01T00:00:00.000Z";
const recent = "2026-02-01T00:00:00.000Z";
const buyer = "cus_summary_buyer";
const tied = "cus_summary_tied";
const empty = "cus_summary_empty";
let cookie: string;

beforeAll(async () => {
  const owner = await seedDashboardUser();
  const outsider = await seedDashboardUser();
  const { sellerId } = owner;
  cookie = await signIn(owner);
  const prepare = (statement: string, ...values: (string | number | null)[]) =>
    env.DB.prepare(statement).bind(...values);
  await env.DB.batch([
    ...["main", "other"].flatMap((brand) => [
      prepare(
        "INSERT INTO brands (id, seller_id, slug, name) VALUES (?, ?, ?, ?)",
        `brd_summary_${brand}`,
        sellerId,
        brand,
        brand,
      ),
      prepare(
        `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
         VALUES (?, ?, ?, 'paddle_classic', 'live', 'unused')`,
        `con_summary_${brand}`,
        sellerId,
        `brd_summary_${brand}`,
      ),
    ]),
    ...(
      [
        ["main", "alpha"],
        ["main", "beta"],
        ["other", "gamma"],
      ] as const
    ).flatMap(([brand, product]) => [
      prepare(
        `INSERT INTO products (id, seller_id, brand_id, slug, name)
         VALUES (?, ?, ?, ?, 'Synthetic product')`,
        `prd_summary_${product}`,
        sellerId,
        `brd_summary_${brand}`,
        product,
      ),
      prepare(
        "INSERT INTO plans (id, seller_id, product_id, name) VALUES (?, ?, ?, 'Synthetic plan')",
        `pln_summary_${product}`,
        sellerId,
        `prd_summary_${product}`,
      ),
    ]),
    ...[buyer, tied, empty, "cus_summary_outside"].map((id) =>
      prepare(
        "INSERT INTO customers (id, seller_id, email, name, created_at) VALUES (?, ?, ?, ?, ?)",
        id,
        id.endsWith("outside") ? outsider.sellerId : sellerId,
        `${id}@example.test`,
        `Customer ${id}`,
        id === empty ? recent : old,
      ),
    ),
    ...(
      [
        ["alpha", buyer, "SUMMARY-ALPHA"],
        ["beta", buyer, "SUMMARY-BETA"],
        ["gamma", buyer, "SUMMARY-GAMMA"],
        ["beta", tied, "SUMMARY-TIED"],
      ] as const
    ).map(([product, customer, key]) =>
      prepare(
        `INSERT INTO licenses (id, seller_id, product_id, plan_id, customer_id, key, key_normalized, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'manual')`,
        `lic_${key}`,
        sellerId,
        `prd_summary_${product}`,
        `pln_summary_${product}`,
        customer,
        key,
        key,
      ),
    ),
    ...(
      [
        ["main", "ALPHA", "past_due"],
        ["main", "BETA", "paused"],
        ["other", "GAMMA", "active"],
        ["main", "TIED", "ended"],
      ] as const
    ).map(([brand, key, status]) =>
      prepare(
        `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        `sub_summary_${key}`,
        sellerId,
        `lic_SUMMARY-${key}`,
        `con_summary_${brand}`,
        `synthetic-${key}`,
        status,
      ),
    ),
    ...[
      { id: "usd", customer: buyer, brand: "main", currency: "USD", amount: 1500, net: 1200 },
      { id: "eur", customer: buyer, brand: "main", currency: "EUR", amount: 400, net: 360 },
      { id: "jpy", customer: buyer, brand: "main", currency: "JPY", amount: 200, net: 0 },
      { id: "other", customer: buyer, brand: "other", currency: "USD", amount: 600, net: 500 },
      { id: "tie", customer: tied, brand: "main", currency: "USD", amount: 1700, net: 1570 },
    ].map(({ id, customer, brand, currency, amount, net }) =>
      prepare(
        `INSERT INTO payments (id, seller_id, customer_id, connection_id, external_payment_id, kind,
         amount, currency, paid_at, tax_amount, fee_amount, net_amount)
         VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?, 200, 100, ?)`,
        `pay_summary_${id}`,
        sellerId,
        customer,
        `con_summary_${brand}`,
        id,
        amount,
        currency,
        old,
        net,
      ),
    ),
    prepare(
      `INSERT INTO historical_paddle_adjustments
       (id, seller_id, payment_id, connection_id, external_refund_id, external_order_id, kind, amount, currency, refunded_at)
       VALUES ('ref_summary_archived', ?, 'pay_summary_usd', 'con_summary_main',
        'synthetic-archived', 'synthetic-order', 'refund', 250, 'USD', ?)`,
      sellerId,
      recent,
    ),
    ...[
      { payment: "usd", id: "partial", kind: "refund", amount: 150, currency: "USD", net: 130 },
      { payment: "jpy", id: "full", kind: "chargeback", amount: 200, currency: "JPY", net: null },
    ].map(({ payment, id, kind, amount, currency, net }) =>
      prepare(
        `INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id, kind,
         amount, currency, refunded_at, tax_amount, net_amount) VALUES (?, ?, ?, 'con_summary_main', ?, ?, ?, ?, ?, 100, ?)`,
        `ref_summary_${id}`,
        sellerId,
        `pay_summary_${payment}`,
        id,
        kind,
        amount,
        currency,
        recent,
        net,
      ),
    ),
  ]);
});

async function list(body: DashboardCustomersInput = {}) {
  const response = await dashboard(path, { cookie, body });
  const result = (await response.json()) as DashboardCustomersOutput;
  expect(response.status, JSON.stringify(result)).toBe(200);
  return result;
}

it("counts recorded payments and licenses independently and keeps fully refunded currencies", async () => {
  const { customers, currencies } = await list();
  expect(currencies).toEqual(["EUR", "JPY", "USD"]);
  expect(customers).toMatchObject([
    { id: empty, status: "none", payment_count: 0, license_count: 0, revenue: [] },
    {
      id: tied,
      status: "ended",
      payment_count: 1,
      license_count: 1,
      revenue: [{ currency: "USD", amount: 1570, missing_count: 0 }],
    },
    {
      id: buyer,
      status: "active",
      payment_count: 4,
      license_count: 3,
      revenue: [
        { currency: "EUR", amount: 360, missing_count: 0 },
        { currency: "JPY", amount: 0, missing_count: 1, known_count: 1 },
        { currency: "USD", amount: 1570, missing_count: 1 },
      ],
    },
  ]);
});

it("includes sales and archived refunds before tax when verified proceeds are incomplete", async () => {
  const { customers } = await list({ customer: buyer, basis: "sales" });
  expect(customers[0]?.revenue).toEqual([
    { currency: "EUR", amount: 400, known_count: 1, missing_count: 0 },
    { currency: "JPY", amount: 0, known_count: 2, missing_count: 0 },
    { currency: "USD", amount: 1700, known_count: 4, missing_count: 0 },
  ]);
});

it("combines confirmed proceeds and recorded debits without hiding estimated amounts", async () => {
  const { customers } = await list({ customer: buyer, basis: "revenue" });
  expect(customers[0]?.revenue).toEqual([
    { currency: "EUR", amount: 360, known_count: 1, missing_count: 0 },
    { currency: "JPY", amount: -200, known_count: 1, missing_count: 1 },
    { currency: "USD", amount: 1320, known_count: 3, missing_count: 1 },
  ]);
});

it("filters on brand and product before limiting and keeps lifetime totals across products", async () => {
  const { customers } = await list({
    brand: "brd_summary_main",
    product: "prd_summary_alpha",
    status: "past_due",
    limit: 1,
  });
  expect(customers).toMatchObject([
    {
      id: buyer,
      status: "past_due",
      payment_count: 3,
      license_count: 2,
      revenue: [
        { currency: "EUR", amount: 360, missing_count: 0 },
        { currency: "JPY", amount: 0, missing_count: 1, known_count: 1 },
        { currency: "USD", amount: 1070, missing_count: 1 },
      ],
    },
  ]);
  expect((await list({ brand: "brd_summary_other" })).customers.map(({ id }) => id)).toEqual([
    buyer,
  ]);
  expect(
    (await list({ brand: "brd_summary_other", product: "prd_summary_alpha" })).customers,
  ).toEqual([]);
});

it("sorts by the selected currency before limiting and pages across equal values", async () => {
  const options = { sort: "revenue", currency: "USD", limit: 1 } as const;
  const first = await list(options);
  expect(first.customers.map(({ id }) => id)).toEqual([tied]);
  expect(first.next_cursor).toEqual({ id: tied, value: 1570 });
  const second = await list({ ...options, before: first.next_cursor ?? undefined });
  expect(second.customers.map(({ id }) => id)).toEqual([buyer]);
  const third = await list({ ...options, before: second.next_cursor ?? undefined });
  expect(third.customers.map(({ id }) => id)).toEqual([empty]);
  expect(third.next_cursor).toBeNull();
  expect((await list({ ...options, currency: "EUR" })).customers.map(({ id }) => id)).toEqual([
    buyer,
  ]);
  expect((await dashboard(path, { cookie, body: { sort: "revenue" } })).status).toBe(400);
});

it.each(["payments", "licenses"] as const)("sorts by recorded %s before limiting", async (sort) => {
  const { customers } = await list({ sort, limit: 1 });
  expect(customers.map(({ id }) => id)).toEqual([buyer]);
});

it("finds exact normalized keys independently of pages and respects brand scope", async () => {
  const exact = await list({ q: "summary- alpha", status: "ended", limit: 1 });
  expect(exact.customers).toEqual([]);
  expect(exact.exact_license_id).toBe("lic_SUMMARY-ALPHA");
  expect(exact.query_has_key_match).toBe(true);
  const foreign = await list({ q: "summary-alpha", brand: "brd_summary_other" });
  expect(foreign.exact_license_id).toBeNull();
  expect(foreign.customers).toEqual([]);
});
