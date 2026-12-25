import { env } from "cloudflare:test";
import {
  brands,
  connections,
  customers,
  licenses,
  payments,
  plans,
  products,
  refunds,
  sellerUsers,
  users,
} from "@ownkey/core/db/schema";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { dashboard, signIn } from "./dashboard-keys";
import { api, type Json, type Seller, seedSeller } from "./helpers";

const db = drizzle(env.DB);
const now = "2026-12-01T12:00:00.000Z";
let seller: Seller;
let cookie: string;

// One Paddle Classic account, connected under Host, also renews Guest's product.
beforeAll(async () => {
  seller = await seedSeller("Shared account fixture");
  const { sellerId } = seller;
  const userId = "usr_shared_owner";
  const slugs = ["host", "guest"] as const;
  await db.batch([
    db.insert(users).values({ id: userId, email: "shared-owner@example.test" }),
    db.insert(sellerUsers).values({ id: "sus_shared_owner", sellerId, userId, role: "owner" }),
    ...slugs.flatMap((slug) => [
      db.insert(brands).values({ id: `brd_${slug}`, sellerId, slug, name: slug }),
      db
        .insert(products)
        .values({ id: `prd_${slug}`, sellerId, brandId: `brd_${slug}`, slug, name: slug }),
      db
        .insert(plans)
        .values({ id: `pln_${slug}`, sellerId, productId: `prd_${slug}`, name: "Fixture" }),
      db.insert(customers).values({ id: `cus_${slug}`, sellerId, email: `${slug}@example.test` }),
      db.insert(licenses).values({
        id: `lic_${slug}`,
        sellerId,
        key: slug,
        keyNormalized: slug.toUpperCase(),
        productId: `prd_${slug}`,
        planId: `pln_${slug}`,
        customerId: `cus_${slug}`,
        source: "manual",
      }),
    ]),
    db.insert(connections).values(
      (
        [
          ["con_shared", "brd_host", "paddle_classic"],
          ["con_guest", "brd_guest", "polar"],
        ] as const
      ).map(([id, brandId, provider]) => ({
        id,
        sellerId,
        brandId,
        provider,
        state: "active" as const,
        mode: "live" as const,
        credentials: "",
      })),
    ),
  ]);
  await db.batch([
    db.insert(customers).values({ id: "cus_unlinked", sellerId, email: "unlinked@example.test" }),
    ...(
      [
        ["host", "host", "con_shared", 1000, "USD", "2026-11-28T10:00:00.000Z"],
        ["guest", "guest", "con_shared", 500, "USD", "2026-11-28T11:00:00.000Z"],
        ["guest_eur", "guest", "con_shared", 70, "EUR", "2026-11-28T12:00:00.000Z"],
        ["guest_polar", "guest", "con_guest", 30, "USD", "2026-11-29T10:00:00.000Z"],
        ["guest_previous", "guest", "con_shared", 400, "USD", "2026-10-20T10:00:00.000Z"],
        ["unlinked", null, "con_shared", 8, "USD", "2026-11-29T11:00:00.000Z"],
      ] as const
    ).map(([id, slug, connectionId, amount, currency, paidAt]) =>
      db.insert(payments).values({
        id: `pay_${id}`,
        sellerId,
        customerId: `cus_${slug ?? "unlinked"}`,
        licenseId: slug && `lic_${slug}`,
        connectionId,
        externalPaymentId: id,
        kind: "renewal",
        amount,
        netAmount: amount,
        currency,
        paidAt,
      }),
    ),
    db.insert(refunds).values({
      id: "ref_guest",
      sellerId,
      paymentId: "pay_guest",
      connectionId: "con_shared",
      externalRefundId: "guest",
      kind: "refund",
      amount: 200,
      netAmount: 200,
      currency: "USD",
      refundedAt: "2026-11-30T10:00:00.000Z",
    }),
  ]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  cookie = await signIn({ sellerId, userId });
});

afterAll(() => vi.useRealTimers());

async function op(name: string, body: object) {
  const response = await dashboard(`/app/ops/${name}`, { cookie, body });
  const output = (await response.json()) as Json;
  expect(response.status, JSON.stringify(output)).toBe(200);
  return output;
}

async function get(path: string) {
  const response = await api(seller.read, "GET", path);
  expect(response.status, response.text).toBe(200);
  return response.body;
}

const amounts = (rows: Json[]) =>
  Object.fromEntries(rows.map(({ currency, amount }) => [currency, amount]));

it.each([
  {
    brand: "brd_host",
    product: "prd_host",
    revenue: { USD: 1008 },
    previous: 0,
    refunded: 0,
    productRevenue: 1000,
    payments: ["pay_unlinked", "pay_host"],
    currencies: ["USD"],
    customers: { cus_host: { USD: 1000 }, cus_unlinked: { USD: 8 } },
  },
  {
    brand: "brd_guest",
    product: "prd_guest",
    revenue: { USD: 330, EUR: 70 },
    previous: 400,
    refunded: -200,
    productRevenue: 330,
    payments: ["pay_guest_polar", "pay_guest_eur", "pay_guest", "pay_guest_previous"],
    currencies: ["EUR", "USD"],
    customers: { cus_guest: { USD: 730, EUR: 70 } },
  },
])("counts a shared account's payments under the product's brand: $brand", async (expected) => {
  const { brand, product } = expected;
  const report = { brand, period: "30d", basis: "revenue" };

  for (const summary of [
    await get(`/v1/overview?period=30d&brand=${brand}`),
    await op("overview.summaryForDashboard", report),
  ]) {
    expect(amounts(summary.revenue)).toEqual(expected.revenue);
    expect(summary.revenue[0].previous_amount).toBe(expected.previous);
    expect(
      summary.top_products.map((row: Json) => [row.product_id, row.currency, row.amount]),
    ).toEqual([[product, "USD", expected.productRevenue]]);
  }

  const chart = await op("overview.chart", report);
  expect(chart).toMatchObject({
    amount: expected.revenue.USD,
    previous_amount: expected.previous,
    products: [{ id: product }],
  });
  expect(chart.buckets.reduce((sum: number, bucket: Json) => sum + bucket.refunds.amount, 0)).toBe(
    expected.refunded,
  );

  const stats = await op("products.statsForDashboard", { brand, basis: "revenue" });
  expect(stats.products.map(({ id, revenue }: Json) => [id, revenue])).toEqual([
    [product, expected.productRevenue],
  ]);
  expect([...stats.currencies].sort()).toEqual(expected.currencies);

  const listed = await op("payments.listDashboard", { brand });
  expect(listed.payments.map(({ id }: Json) => id)).toEqual(expected.payments);
  expect(listed.currencies).toEqual(expected.currencies);
  expect((await get(`/v1/payments?brand=${brand}`)).payments.map(({ id }: Json) => id)).toEqual(
    expected.payments,
  );

  const { customers: rows } = await op("customers.listSummaries", { brand, basis: "revenue" });
  expect(Object.fromEntries(rows.map((row: Json) => [row.id, amounts(row.revenue)]))).toEqual(
    expected.customers,
  );
});

it("names each payment's brand for a customer of both", async () => {
  await env.DB.prepare(
    "UPDATE payments SET customer_id = 'cus_host' WHERE id = 'pay_guest_eur'",
  ).run();
  const { payments: rows } = await op("payments.listByCustomerWithMoney", { customer: "cus_host" });
  expect(rows.map(({ id, brand_id }: Json) => [id, brand_id])).toEqual([
    ["pay_guest_eur", "brd_guest"],
    ["pay_host", "brd_host"],
  ]);
  const { customers: guest } = await op("customers.listSummaries", {
    brand: "brd_guest",
    basis: "revenue",
    sort: "payments",
  });
  expect(guest.map((row: Json) => [row.id, row.payment_count, amounts(row.revenue)])).toEqual([
    ["cus_guest", 3, { USD: 730 }],
    ["cus_host", 1, { EUR: 70 }],
  ]);
});

it("combines the brand with the payment's provider", async () => {
  const guest = "/v1/overview?period=30d&brand=brd_guest";
  expect(amounts((await get(`${guest}&provider=paddle_classic`)).revenue)).toEqual({
    USD: 300,
    EUR: 70,
  });
  expect(amounts((await get(`${guest}&provider=polar`)).revenue)).toEqual({ USD: 30 });
  const chart = await op("overview.chart", {
    brand: "brd_guest",
    provider: "paddle_classic",
    period: "30d",
  });
  expect(chart.amount).toBe(300);
});
