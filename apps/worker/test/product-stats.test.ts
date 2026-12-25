import { env } from "cloudflare:test";
import {
  brands,
  connections,
  customers,
  licensePeriods,
  licenses,
  payments,
  plans,
  products,
  refunds,
  sellerUsers,
  users,
} from "@ownkey/core/db/schema";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dashboard, signIn } from "./dashboard-keys";
import { type Seller, seedSeller } from "./helpers";

const now = "2026-11-29T12:00:00.000Z";
const db = drizzle(env.DB);
const userId = "usr_stats_owner";
let seller: Seller;
let cookie: string;

type Stats = {
  from: string;
  to: string;
  currency: string | null;
  products: {
    id: string;
    revenue: number;
    new_licenses: number;
    valid_licenses: number;
    daily: { date: string; revenue: number; valid: number }[];
  }[];
};

beforeAll(async () => {
  seller = await seedSeller("Product stats fixture");
  const foreign = await seedSeller("Product stats foreign fixture");
  const { sellerId } = seller;
  await db.batch([
    db.insert(users).values({ id: userId, email: "stats-owner@example.test" }),
    db.insert(sellerUsers).values({ id: "sus_stats_owner", sellerId, userId, role: "owner" }),
    db.insert(brands).values([
      { id: "brd_stats_main", sellerId, slug: "stats-main", name: "Main" },
      { id: "brd_stats_other", sellerId, slug: "stats-other", name: "Other" },
      { id: "brd_stats_foreign", sellerId: foreign.sellerId, slug: "stats-f", name: "Foreign" },
    ]),
    db.insert(connections).values(
      [
        ["con_stats_main", sellerId, "brd_stats_main"],
        ["con_stats_other", sellerId, "brd_stats_other"],
        ["con_stats_foreign", foreign.sellerId, "brd_stats_foreign"],
      ].map(([id, owner, brandId]) => ({
        id: id as string,
        sellerId: owner as string,
        brandId: brandId as string,
        provider: "polar" as const,
        state: "active" as const,
        mode: "live" as const,
        credentials: "",
      })),
    ),
    db.insert(customers).values([
      { id: "cus_stats", sellerId, email: "stats@example.test" },
      { id: "cus_stats_foreign", sellerId: foreign.sellerId, email: "stats-f@example.test" },
    ]),
    db.insert(products).values([
      { id: "prd_stats_alpha", sellerId, brandId: "brd_stats_main", slug: "alpha", name: "Alpha" },
      { id: "prd_stats_beta", sellerId, brandId: "brd_stats_main", slug: "beta", name: "Beta" },
      { id: "prd_stats_quiet", sellerId, brandId: "brd_stats_main", slug: "quiet", name: "Quiet" },
      { id: "prd_stats_other", sellerId, brandId: "brd_stats_other", slug: "other", name: "Other" },
      {
        id: "prd_stats_foreign",
        sellerId: foreign.sellerId,
        brandId: "brd_stats_foreign",
        slug: "foreign",
        name: "Foreign",
      },
    ]),
    db.insert(plans).values([
      {
        id: "pln_stats_alpha",
        sellerId,
        productId: "prd_stats_alpha",
        name: "M",
        interval: "month",
      },
      { id: "pln_stats_beta", sellerId, productId: "prd_stats_beta", name: "Lifetime" },
      { id: "pln_stats_other", sellerId, productId: "prd_stats_other", name: "Lifetime" },
      {
        id: "pln_stats_foreign",
        sellerId: foreign.sellerId,
        productId: "prd_stats_foreign",
        name: "Lifetime",
      },
    ]),
  ]);

  const license = (id: string, product: string, created: string, owner = sellerId) =>
    db.insert(licenses).values({
      id: `lic_stats_${id}`,
      sellerId: owner,
      key: `STATS-${id}`,
      keyNormalized: `STATS-${id.toUpperCase()}`,
      productId: `prd_stats_${product}`,
      planId: `pln_stats_${product}`,
      customerId: owner === sellerId ? "cus_stats" : "cus_stats_foreign",
      source: "manual",
      paidUntil: null,
      createdAt: created,
    });
  await db.batch([
    license("a1", "alpha", "2026-11-10T09:00:00.000Z"),
    license("a2", "alpha", "2026-10-01T09:00:00.000Z"),
    license("b1", "beta", "2026-11-25T09:00:00.000Z"),
    license("b2", "beta", "2026-11-28T09:00:00.000Z"),
    license("o1", "other", "2026-11-15T09:00:00.000Z"),
    license("f1", "foreign", "2026-11-15T09:00:00.000Z", foreign.sellerId),
  ]);

  const payment = (
    id: string,
    kind: "new" | "renewal",
    amount: number,
    currency: string,
    paidAt: string,
    connectionId = "con_stats_main",
    owner = sellerId,
  ) =>
    db.insert(payments).values({
      id: `pay_stats_${id}`,
      sellerId: owner,
      licenseId: `lic_stats_${id.slice(0, 2)}`,
      customerId: owner === sellerId ? "cus_stats" : "cus_stats_foreign",
      connectionId,
      externalPaymentId: `stats_${id}`,
      kind,
      amount,
      netAmount: id === "a2" ? null : amount - 100,
      currency,
      paidAt,
    });
  await db.batch([
    payment("a1", "new", 1000, "USD", "2026-11-10T09:00:00.000Z"),
    payment("a2_old", "new", 1000, "USD", "2026-10-01T09:00:00.000Z"),
    payment("a2", "renewal", 1000, "USD", "2026-11-01T09:00:00.000Z"),
    payment("b1", "new", 5000, "USD", "2026-11-25T09:00:00.000Z"),
    payment("b2", "new", 3000, "EUR", "2026-11-28T09:00:00.000Z"),
    payment("o1", "new", 700, "USD", "2026-11-15T09:00:00.000Z", "con_stats_other"),
    payment(
      "f1",
      "new",
      9000,
      "USD",
      "2026-11-15T09:00:00.000Z",
      "con_stats_foreign",
      foreign.sellerId,
    ),
  ]);

  const period = (id: string, starts: string, ends: string | null, owner = sellerId) =>
    db.insert(licensePeriods).values({
      id: `per_stats_${id}`,
      sellerId: owner,
      licenseId: `lic_stats_${id.slice(0, 2)}`,
      paymentId: `pay_stats_${id}`,
      startsAt: starts,
      endsAt: ends,
      createdAt: starts,
    });
  await db.batch([
    period("a1", "2026-11-10T09:00:00.000Z", "2026-12-10T09:00:00.000Z"),
    period("a2_old", "2026-10-01T09:00:00.000Z", "2026-11-01T09:00:00.000Z"),
    period("a2", "2026-11-01T09:00:00.000Z", "2026-12-01T09:00:00.000Z"),
    period("b1", "2026-11-25T09:00:00.000Z", null),
    period("b2", "2026-11-28T09:00:00.000Z", null),
    period("o1", "2026-11-15T09:00:00.000Z", null),
    period("f1", "2026-11-15T09:00:00.000Z", null, foreign.sellerId),
  ]);
  await db.insert(refunds).values({
    id: "ref_stats_a2",
    sellerId,
    paymentId: "pay_stats_a2",
    connectionId: "con_stats_main",
    externalRefundId: "stats_a2",
    kind: "refund",
    amount: 500,
    netAmount: 450,
    currency: "USD",
    refundedAt: "2026-11-20T09:00:00.000Z",
  });

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  cookie = await signIn({ sellerId, userId });
});

afterAll(() => vi.useRealTimers());

async function stats(body: object) {
  const response = await dashboard("/app/ops/products.statsForDashboard", { cookie, body });
  expect(response.status).toBe(200);
  return (await response.json()) as Stats;
}

const day = (date: string) =>
  Math.round((Date.parse(date) - Date.parse("2026-10-31")) / 86_400_000);

function series(values: Record<string, number>, from: number) {
  const out = new Array<number>(30).fill(0);
  let running = from;
  for (let index = 0; index < 30; index++) {
    const date = new Date(Date.parse("2026-10-31") + index * 86_400_000).toISOString().slice(0, 10);
    running = values[date] ?? running;
    out[index] = running;
  }
  return out;
}

describe("products.statsForDashboard", () => {
  it("sums each product's 30 days in the main currency and counts its valid licenses per day", async () => {
    const result = await stats({});
    expect({ from: result.from, to: result.to, currency: result.currency }).toEqual({
      from: "2026-10-31",
      to: "2026-11-29",
      currency: "USD",
    });
    const byId = new Map(result.products.map((product) => [product.id, product]));
    expect([...byId.keys()].sort()).toEqual([
      "prd_stats_alpha",
      "prd_stats_beta",
      "prd_stats_other",
      "prd_stats_quiet",
    ]);

    const alpha = byId.get("prd_stats_alpha");
    const alphaRevenue = new Array<number>(30).fill(0);
    alphaRevenue[day("2026-11-10")] = 900;
    alphaRevenue[day("2026-11-20")] = -450;
    expect(alpha?.daily.map(({ revenue }) => revenue)).toEqual(alphaRevenue);
    expect(alpha?.daily.map(({ valid }) => valid)).toEqual(series({ "2026-11-10": 2 }, 1));
    expect(alpha).toMatchObject({
      revenue: 450,
      missing_count: 1,
      new_licenses: 1,
      valid_licenses: 2,
    });

    // The EUR sale counts as a new license but not as revenue in USD.
    const beta = byId.get("prd_stats_beta");
    expect(beta?.daily[day("2026-11-25")]?.revenue).toBe(4900);
    expect(beta?.daily[day("2026-11-28")]?.revenue).toBe(0);
    expect(beta?.daily.map(({ valid }) => valid)).toEqual(
      series({ "2026-11-25": 1, "2026-11-28": 2 }, 0),
    );
    expect(beta).toMatchObject({
      revenue: 4900,
      missing_count: 0,
      new_licenses: 2,
      valid_licenses: 2,
    });

    expect(byId.get("prd_stats_quiet")).toMatchObject({
      revenue: 0,
      new_licenses: 0,
      valid_licenses: 0,
    });
  });

  it("totals each product as Top products does for 30 days", async () => {
    const response = await dashboard("/app/ops/overview.summaryForDashboard", {
      cookie,
      body: { period: "30d" },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const { top_products } = await response.json<{
      top_products: {
        product_id: string;
        amount: number;
        missing_count: number;
      }[];
    }>();
    const { products: rows } = await stats({});
    for (const top of top_products) {
      expect(rows.find((row) => row.id === top.product_id)).toMatchObject({
        revenue: top.amount,
        missing_count: top.missing_count,
      });
    }
    expect(top_products).toHaveLength(3);
  });

  it("counts chosen days alone, with the licenses that were valid on the last one", async () => {
    const result = await stats({ from: "2026-11-01", to: "2026-11-15" });
    expect({ from: result.from, to: result.to }).toEqual({ from: "2026-11-01", to: "2026-11-15" });
    const byId = new Map(result.products.map((product) => [product.id, product]));
    expect(byId.get("prd_stats_alpha")).toMatchObject({
      revenue: 900,
      new_licenses: 1,
      valid_licenses: 2,
    });
    expect(byId.get("prd_stats_alpha")?.daily).toHaveLength(15);
    // Its sales came on 25 and 28 November.
    expect(byId.get("prd_stats_beta")).toMatchObject({
      revenue: 0,
      new_licenses: 0,
      valid_licenses: 0,
    });
  });

  it("scopes products and revenue to a brand", async () => {
    const result = await stats({ brand: "brd_stats_other" });
    expect(result.products.map(({ id, revenue }) => ({ id, revenue }))).toEqual([
      { id: "prd_stats_other", revenue: 600 },
    ]);
    const foreign = await stats({ brand: "brd_stats_foreign" });
    expect(foreign).toMatchObject({ currency: null, products: [] });
  });

  it("omits products with no activity in the currency selected for Top products", async () => {
    const response = await dashboard("/app/ops/overview.summaryForDashboard", {
      cookie,
      body: { period: "30d", basis: "sales", currency: "EUR" },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      top_products: [{ product_id: "prd_stats_beta", currency: "EUR", amount: 3000 }],
    });
  });
});
