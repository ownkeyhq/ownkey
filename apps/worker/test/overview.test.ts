import { createScheduledController, env } from "cloudflare:test";
import {
  activations,
  brands,
  connections,
  customers,
  historicalPaddleAdjustments,
  licenses,
  matchQueue,
  payments,
  plans,
  products,
  providerEvents,
  refunds,
  sellerUsers,
  subscriptions,
  usageDaily,
  users,
} from "@ownkey/core/db/schema";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { dashboard, signIn } from "./dashboard-keys";
import summaryOpenApi from "./fixtures/overview-summary-openapi.json";
import { api, callTool, type Seller, seedSeller } from "./helpers";

const now = "2026-12-01T12:00:00.000Z";
const supportId = "usr_overview_support";
const db = drizzle(env.DB);
let seller: Seller;
let foreign: Seller;

beforeAll(async () => {
  seller = await seedSeller("Overview fixture");
  foreign = await seedSeller("Other seller fixture");
  const { sellerId } = seller;
  const catalog = [
    ["alpha", "Alpha", "brd_atlas", "2026-12-02T00:00:00.000Z", null],
    ["beta", "Beta", "brd_atlas", null, null],
    ["charlie", "Charlie", "brd_atlas", "2026-11-30T00:00:00.000Z", null],
    ["delta", "Delta", "brd_atlas", null, now],
    ["echo", "Echo", "brd_atlas", null, null],
    ["foxtrot", "Foxtrot", "brd_atlas", null, null],
    ["golf", "Golf", "brd_birch", null, null],
    ["foreign", "Foreign", "brd_foreign", null, null],
  ] as const;
  const connectionRows = [
    ["con_polar", "brd_atlas", "polar", "active", null, "fixture-secret"],
    ["con_paddle", "brd_atlas", "paddle_classic", "active", null, "fixture-public-key"],
    ["con_soon", "brd_atlas", "polar", "active", "2027-05-30T12:00:00Z", null],
    ["con_edd", "brd_birch", "edd", "active", null, null],
    ["con_legacy", "brd_birch", "lemonsqueezy", "legacy", "2027-05-29T12:00:00Z", null],
    ["con_late", "brd_birch", "lemonsqueezy", "legacy", "2027-05-31T12:00:00Z", null],
    ["con_closed", "brd_birch", "lemonsqueezy", "closed", "2026-12-02T12:00:00Z", null],
    ["con_foreign", "brd_foreign", "polar", "active", "2026-12-02T12:00:00Z", null],
  ] as const;
  await db.batch([
    db.insert(users).values({ id: supportId, email: "overview-support@example.test" }),
    db
      .insert(sellerUsers)
      .values({ id: "sus_overview_support", sellerId, userId: supportId, role: "support" }),
    db.insert(brands).values([
      { id: "brd_atlas", sellerId, slug: "atlas", name: "Atlas" },
      { id: "brd_birch", sellerId, slug: "birch", name: "Birch" },
      { id: "brd_setup", sellerId, slug: "setup", name: "A Setup" },
      { id: "brd_foreign", sellerId: foreign.sellerId, slug: "foreign", name: "Foreign" },
    ]),
    ...connectionRows.map(([id, brandId, provider, state, closesAt, webhookSecret]) =>
      db.insert(connections).values({
        id,
        sellerId: id === "con_foreign" ? foreign.sellerId : sellerId,
        brandId,
        provider,
        state,
        mode: "live",
        closesAt,
        webhookSecret,
        credentials: "",
      }),
    ),
    db.update(brands).set({ checkoutConnectionId: "con_polar" }).where(eq(brands.id, "brd_atlas")),
    db.update(brands).set({ checkoutConnectionId: "con_legacy" }).where(eq(brands.id, "brd_birch")),
    db.insert(customers).values([
      { id: "cus_fixture", sellerId, email: "buyer@example.test" },
      { id: "cus_foreign", sellerId: foreign.sellerId, email: "different@example.test" },
    ]),
    ...catalog.flatMap(([slug, name, brandId, paidUntil, disabledAt]) => {
      const owner = slug === "foreign" ? foreign.sellerId : sellerId;
      const productId = `prd_${slug}`;
      const planId = `pln_${slug}`;
      return [
        db.insert(products).values({ id: productId, sellerId: owner, brandId, slug, name }),
        db.insert(plans).values({ id: planId, sellerId: owner, productId, name: "Fixture" }),
        db.insert(licenses).values({
          id: `lic_${slug}`,
          sellerId: owner,
          key: slug,
          keyNormalized: slug.toUpperCase(),
          productId,
          planId,
          customerId: slug === "foreign" ? "cus_foreign" : "cus_fixture",
          source: "manual",
          paidUntil,
          disabledAt,
        }),
      ];
    }),
  ]);

  const paymentRows = [
    ["alpha", "alpha", "con_polar", "USD", 1200, "new", "2026-11-25T00:00:00.000Z", null],
    ["alpha_eur", "alpha", "con_polar", "EUR", 20, "new", "2026-11-28T12:00:00.000Z", null],
    ["beta", "beta", "con_polar", "USD", 750, "new", "2026-11-27T00:00:00.000Z", now],
    ["charlie", "charlie", "con_paddle", "USD", 700, "renewal", "2026-11-29T00:00:00.000Z", null],
    ["delta", "delta", "con_polar", "USD", 400, "new", "2026-11-30T00:00:00.000Z", null],
    ["echo", "echo", "con_polar", "USD", 400, "new", "2026-11-30T00:00:00.000Z", null],
    ["foxtrot", "foxtrot", "con_polar", "USD", 400, "renewal", "2026-11-30T00:00:00.000Z", null],
    ["golf", "golf", "con_edd", "EUR", 800, "new", now, null],
    ["before", "alpha", "con_polar", "USD", 10_000, "new", "2026-11-17T23:59:59.999Z", null],
    ["previous_first", "beta", "con_polar", "USD", 200, "new", "2026-11-18T00:00:00.001Z", null],
    ["previous_last", "beta", "con_polar", "GBP", 300, "new", "2026-11-24T12:00:00.000Z", null],
    ["between", "beta", "con_polar", "USD", 9000, "new", "2026-11-24T12:00:00.001Z", null],
    ["after", "beta", "con_polar", "USD", 9000, "new", "2026-12-01T12:00:00.001Z", null],
    [
      "before_refund",
      "charlie",
      "con_paddle",
      "EUR",
      50_000,
      "renewal",
      "2026-12-03T00:00:00.000Z",
      null,
    ],
    [
      "same_day_refund",
      "charlie",
      "con_paddle",
      "USD",
      1000,
      "renewal",
      "2026-12-09T00:00:00.000Z",
      null,
    ],
    [
      "previous_usd",
      "charlie",
      "con_paddle",
      "USD",
      900,
      "renewal",
      "2026-12-17T00:00:00.000Z",
      null,
    ],
    [
      "previous_eur",
      "charlie",
      "con_paddle",
      "EUR",
      100,
      "renewal",
      "2026-12-17T00:00:00.000Z",
      null,
    ],
    ["foreign", "foreign", "con_foreign", "JPY", 10_000, "new", now, null],
  ] as const;
  const refundRows = [
    ["alpha", "alpha", "con_polar", "USD", 100, "2026-11-26T00:00:00.000Z"],
    ["old", "before", "con_polar", "USD", 150, "2026-11-28T00:00:00.000Z"],
    ["later", "before", "con_polar", "USD", 250, "2026-12-04T00:00:00.000Z"],
    ["golf", "golf", "con_edd", "EUR", 50, now],
    ["previous", "before", "con_polar", "USD", 30, "2026-11-21T00:00:00.000Z"],
    ["same_day", "same_day_refund", "con_paddle", "USD", 1000, "2026-12-09T01:00:00.000Z"],
    ["foreign", "foreign", "con_foreign", "JPY", 800, now],
  ] as const;
  const eventRows = [
    ["failed", "con_polar", "failed", now],
    ["young", "con_polar", "pending", "2026-12-01T11:51:00.000Z"],
    ["old", "con_polar", "pending", "2026-12-01T11:49:00.000Z"],
    ["threshold", "con_polar", "pending", "2026-12-01T11:50:00.000Z"],
    ["processed", "con_polar", "processed", "2026-12-01T11:00:00.000Z"],
    ["second_failed", "con_edd", "failed", now],
    ["second_pending", "con_edd", "pending", "2026-12-01T11:49:00.000Z"],
    ["foreign_failed", "con_foreign", "failed", now],
    ["foreign_pending", "con_foreign", "pending", "2026-12-01T11:49:00.000Z"],
  ] as const;

  await db.batch([
    db.insert(usageDaily).values([
      { id: "usd_foreign_7d", sellerId: foreign.sellerId, date: "2026-11-25", validLicenses: 600 },
      { id: "usd_foreign_12m", sellerId: foreign.sellerId, date: "2025-12-02", validLicenses: 700 },
      { id: "usd_fixture", sellerId, date: "2026-11-25", validLicenses: 4 },
      { id: "usd_history_last", sellerId, date: "2026-11-29", validLicenses: 12 },
      { id: "usd_history_after", sellerId, date: "2026-11-30", validLicenses: 13 },
      { id: "usd_history_before", sellerId, date: "2026-11-24", validLicenses: 9 },
      { id: "usd_history_zero", sellerId, date: "2026-11-26", validLicenses: 0 },
    ]),
    ...paymentRows.map(([id, product, connectionId, currency, amount, kind, paidAt, importedAt]) =>
      db.insert(payments).values({
        id: `pay_${id}`,
        sellerId: id === "foreign" ? foreign.sellerId : sellerId,
        licenseId: `lic_${product}`,
        connectionId,
        externalPaymentId: id,
        kind,
        amount,
        currency,
        paidAt,
        importedAt,
      }),
    ),
    ...refundRows.map(([id, payment, connectionId, currency, amount, refundedAt]) =>
      db.insert(refunds).values({
        id: `ref_${id}`,
        sellerId: id === "foreign" ? foreign.sellerId : sellerId,
        paymentId: `pay_${payment}`,
        connectionId,
        externalRefundId: id,
        kind: "refund",
        amount,
        currency,
        refundedAt,
      }),
    ),
    ...(
      [
        ["alpha", "production", null],
        ["beta", "staging", null],
        ["echo", "production", now],
        ["golf", "production", null],
        ["foreign", "production", null],
      ] as const
    ).map(([slug, kind, deactivatedAt]) =>
      db.insert(activations).values({
        id: `act_${slug}`,
        sellerId: slug === "foreign" ? foreign.sellerId : sellerId,
        licenseId: `lic_${slug}`,
        productId: `prd_${slug}`,
        instanceId: slug,
        siteUrl: `https://${slug}.example.test`,
        siteUrlNormalized: `${slug}.example.test`,
        kind,
        firstSeenAt: now,
        lastSeenAt: now,
        deactivatedAt,
      }),
    ),
    ...eventRows.map(([id, connectionId, status, receivedAt]) =>
      db.insert(providerEvents).values({
        id: `evt_${id}`,
        sellerId: connectionId === "con_foreign" ? foreign.sellerId : sellerId,
        connectionId,
        externalEventId: id,
        type: "fixture",
        status,
        receivedAt,
      }),
    ),
    ...(
      [
        ["main", "con_polar", null],
        ["second", "con_edd", null],
        ["resolved", "con_polar", now],
        ["foreign", "con_foreign", null],
      ] as const
    ).map(([id, connectionId, resolvedAt]) =>
      db.insert(matchQueue).values({
        id: `mtq_${id}`,
        sellerId: id === "foreign" ? foreign.sellerId : sellerId,
        connectionId,
        externalSubscriptionId: id,
        payload: {},
        reason: "not_found",
        resolvedAt,
      }),
    ),
    ...(
      [
        ["charlie", "con_polar"],
        ["delta", "con_polar"],
        ["golf", "con_edd"],
        ["foreign", "con_foreign"],
      ] as const
    ).map(([slug, connectionId]) =>
      db.insert(subscriptions).values({
        id: `sub_${slug}`,
        sellerId: slug === "foreign" ? foreign.sellerId : sellerId,
        licenseId: `lic_${slug}`,
        connectionId,
        externalSubscriptionId: slug,
        status: "past_due",
      }),
    ),
  ]);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => vi.useRealTimers());

async function get(path: string, reader = seller) {
  const response = await api(reader.read, "GET", path);
  expect(response.status, response.text).toBe(200);
  return response.body;
}

const dates = [
  "2026-11-25",
  "2026-11-26",
  "2026-11-27",
  "2026-11-28",
  "2026-11-29",
  "2026-11-30",
  "2026-12-01",
];
const summaryPath = "/v1/overview?period=7d";
const attentionPath = "/v1/overview/attention";

describe("overview.validLicenseHistory", () => {
  const path = "/app/ops/overview.validLicenseHistory";
  const body = { from: "2026-11-25", to: "2026-11-29" };

  it("returns one row per day of the window for a support user", async () => {
    const cookie = await signIn({ sellerId: seller.sellerId, userId: supportId });
    const response = await dashboard(path, { cookie, body });
    expect(response.status).toBe(200);
    const { daily } = (await response.json()) as { daily: { date: string }[] };
    expect(daily.map(({ date }) => date)).toEqual(dates.slice(0, 5));
  });

  it("requires a dashboard session and a day a store could have started on", async () => {
    expect((await dashboard(path, { body })).status).toBe(401);
    const cookie = await signIn({ sellerId: seller.sellerId, userId: supportId });
    expect((await dashboard(path, { cookie, body: { ...body, from: "1999-12-31" } })).status).toBe(
      400,
    );
    const days = await dashboard(path, { cookie, body: { from: "2026-11-01", to: "2026-11-23" } });
    expect(days.status).toBe(200);
    expect(((await days.json()) as { daily: unknown[] }).daily).toHaveLength(23);
  });
});

describe("overview.summary", () => {
  it("keeps the public /v1/overview contract of the base commit (criterion 9)", async () => {
    const response = await api(null, "GET", "/openapi.json");
    expect(response.body.paths["/v1/overview"]).toEqual(summaryOpenApi);
  });

  it("keeps currency totals separate and sorts by current revenue (P-O1)", async () => {
    const { revenue } = await get(summaryPath);
    expect(
      revenue.map((row: { currency: string; amount: number }) => [row.currency, row.amount]),
    ).toEqual([
      ["USD", 3600],
      ["EUR", 770],
      ["GBP", 0],
    ]);
  });

  it("puts a current refund currency before currencies with only previous revenue", async () => {
    vi.setSystemTime("2026-12-08T12:00:00.000Z");
    const { revenue } = await get(`${summaryPath}&provider=polar`);
    expect(
      revenue.map((row: { currency: string; amount: number }) => [row.currency, row.amount]),
    ).toEqual([
      ["USD", -250],
      ["EUR", 0],
    ]);
  });

  it.each([
    {
      name: "treats a same-day full refund as no current revenue activity",
      at: "2026-12-15T12:00:00.000Z",
      expected: [
        ["EUR", 0, 50_000],
        ["USD", 0, 0],
      ],
    },
    {
      name: "orders currencies with no current activity by previous revenue",
      at: "2026-12-29T12:00:00.000Z",
      expected: [
        ["USD", 0, 900],
        ["EUR", 0, 100],
      ],
    },
  ])("$name", async ({ at, expected }) => {
    vi.setSystemTime(at);
    const { revenue } = await get(`${summaryPath}&provider=paddle_classic`);
    expect(
      revenue.map((row: { currency: string; amount: number; previous_amount: number }) => [
        row.currency,
        row.amount,
        row.previous_amount,
      ]),
    ).toEqual(expected);
  });

  it("subtracts each refund on its own day, even if its payment is outside the window", async () => {
    const { revenue } = await get(summaryPath);
    expect(revenue[0].daily).toEqual(
      [1200, -100, 750, -150, 700, 1200, 0].map((amount, index) => ({
        date: dates[index],
        amount,
      })),
    );
    expect(revenue[1].daily[6]).toEqual({ date: "2026-12-01", amount: 750 });
  });

  it("scopes revenue and new licenses to the selected brand", async () => {
    const body = await get(`${summaryPath}&brand=brd_birch`);
    expect(body.revenue).toMatchObject([{ currency: "EUR", amount: 750, previous_amount: 0 }]);
    expect(body.new_licenses.count).toBe(1);
    expect(body.valid_licenses).toEqual({
      count: 1,
      seller_count: 5,
      at_period_start: null,
      tier: "start",
    });
    expect(body.production_sites).toBe(1);
    expect(body.top_products).toEqual([
      { product_id: "prd_golf", name: "Golf", currency: "EUR", amount: 750, new_licenses: 1 },
    ]);
  });

  it("scopes money to the selected provider and keeps seller-wide license and site counts", async () => {
    const body = await get(`${summaryPath}&provider=paddle_classic`);
    expect(body.revenue).toMatchObject([{ currency: "USD", amount: 700, previous_amount: 0 }]);
    expect(body.new_licenses.count).toBe(0);
    expect(body.valid_licenses.count).toBe(5);
    expect(body.production_sites).toBe(2);
    expect(body.top_products).toEqual([
      { product_id: "prd_charlie", name: "Charlie", currency: "USD", amount: 700, new_licenses: 0 },
    ]);
  });

  it("uses equal-length windows and excludes payments just outside the previous window", async () => {
    const body = await get(summaryPath);
    expect(body).toMatchObject({
      period: "7d",
      from: "2026-11-25T00:00:00.000Z",
      to: now,
      previous_from: "2026-11-18T00:00:00.000Z",
      previous_to: "2026-11-24T12:00:00.000Z",
      new_licenses: { count: 6, previous_count: 2 },
    });
    expect(body.revenue.map((row: { previous_amount: number }) => row.previous_amount)).toEqual([
      170, 0, 300,
    ]);
  });

  it("counts imported payments on paid_at and returns seven UTC days including empty days", async () => {
    const body = await get(summaryPath);
    expect(body.new_licenses.daily).toEqual(
      [1, 0, 1, 1, 0, 2, 1].map((count, index) => ({ date: dates[index], count })),
    );
    for (const { daily } of body.revenue) {
      expect(daily.map((row: { date: string }) => row.date)).toEqual(dates);
    }
  });

  it("returns 365 aligned UTC dates for 12m and retains the historical sales dates", async () => {
    const body = await get("/v1/overview?period=12m");
    const { daily } = body.new_licenses;
    expect(daily).toHaveLength(365);
    expect(daily[0]).toEqual({ date: "2025-12-02", count: 0 });
    expect(daily.at(-1)).toEqual({ date: "2026-12-01", count: 1 });
    expect(daily.filter((row: { count: number }) => row.count > 0)).toEqual([
      { date: "2026-11-17", count: 1 },
      { date: "2026-11-18", count: 1 },
      { date: "2026-11-24", count: 2 },
      { date: "2026-11-25", count: 1 },
      { date: "2026-11-27", count: 1 },
      { date: "2026-11-28", count: 1 },
      { date: "2026-11-30", count: 2 },
      { date: "2026-12-01", count: 1 },
    ]);
    expect(body.revenue.map((row: { daily: unknown[] }) => row.daily.length)).toEqual([
      365, 365, 365,
    ]);
  });

  it("reads only the seller's usage snapshot on the first day, with no snapshot under a brand", async () => {
    expect((await get(summaryPath)).valid_licenses).toEqual({
      count: 5,
      seller_count: 5,
      at_period_start: 4,
      tier: "start",
    });
    expect((await get("/v1/overview?period=12m")).valid_licenses.at_period_start).toBeNull();
    expect((await get(`${summaryPath}&brand=brd_atlas`)).valid_licenses.at_period_start).toBeNull();
  });

  it("reads daily Cron snapshots for valid licenses after concurrent retries and a new date", async () => {
    const first = "2026-12-01";
    const next = "2026-12-02";
    const snapshots = () =>
      db
        .select({
          id: usageDaily.id,
          sellerId: usageDaily.sellerId,
          date: usageDaily.date,
          count: usageDaily.validLicenses,
        })
        .from(usageDaily)
        .where(inArray(usageDaily.date, [first, next]))
        .orderBy(usageDaily.date, usageDaily.sellerId);
    const tick = (date: string) =>
      worker.scheduled(
        createScheduledController({
          cron: "0 3 * * *",
          scheduledTime: Date.parse(`${date}T03:00:00Z`),
        }),
        env,
      );
    try {
      await db
        .update(licenses)
        .set({ paidUntil: `${first}T03:00:00Z` })
        .where(eq(licenses.id, "lic_foreign"));
      await tick(first);
      const initial = await snapshots();
      expect(initial.map(({ sellerId, date, count }) => ({ sellerId, date, count }))).toEqual([
        { sellerId: seller.sellerId, date: first, count: 5 },
        { sellerId: foreign.sellerId, date: first, count: 0 },
      ]);

      await db.update(licenses).set({ disabledAt: now }).where(eq(licenses.id, "lic_beta"));
      await Promise.all([tick(first), tick(first), tick(next)]);
      expect(await snapshots()).toEqual([
        ...initial.map((row) => ({ ...row, count: row.sellerId === seller.sellerId ? 4 : 0 })),
        expect.objectContaining({ sellerId: seller.sellerId, date: next, count: 3 }),
        expect.objectContaining({ sellerId: foreign.sellerId, date: next, count: 0 }),
      ]);

      vi.setSystemTime("2026-12-07T12:00:00.000Z");
      expect((await get(summaryPath)).valid_licenses).toMatchObject({
        count: 3,
        at_period_start: 4,
      });
      expect((await get(summaryPath, foreign)).valid_licenses.at_period_start).toBe(0);
    } finally {
      await db.batch([
        db.delete(usageDaily).where(inArray(usageDaily.date, [first, next])),
        db.update(licenses).set({ paidUntil: null }).where(eq(licenses.id, "lic_foreign")),
        db.update(licenses).set({ disabledAt: null }).where(eq(licenses.id, "lic_beta")),
      ]);
    }
  });

  it("excludes deactivated and staging activations from production sites", async () => {
    expect((await get(summaryPath)).production_sites).toBe(2);
    expect((await get(`${summaryPath}&brand=brd_atlas`)).production_sites).toBe(1);
  });

  it("ranks up to five products in the largest revenue currency, using new licenses and name for ties", async () => {
    expect((await get(summaryPath)).top_products).toEqual([
      { product_id: "prd_alpha", name: "Alpha", currency: "USD", amount: 950, new_licenses: 2 },
      { product_id: "prd_beta", name: "Beta", currency: "USD", amount: 750, new_licenses: 1 },
      { product_id: "prd_charlie", name: "Charlie", currency: "USD", amount: 700, new_licenses: 0 },
      { product_id: "prd_delta", name: "Delta", currency: "USD", amount: 400, new_licenses: 1 },
      { product_id: "prd_echo", name: "Echo", currency: "USD", amount: 400, new_licenses: 1 },
    ]);
  });

  it("ranks a product with only a refund in the current window", async () => {
    vi.setSystemTime("2026-12-08T12:00:00.000Z");
    const { top_products } = await get(`${summaryPath}&provider=polar`);
    expect(top_products).toEqual([
      { product_id: "prd_alpha", name: "Alpha", currency: "USD", amount: -250, new_licenses: 0 },
    ]);
  });

  it("returns empty money summaries and zero counts when the filter matches no rows", async () => {
    const body = await get(`${summaryPath}&brand=brd_foreign`);
    expect(body).toMatchObject({
      revenue: [],
      new_licenses: { count: 0, previous_count: 0 },
      valid_licenses: { count: 0, seller_count: 5, at_period_start: null, tier: "start" },
      production_sites: 0,
      top_products: [],
    });
  });

  it("switches from start to indie at 501 valid licenses using the unfiltered seller count", async () => {
    const seed = env.DB.prepare(`
      WITH RECURSIVE fixture(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM fixture WHERE n < ?)
      INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
      SELECT 'lic_tier_' || n, ?, 'TIER' || n, 'TIER' || n, 'prd_alpha', 'pln_alpha', 'cus_fixture', 'manual'
      FROM fixture
    `);
    try {
      await seed.bind(495, seller.sellerId).run();
      const path = `${summaryPath}&brand=brd_birch`;
      expect((await get(path)).valid_licenses).toEqual({
        count: 1,
        seller_count: 500,
        at_period_start: null,
        tier: "start",
      });
      await env.DB.prepare("UPDATE licenses SET disabled_at = NULL WHERE id = 'lic_delta'").run();
      expect((await get(path)).valid_licenses).toEqual({
        count: 1,
        seller_count: 501,
        at_period_start: null,
        tier: "indie",
      });
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM licenses WHERE seller_id = ? AND id LIKE 'lic_tier_%'").bind(
          seller.sellerId,
        ),
        env.DB.prepare("UPDATE licenses SET disabled_at = ? WHERE id = 'lic_delta'").bind(now),
      ]);
    }
  });
});

describe("overview.attention", () => {
  it("counts failed events, pending events at 10 and 11 minutes, and unresolved matches", async () => {
    expect(await get(attentionPath)).toMatchObject({
      failed_events: 2,
      pending_events: 3,
      open_matches: 2,
    });
  });

  it("lists active and legacy connections closing within 180 days in chronological order", async () => {
    expect((await get(attentionPath)).closing_connections).toEqual([
      {
        id: "con_legacy",
        provider: "lemonsqueezy",
        brand_id: "brd_birch",
        closes_at: "2027-05-29T12:00:00Z",
      },
      {
        id: "con_soon",
        provider: "polar",
        brand_id: "brd_atlas",
        closes_at: "2027-05-30T12:00:00Z",
      },
    ]);
  });

  it("lists brands with missing or legacy checkout connections, sorted by name", async () => {
    expect((await get(attentionPath)).brands_without_checkout).toEqual([
      { id: "brd_setup", name: "A Setup" },
      { id: "brd_birch", name: "Birch" },
    ]);
  });

  it("lists active and legacy connections without secrets, excluding closed, EDD, and configured connections", async () => {
    expect((await get(attentionPath)).connections_without_secret).toEqual([
      { id: "con_late", provider: "lemonsqueezy", brand_id: "brd_birch" },
      { id: "con_legacy", provider: "lemonsqueezy", brand_id: "brd_birch" },
      { id: "con_soon", provider: "polar", brand_id: "brd_atlas" },
    ]);
  });

  it("agrees with the past-due licenses list, including a lapsed license and excluding a disabled license", async () => {
    const [{ past_due_licenses }, { licenses: rows }] = await Promise.all([
      get(attentionPath),
      get("/v1/licenses?status=past_due"),
    ]);
    expect(rows.map((row: { id: string }) => row.id).sort()).toEqual(["lic_charlie", "lic_golf"]);
    expect(past_due_licenses).toBe(rows.length);
  });

  it("filters attention by connection brand and excludes a brand owned by another seller", async () => {
    const path = `${attentionPath}?brand=`;
    expect(await get(`${path}brd_birch`)).toEqual({
      failed_events: 1,
      pending_events: 1,
      open_matches: 1,
      closing_connections: [
        {
          id: "con_legacy",
          provider: "lemonsqueezy",
          brand_id: "brd_birch",
          closes_at: "2027-05-29T12:00:00Z",
        },
      ],
      brands_without_checkout: [{ id: "brd_birch", name: "Birch" }],
      connections_without_secret: [
        { id: "con_late", provider: "lemonsqueezy", brand_id: "brd_birch" },
        { id: "con_legacy", provider: "lemonsqueezy", brand_id: "brd_birch" },
      ],
      past_due_licenses: 1,
    });
    expect(await get(`${path}brd_foreign`)).toEqual({
      failed_events: 0,
      pending_events: 0,
      open_matches: 0,
      closing_connections: [],
      brands_without_checkout: [],
      connections_without_secret: [],
      past_due_licenses: 0,
    });
  });
  it("matches past-due licenses filtered by product brand and excludes foreign subscriptions", async () => {
    const alpha = {
      id: "sub_attention_birch",
      sellerId: seller.sellerId,
      licenseId: "lic_alpha",
      connectionId: "con_edd",
      externalSubscriptionId: "attention-birch",
      status: "past_due",
    } as const;
    const mismatched = {
      ...alpha,
      id: "sub_attention_foreign",
      sellerId: foreign.sellerId,
      licenseId: "lic_foxtrot",
      connectionId: "con_foreign",
      externalSubscriptionId: "attention-foreign",
    };
    try {
      await db.insert(subscriptions).values([alpha, mismatched]);
      expect((await get(attentionPath)).past_due_licenses).toBe(3);
      for (const [brand, ids] of [
        ["brd_atlas", ["lic_alpha", "lic_charlie"]],
        ["brd_birch", ["lic_golf"]],
      ] as const) {
        const [{ past_due_licenses }, { licenses: rows }] = await Promise.all([
          get(`${attentionPath}?brand=${brand}`),
          get(`/v1/licenses?status=past_due&brand=${brand}`),
        ]);
        expect(rows.map((row: { id: string }) => row.id).sort()).toEqual(ids);
        expect(past_due_licenses).toBe(rows.length);
      }
    } finally {
      await db.batch([
        db.delete(subscriptions).where(eq(subscriptions.id, alpha.id)),
        db.delete(subscriptions).where(eq(subscriptions.id, mismatched.id)),
      ]);
    }
  });
});

it("keeps everything in the second seller's fixture out of the first seller's overview", async () => {
  const [summary, attention] = await Promise.all([
    get(summaryPath, foreign),
    get(attentionPath, foreign),
  ]);
  expect(summary).toMatchObject({
    revenue: [{ currency: "JPY", amount: 9200, previous_amount: 0 }],
    new_licenses: { count: 1, previous_count: 0 },
    valid_licenses: { count: 1, seller_count: 1, at_period_start: 600 },
    production_sites: 1,
    top_products: [{ product_id: "prd_foreign", amount: 9200, new_licenses: 1 }],
  });
  expect(attention).toEqual({
    failed_events: 1,
    pending_events: 1,
    open_matches: 1,
    closing_connections: [
      {
        id: "con_foreign",
        provider: "polar",
        brand_id: "brd_foreign",
        closes_at: "2026-12-02T12:00:00Z",
      },
    ],
    brands_without_checkout: [{ id: "brd_foreign", name: "Foreign" }],
    connections_without_secret: [{ id: "con_foreign", provider: "polar", brand_id: "brd_foreign" }],
    past_due_licenses: 1,
  });
});

it.each([
  ["overview_summary", summaryPath, { period: "7d" }],
  ["overview_attention", attentionPath, {}],
])("serves %s to a read key through both REST and MCP", async (operation, path, input) => {
  const [rest, tool] = await Promise.all([get(path), callTool(seller.read, operation, input)]);
  expect(tool.isError).toBe(false);
  expect(tool.data).toEqual(rest);
});

describe("overview.chart", () => {
  const path = "/app/ops/overview.chart";
  let chartSeller: Seller;
  let cookie: string;

  beforeAll(async () => {
    chartSeller = await seedSeller("Chart fixture");
    const { sellerId } = chartSeller;
    const userId = "usr_chart_owner";
    const productSlugs = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"] as const;
    const paymentRows = [
      ["p1_new", "p1", "con_chart_polar", "USD", 1000, "new", "2026-11-25T08:00:00.000Z"],
      ["p2_new", "p2", "con_chart_polar", "USD", 800, "new", "2026-11-25T09:00:00.000Z"],
      ["p1_renewal", "p1", "con_chart_polar", "USD", 500, "renewal", "2026-11-26T00:00:00.000Z"],
      ["p1_upgrade", "p1", "con_chart_polar", "USD", 300, "upgrade", "2026-11-26T23:59:59.999Z"],
      ["p3_renewal", "p3", "con_chart_polar", "USD", 600, "renewal", "2026-11-27T00:00:00.000Z"],
      ["p4_new", "p4", "con_chart_polar", "USD", 400, "new", "2026-11-27T10:00:00.000Z"],
      ["p5_new", "p5", "con_chart_polar", "USD", 300, "new", "2026-11-28T10:00:00.000Z"],
      ["p6_new", "p6", "con_chart_polar", "USD", 200, "new", "2026-11-28T11:00:00.000Z"],
      ["p7_new", "p7", "con_chart_edd", "USD", 100, "new", "2026-11-29T10:00:00.000Z"],
      ["unlinked", null, "con_chart_polar", "USD", 50, "renewal", "2026-11-29T11:00:00.000Z"],
      ["p1_eur", "p1", "con_chart_polar", "EUR", 900, "new", "2026-11-30T10:00:00.000Z"],
      ["p3_gbp", "p3", "con_chart_polar", "GBP", 500, "new", "2026-11-28T10:00:00.000Z"],
      ["p2_previous", "p2", "con_chart_polar", "USD", 1000, "new", "2026-11-20T10:00:00.000Z"],
      ["p2_before", "p2", "con_chart_polar", "USD", 7000, "new", "2025-12-01T23:59:59.999Z"],
    ] as const;
    await db.batch([
      db.insert(brands).values([
        { id: "brd_chart_a", sellerId, slug: "chart-a", name: "Chart A" },
        { id: "brd_chart_b", sellerId, slug: "chart-b", name: "Chart B" },
      ]),
      db.insert(connections).values([
        {
          id: "con_chart_polar",
          sellerId,
          brandId: "brd_chart_a",
          provider: "polar",
          state: "active",
          mode: "live",
          credentials: "",
        },
        {
          id: "con_chart_edd",
          sellerId,
          brandId: "brd_chart_b",
          provider: "edd",
          state: "active",
          mode: "live",
          credentials: "",
        },
      ]),
      db.insert(customers).values({ id: "cus_chart", sellerId, email: "chart@example.test" }),
      ...productSlugs.flatMap((slug) => [
        db.insert(products).values({
          id: `prd_chart_${slug}`,
          sellerId,
          brandId: slug === "p7" ? "brd_chart_b" : "brd_chart_a",
          slug: `chart-${slug}`,
          name: `Product ${slug.toUpperCase()}`,
          logoUrl: slug === "p1" ? "https://cdn.example.test/p1.png" : null,
        }),
        db.insert(plans).values({
          id: `pln_chart_${slug}`,
          sellerId,
          productId: `prd_chart_${slug}`,
          name: "Fixture",
        }),
        db.insert(licenses).values({
          id: `lic_chart_${slug}`,
          sellerId,
          key: `chart-${slug}`,
          keyNormalized: `CHART-${slug.toUpperCase()}`,
          productId: `prd_chart_${slug}`,
          planId: `pln_chart_${slug}`,
          customerId: "cus_chart",
          source: "manual",
        }),
      ]),
    ]);
    await db.batch([
      db.insert(users).values({ id: userId, email: "chart-owner@example.test" }),
      db.insert(sellerUsers).values({ id: "sus_chart_owner", sellerId, userId, role: "owner" }),
      ...paymentRows.map(([id, product, connectionId, currency, amount, kind, paidAt]) =>
        db.insert(payments).values({
          id: `pay_chart_${id}`,
          sellerId,
          licenseId: product ? `lic_chart_${product}` : null,
          connectionId,
          externalPaymentId: `chart_${id}`,
          kind,
          amount,
          netAmount: amount,
          currency,
          paidAt,
        }),
      ),
      db.insert(refunds).values([
        {
          id: "ref_chart_refund",
          sellerId,
          paymentId: "pay_chart_p1_new",
          connectionId: "con_chart_polar",
          externalRefundId: "chart_refund",
          kind: "refund",
          amount: 200,
          netAmount: 200,
          currency: "USD",
          refundedAt: "2026-11-30T12:00:00.000Z",
        },
        {
          id: "ref_chart_gbp",
          sellerId,
          paymentId: "pay_chart_p3_gbp",
          connectionId: "con_chart_polar",
          externalRefundId: "chart_gbp",
          kind: "refund",
          amount: 500,
          netAmount: 500,
          currency: "GBP",
          refundedAt: "2026-11-28T18:00:00.000Z",
        },
        {
          id: "ref_chart_chargeback",
          sellerId,
          paymentId: "pay_chart_p2_new",
          connectionId: "con_chart_polar",
          externalRefundId: "chart_chargeback",
          kind: "chargeback",
          amount: 800,
          netAmount: 800,
          currency: "USD",
          refundedAt: "2026-12-01T01:00:00.000Z",
        },
      ]),
    ]);
    cookie = await signIn({ sellerId, userId });
  });

  async function chartOf(body: Record<string, unknown>) {
    const response = await dashboard(path, { cookie, body });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json<{
      bucket: string;
      currencies: string[];
      currency: string | null;
      amount: number;
      previous_amount: number;
      missing_count: number;
      previous_missing_count: number;
      products: { id: string; name: string; logo_url: string | null; amount: number }[];
      other: {
        products: number;
        amount: number;
        count: number;
        missing_count: number;
        new_licenses: number;
      };
      buckets: {
        date: string;
        days: number;
        previous: { from: string; to: string; amount: number } | null;
        new: { amount: number; count: number; missing_count: number };
        renewal: { amount: number; count: number; missing_count: number };
        upgrade: { amount: number; count: number; missing_count: number };
        refunds: { amount: number; count: number; missing_count: number };
        products: { amount: number; count: number; missing_count: number }[];
        product_refunds: number[];
        other: { amount: number; count: number; missing_count: number };
      }[];
    }>();
  }
  const pair = (amount: number, count: number, missing_count = 0) => ({
    amount,
    count,
    missing_count,
  });
  const zero = pair(0, 0);

  it("splits each day by kind with amounts and counts, refunds below zero", async () => {
    const chart = await chartOf({ period: "7d" });
    expect(chart).toMatchObject({
      bucket: "day",
      currencies: ["USD", "EUR", "GBP"],
      currency: "USD",
      amount: 3250,
      previous_amount: 1000,
    });
    expect(
      chart.buckets.map(({ date, days, new: n, renewal, upgrade, refunds }) => [
        date,
        days,
        n,
        renewal,
        upgrade,
        refunds,
      ]),
    ).toEqual([
      ["2026-11-25", 1, pair(1800, 2), zero, zero, zero],
      ["2026-11-26", 1, zero, pair(500, 1), pair(300, 1), zero],
      ["2026-11-27", 1, pair(400, 1), pair(600, 1), zero, zero],
      ["2026-11-28", 1, pair(500, 2), zero, zero, zero],
      ["2026-11-29", 1, pair(100, 1), pair(50, 1), zero, zero],
      ["2026-11-30", 1, zero, zero, zero, pair(-200, 1)],
      ["2026-12-01", 1, zero, zero, zero, pair(-800, 1)],
    ]);
  });

  it("ranks the top five products by net revenue in the currency, as Top products does, and puts the rest in Other", async () => {
    const chart = await chartOf({ period: "7d" });
    expect(chart.products.map(({ id, amount, logo_url }) => [id, amount, logo_url])).toEqual([
      ["prd_chart_p1", 1800, "https://cdn.example.test/p1.png"],
      ["prd_chart_p3", 600, null],
      ["prd_chart_p4", 400, null],
      ["prd_chart_p5", 300, null],
      ["prd_chart_p6", 200, null],
    ]);
    const summary = await get(summaryPath, chartSeller);
    expect(chart.products.map(({ id }) => id)).toEqual(
      (summary.top_products as { product_id: string }[]).map(({ product_id }) => product_id),
    );
    expect(chart.other).toEqual({
      products: 2,
      amount: 950,
      count: 3,
      missing_count: 0,
      new_licenses: 2,
    });
    expect(chart.buckets[0]?.products).toEqual([pair(1000, 1), zero, zero, zero, zero]);
    expect(chart.buckets[0]?.other).toEqual(pair(800, 1));
    expect(chart.buckets[3]?.products).toEqual([zero, zero, zero, pair(300, 1), pair(200, 1)]);
    expect(chart.buckets[3]?.other).toEqual(zero);
    expect(chart.buckets[4]?.other).toEqual(pair(150, 2));
    // Top products plots each product net of its refunds, so its line sums to its amount.
    expect(chart.buckets.map((bucket) => bucket.product_refunds[0])).toEqual([
      0, 0, 0, 0, 0, -200, 0,
    ]);
    const net = (summary.top_products as { product_id: string; amount: number }[]).map(
      ({ product_id, amount }) => [product_id, amount],
    );
    expect(
      chart.products.map(({ id }, index) => [
        id,
        chart.buckets.reduce(
          (sum, bucket) =>
            sum + (bucket.products[index]?.amount ?? 0) + (bucket.product_refunds[index] ?? 0),
          0,
        ),
      ]),
    ).toEqual(net);
  });

  it("matches the summary's daily revenue in every currency", async () => {
    const summary = await get(summaryPath, chartSeller);
    for (const { currency, daily } of summary.revenue as {
      currency: string;
      daily: { date: string; amount: number }[];
    }[]) {
      const chart = await chartOf({ period: "7d", currency });
      const byKind = chart.buckets.map((bucket) => ({
        date: bucket.date,
        amount:
          bucket.new.amount + bucket.renewal.amount + bucket.upgrade.amount + bucket.refunds.amount,
      }));
      const byProduct = chart.buckets.map((bucket) => ({
        date: bucket.date,
        amount:
          bucket.products.reduce((sum, product) => sum + product.amount, 0) +
          bucket.other.amount +
          bucket.refunds.amount,
      }));
      expect(chart.currency).toBe(currency);
      expect(byKind).toEqual(daily);
      expect(byProduct).toEqual(daily);
    }
  });

  it("charts the selected currency, keeps a fully refunded one, and falls back for an unknown one", async () => {
    const eur = await chartOf({ period: "7d", currency: "EUR" });
    expect(eur.products.map(({ id }) => id)).toEqual(["prd_chart_p1"]);
    expect(eur.buckets[5]?.new).toEqual(pair(900, 1));
    expect(eur.other).toEqual({
      products: 0,
      amount: 0,
      count: 0,
      missing_count: 0,
      new_licenses: 0,
    });
    const refunded = await chartOf({ period: "7d", currency: "GBP" });
    expect(refunded.amount).toBe(0);
    expect(refunded.buckets[3]).toMatchObject({ new: pair(500, 1), refunds: pair(-500, 1) });
    expect((await chartOf({ period: "7d", currency: "JPY" })).currency).toBe("USD");
  });

  it("scopes to a brand and a provider", async () => {
    for (const filter of [{ brand: "brd_chart_b" }, { provider: "edd" }]) {
      const chart = await chartOf({ period: "7d", ...filter });
      expect(chart.amount).toBe(100);
      expect(chart.products.map(({ id }) => id)).toEqual(["prd_chart_p7"]);
      expect(chart.buckets[4]?.new).toEqual(pair(100, 1));
    }
  });

  it("buckets 12 months into weeks starting Monday, partial at both ends", async () => {
    const chart = await chartOf({ period: "12m" });
    expect(chart.bucket).toBe("week");
    expect(chart.buckets).toHaveLength(53);
    expect(chart.buckets.reduce((sum, bucket) => sum + bucket.days, 0)).toBe(365);
    expect(chart.buckets[0]).toMatchObject({ date: "2025-12-02", days: 6, new: zero });
    expect(chart.buckets[1]).toMatchObject({ date: "2025-12-08", days: 7 });
    expect(chart.buckets.at(-2)).toMatchObject({
      date: "2026-11-23",
      days: 7,
      new: pair(2800, 6),
      renewal: pair(1150, 3),
      upgrade: pair(300, 1),
      refunds: zero,
    });
    expect(chart.buckets.at(-1)).toMatchObject({
      date: "2026-11-30",
      days: 2,
      refunds: pair(-1000, 2),
    });
  });

  it("covers chosen days to their last millisecond and compares them with the days before", async () => {
    const day = await chartOf({ from: "2026-11-26", to: "2026-11-26" });
    expect(day).toMatchObject({
      period: null,
      ongoing: false,
      from: "2026-11-26T00:00:00.000Z",
      to: "2026-11-26T23:59:59.999Z",
      previous_from: "2026-11-25T00:00:00.000Z",
      previous_to: "2026-11-25T23:59:59.999Z",
      amount: 800,
      previous_amount: 1800,
      buckets: [{ date: "2026-11-26", renewal: pair(500, 1), upgrade: pair(300, 1) }],
    });
    expect(day.buckets).toHaveLength(1);
  });

  it("ends a range that includes today now, and draws more than three months as weeks", async () => {
    const all = await chartOf({ period: "12m" });
    const range = await chartOf({ from: "2026-08-01", to: "2026-12-31" });
    expect(range).toMatchObject({ ongoing: true, to: now, bucket: "week", amount: all.amount });
    expect((await chartOf({ from: "2026-09-01", to: "2026-11-30" })).bucket).toBe("day");
  });

  it("draws the earlier period under the days, weeks and months it compares with", async () => {
    const week = await chartOf({ period: "7d" });
    expect(week.buckets.map(({ previous }) => previous)).toEqual(
      ["18", "19", "20", "21", "22", "23", "24"].map((day) => ({
        from: `2026-11-${day}`,
        to: `2026-11-${day}`,
        amount: day === "20" ? 1000 : 0,
      })),
    );

    // October, which November is compared with, has a day more.
    const month = { from: "2026-12-01", to: "2026-12-01" };
    const daily = await chartOf(month);
    expect(daily.buckets.map(({ previous }) => previous?.from)).toEqual(["2026-11-01"]);
    const november = await chartOf({ from: "2026-11-01", to: "2026-11-30" });
    expect(november.buckets.at(-1)?.previous).toMatchObject({ from: "2026-10-30" });
    const weekly = await chartOf({ from: "2026-11-01", to: "2026-11-30", bucket: "week" });
    expect(weekly.buckets.map(({ date, days, previous }) => [date, days, previous?.to])).toEqual([
      ["2026-11-01", 1, "2026-10-01"],
      ["2026-11-02", 7, "2026-10-08"],
      ["2026-11-09", 7, "2026-10-15"],
      ["2026-11-16", 7, "2026-10-22"],
      ["2026-11-23", 7, "2026-10-29"],
      ["2026-11-30", 1, "2026-10-31"],
    ]);
  });

  it("adds up to the same totals in days, weeks and months", async () => {
    const dates = { from: "2025-12-02", to: "2026-11-30" };
    for (const bucket of ["day", "week", "month"]) {
      const chart = await chartOf({ ...dates, bucket });
      expect(chart).toMatchObject({ bucket, amount: 5050, previous_amount: 7000 });
      const sum = (pick: (point: (typeof chart.buckets)[number]) => number) =>
        chart.buckets.reduce((total, point) => total + pick(point), 0);
      expect(
        sum((point) => point.new.amount + point.renewal.amount) +
          sum((point) => point.upgrade.amount + point.refunds.amount),
      ).toBe(5050);
      expect(sum((point) => point.previous?.amount ?? 0)).toBe(7000);
      expect(sum((point) => point.days)).toBe(364);
    }
    // One point is no chart, so a week does not draw as a month.
    expect((await chartOf({ from: "2026-11-02", to: "2026-11-08", bucket: "month" })).bucket).toBe(
      "day",
    );
  });

  it("starts all time at the first payment, of the brand when one is chosen", async () => {
    const all = await chartOf({ period: "all" });
    expect(all).toMatchObject({
      from: "2025-12-01T00:00:00.000Z",
      to: now,
      amount: 11_250,
      previous_amount: 0,
    });
    const brand = await chartOf({ period: "all", brand: "brd_chart_b" });
    expect(brand).toMatchObject({ from: "2026-11-29T00:00:00.000Z", amount: 100 });
  });

  it.each([
    { from: "2026-11-01" },
    { to: "2026-11-01" },
    { from: "2026-11-02", to: "2026-11-01" },
    { from: "1999-12-31", to: "2026-11-02" },
  ])("refuses the dates %o", async (dates) => {
    for (const op of [
      "overview.chart",
      "overview.summaryForDashboard",
      "products.statsForDashboard",
    ])
      expect((await dashboard(`/app/ops/${op}`, { cookie, body: dates })).status, op).toBe(400);
  });

  it("ranks the same products as Top products when refunds and other currencies decide", async () => {
    const other = await seedSeller("Ranked chart fixture");
    const { sellerId } = other;
    const rows = [
      ["lead", "Lead", "USD", 1000, "new", "2026-11-26T10:00:00.000Z"],
      ["netzero", "Net zero", "USD", 500, "renewal", "2026-11-26T11:00:00.000Z"],
      ["old", "Old sale", "USD", 300, "new", "2026-10-01T10:00:00.000Z"],
      ["yak", "Yak", "USD", 400, "renewal", "2026-11-27T11:00:00.000Z"],
      ["zed", "Zed", "USD", 400, "renewal", "2026-11-27T12:00:00.000Z"],
      ["zed_eur", "Zed", "EUR", 100, "new", "2026-11-27T13:00:00.000Z"],
    ] as const;
    const slugs = [...new Set(rows.map(([id]) => id.replace("_eur", "")))];
    await db.batch([
      db.insert(users).values({ id: "usr_chart_ranked", email: "chart-ranked@example.test" }),
      db.insert(sellerUsers).values({
        id: "sus_chart_ranked",
        sellerId,
        userId: "usr_chart_ranked",
        role: "owner",
      }),
      db.insert(brands).values({ id: "brd_chart_ranked", sellerId, slug: "ranked", name: "R" }),
      db.insert(connections).values({
        id: "con_chart_ranked",
        sellerId,
        brandId: "brd_chart_ranked",
        provider: "polar",
        state: "active",
        mode: "live",
        credentials: "",
      }),
      db.insert(customers).values({ id: "cus_ranked", sellerId, email: "ranked@example.test" }),
      ...slugs.flatMap((slug) => [
        db.insert(products).values({
          id: `prd_ranked_${slug}`,
          sellerId,
          brandId: "brd_chart_ranked",
          slug: `ranked-${slug}`,
          name: rows.find(([id]) => id === slug)?.[1] ?? slug,
        }),
        db.insert(plans).values({
          id: `pln_ranked_${slug}`,
          sellerId,
          productId: `prd_ranked_${slug}`,
          name: "Fixture",
        }),
        db.insert(licenses).values({
          id: `lic_ranked_${slug}`,
          sellerId,
          key: `ranked-${slug}`,
          keyNormalized: `RANKED-${slug.toUpperCase()}`,
          productId: `prd_ranked_${slug}`,
          planId: `pln_ranked_${slug}`,
          customerId: "cus_ranked",
          source: "manual",
        }),
      ]),
    ]);
    await db.batch([
      db.insert(payments).values(
        rows.map(([id, , currency, amount, kind, paidAt]) => ({
          id: `pay_ranked_${id}`,
          sellerId,
          licenseId: `lic_ranked_${id.replace("_eur", "")}`,
          connectionId: "con_chart_ranked",
          externalPaymentId: `ranked_${id}`,
          kind,
          amount,
          netAmount: amount,
          currency,
          paidAt,
        })),
      ),
      db.insert(refunds).values(
        (["netzero", "old"] as const).map((id) => ({
          id: `ref_ranked_${id}`,
          sellerId,
          paymentId: `pay_ranked_${id}`,
          connectionId: "con_chart_ranked",
          externalRefundId: `ranked_${id}`,
          kind: "refund" as const,
          amount: id === "netzero" ? 500 : 300,
          netAmount: id === "netzero" ? 500 : null,
          currency: "USD",
          refundedAt: "2026-11-28T10:00:00.000Z",
        })),
      ),
    ]);
    const rankedCookie = await signIn({ sellerId, userId: "usr_chart_ranked" });
    const summaryResponse = await dashboard("/app/ops/overview.summaryForDashboard", {
      cookie: rankedCookie,
      body: { period: "7d" },
    });
    expect(summaryResponse.status).toBe(200);
    const summary = await summaryResponse.json<{
      top_products: { product_id: string; missing_count: number }[];
    }>();
    expect(summary.top_products).toContainEqual(
      expect.objectContaining({
        product_id: "prd_ranked_old",
        missing_count: 1,
      }),
    );
    const response = await dashboard(path, { cookie: rankedCookie, body: { period: "7d" } });
    const chart = await response.json<Awaited<ReturnType<typeof chartOf>>>();
    const expected = ["lead", "zed", "yak", "old"].map((slug) => `prd_ranked_${slug}`);
    expect(
      (summary.top_products as { product_id: string }[]).map(({ product_id }) => product_id),
    ).toEqual(expected);
    expect(chart.products.map(({ id, amount }) => [id, amount])).toEqual(
      expected.map((id, index) => [id, [1000, 400, 400, 0][index]]),
    );
    expect(chart.other).toMatchObject({ products: 1, amount: 500, count: 1 });
  });

  it("opens on the summary's first currency when another nets to zero each day", async () => {
    const other = await seedSeller("Netted chart fixture");
    const { sellerId } = other;
    await db.batch([
      db.insert(users).values({ id: "usr_chart_netted", email: "chart-netted@example.test" }),
      db.insert(sellerUsers).values({
        id: "sus_chart_netted",
        sellerId,
        userId: "usr_chart_netted",
        role: "owner",
      }),
      db.insert(brands).values({ id: "brd_chart_netted", sellerId, slug: "netted", name: "N" }),
      db.insert(connections).values({
        id: "con_chart_netted",
        sellerId,
        brandId: "brd_chart_netted",
        provider: "polar",
        state: "active",
        mode: "live",
        credentials: "",
      }),
      db.insert(payments).values([
        {
          id: "pay_netted_old",
          sellerId,
          connectionId: "con_chart_netted",
          externalPaymentId: "netted_old",
          kind: "new",
          amount: 300,
          netAmount: 300,
          currency: "USD",
          paidAt: "2026-10-01T00:00:00.000Z",
        },
        {
          id: "pay_netted_gbp",
          sellerId,
          connectionId: "con_chart_netted",
          externalPaymentId: "netted_gbp",
          kind: "new",
          amount: 500,
          netAmount: 500,
          currency: "GBP",
          paidAt: "2026-11-28T10:00:00.000Z",
        },
      ]),
      db.insert(refunds).values([
        {
          id: "ref_netted_usd",
          sellerId,
          paymentId: "pay_netted_old",
          connectionId: "con_chart_netted",
          externalRefundId: "netted_usd",
          kind: "refund",
          amount: 100,
          netAmount: 100,
          currency: "USD",
          refundedAt: "2026-11-27T10:00:00.000Z",
        },
        {
          id: "ref_netted_gbp",
          sellerId,
          paymentId: "pay_netted_gbp",
          connectionId: "con_chart_netted",
          externalRefundId: "netted_gbp",
          kind: "refund",
          amount: 500,
          netAmount: 500,
          currency: "GBP",
          refundedAt: "2026-11-28T18:00:00.000Z",
        },
      ]),
    ]);
    const summary = await get(summaryPath, other);
    const nettedCookie = await signIn({ sellerId, userId: "usr_chart_netted" });
    const response = await dashboard(path, { cookie: nettedCookie, body: { period: "7d" } });
    const chart = await response.json<Awaited<ReturnType<typeof chartOf>>>();
    expect(summary.revenue[0].currency).toBe("USD");
    expect(chart).toMatchObject({ currency: "USD", currencies: ["USD", "GBP"], amount: -100 });
  });

  it("returns empty buckets for a seller with no revenue and needs a session", async () => {
    expect((await dashboard(path, { body: { period: "7d" } })).status).toBe(401);
    const empty = await seedSeller("Empty chart fixture");
    await db.batch([
      db.insert(users).values({ id: "usr_chart_empty", email: "chart-empty@example.test" }),
      db.insert(sellerUsers).values({
        id: "sus_chart_empty",
        sellerId: empty.sellerId,
        userId: "usr_chart_empty",
        role: "owner",
      }),
    ]);
    const emptyCookie = await signIn({ sellerId: empty.sellerId, userId: "usr_chart_empty" });
    const response = await dashboard(path, { cookie: emptyCookie, body: { period: "7d" } });
    const chart = await response.json<Awaited<ReturnType<typeof chartOf>>>();
    expect(chart).toMatchObject({ currencies: [], currency: null, amount: 0, products: [] });
    expect(chart.buckets.map(({ date, new: n, other }) => [date, n, other])).toEqual(
      dates.map((date) => [date, zero, zero]),
    );
  });

  it("totals verified proceeds and reports missing evidence across sales and adjustments", async () => {
    await db.batch([
      db.insert(connections).values({
        id: "con_chart_refund_source",
        sellerId: chartSeller.sellerId,
        brandId: "brd_chart_b",
        provider: "paddle_classic",
        state: "active",
        mode: "live",
        credentials: "",
      }),
      db.update(payments).set({ netAmount: 850 }).where(eq(payments.id, "pay_chart_p1_new")),
      db.update(payments).set({ netAmount: -50 }).where(eq(payments.id, "pay_chart_p1_renewal")),
      db.update(payments).set({ netAmount: 0 }).where(eq(payments.id, "pay_chart_p6_new")),
      db
        .update(payments)
        .set({ netAmount: null })
        .where(
          inArray(payments.id, ["pay_chart_p2_new", "pay_chart_p7_new", "pay_chart_p2_previous"]),
        ),
      db.update(refunds).set({ netAmount: 180 }).where(eq(refunds.id, "ref_chart_refund")),
      db.update(refunds).set({ netAmount: null }).where(eq(refunds.id, "ref_chart_chargeback")),
      db.insert(historicalPaddleAdjustments).values({
        id: "ref_chart_archived",
        sellerId: chartSeller.sellerId,
        paymentId: "pay_chart_p1_new",
        connectionId: "con_chart_refund_source",
        externalRefundId: "fixture-archived",
        externalOrderId: "fixture-order",
        kind: "refund",
        amount: 100,
        currency: "USD",
        refundedAt: "2026-11-29T12:00:00.000Z",
      }),
    ]);
    const chart = await chartOf({ period: "7d", currency: "USD" });
    const totals = {
      currency: "USD",
      amount: 2270,
      missing_count: 4,
      known_count: 9,
      previous_amount: 0,
      previous_missing_count: 1,
    };
    expect(chart).toMatchObject(totals);
    expect(chart.buckets[0]?.new).toEqual(pair(850, 2, 1));
    expect(chart.buckets[1]?.renewal).toEqual(pair(-50, 1));
    expect(chart.buckets[3]?.new).toEqual(pair(300, 2));
    expect(chart.buckets[4]?.refunds).toEqual(pair(0, 1, 1));
    expect(chart.buckets[5]?.refunds).toEqual(pair(-180, 1));
    expect(chart.buckets[6]?.refunds).toEqual(pair(0, 1, 1));

    const response = await dashboard("/app/ops/overview.summaryForDashboard", {
      cookie,
      body: { period: "7d" },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      revenue: [
        {
          ...totals,
          has_transactions: true,
          daily: expect.arrayContaining([
            { date: "2026-11-25", amount: 850, missing_count: 1, known_count: 1 },
          ]),
        },
        { currency: "EUR", amount: 900, missing_count: 0 },
        { currency: "GBP", amount: 0, missing_count: 0 },
      ],
      top_products: expect.arrayContaining([
        {
          product_id: "prd_chart_p1",
          name: "Product P1",
          currency: "USD",
          amount: 920,
          new_licenses: 2,
          missing_count: 1,
          known_count: 4,
          sales_only: false,
        },
        expect.objectContaining({
          product_id: "prd_chart_p2",
          amount: 0,
          known_count: 0,
          missing_count: 2,
        }),
      ]),
    });
    expect(await chartOf({ period: "7d", brand: "brd_chart_a", provider: "polar" })).toMatchObject({
      currency: "USD",
      amount: 2270,
      missing_count: 3,
    });
    expect(
      await chartOf({ period: "7d", brand: "brd_chart_b", provider: "paddle_classic" }),
    ).toMatchObject({ currency: null, amount: 0, missing_count: 0 });
    const perProduct = await dashboard("/app/ops/products.statsForDashboard", {
      cookie,
      body: { brand: "brd_chart_a" },
    });
    expect(perProduct.status, await perProduct.clone().text()).toBe(200);
    expect(await perProduct.json()).toMatchObject({
      currency: "USD",
      products: expect.arrayContaining([
        expect.objectContaining({ id: "prd_chart_p1", revenue: 920, missing_count: 1 }),
      ]),
    });
    expect((await get(summaryPath, chartSeller)).revenue).toMatchObject([
      { currency: "USD", amount: 3250 },
      { currency: "EUR", amount: 900 },
      { currency: "GBP", amount: 0 },
    ]);

    const combined = { period: "7d", currency: "USD", basis: "revenue" } as const;
    const combinedChart = await chartOf(combined);
    expect(combinedChart).toMatchObject({ ...totals, previous_amount: 1000 });
    expect(combinedChart.buckets[0]?.new).toEqual(pair(1650, 2, 1));
    expect(combinedChart.buckets[3]?.new).toEqual(pair(300, 2));
    expect(combinedChart.buckets[4]?.refunds).toEqual(pair(-100, 1, 1));
    expect(combinedChart.buckets[6]?.refunds).toEqual(pair(-800, 1, 1));
    const combinedSummary = await dashboard("/app/ops/overview.summaryForDashboard", {
      cookie,
      body: combined,
    });
    expect(combinedSummary.status).toBe(200);
    expect(await combinedSummary.json()).toMatchObject({
      revenue: [{ ...totals, previous_amount: 1000 }, { currency: "EUR" }, { currency: "GBP" }],
    });
    const combinedProducts = await dashboard("/app/ops/products.statsForDashboard", {
      cookie,
      body: { brand: "brd_chart_a", currency: "USD", basis: "revenue" },
    });
    expect(combinedProducts.status).toBe(200);
    expect(await combinedProducts.json()).toMatchObject({
      products: expect.arrayContaining([
        expect.objectContaining({ id: "prd_chart_p1", revenue: 820, missing_count: 1 }),
        expect.objectContaining({ id: "prd_chart_p2", revenue: 1000, missing_count: 3 }),
      ]),
    });

    await db.update(refunds).set({ amount: 1000 }).where(eq(refunds.id, "ref_chart_refund"));
    const salesWithOverlap = await chartOf({ period: "7d", currency: "USD", basis: "sales" });
    expect(salesWithOverlap.buckets.find(({ date }) => date === "2026-11-29")?.refunds).toEqual(
      pair(-100, 1),
    );
    expect(salesWithOverlap.buckets.find(({ date }) => date === "2026-11-30")?.refunds).toEqual(
      pair(-900, 1),
    );
  });

  it("opens on the currency of a verified zero sale over prior-only proceeds", async () => {
    await db.batch([
      db.update(payments).set({ netAmount: 0 }).where(eq(payments.id, "pay_chart_p7_new")),
      db.insert(payments).values({
        id: "pay_chart_prior_only",
        sellerId: chartSeller.sellerId,
        connectionId: "con_chart_edd",
        licenseId: "lic_chart_p7",
        externalPaymentId: "chart_prior_only",
        kind: "renewal",
        amount: 900,
        netAmount: 800,
        currency: "CAD",
        paidAt: "2026-10-15T00:00:00.000Z",
      }),
    ]);
    const brand = "brd_chart_b";
    const chart = await chartOf({ period: "30d", brand });
    expect(chart).toMatchObject({
      currency: "USD",
      currencies: ["USD"],
      amount: 0,
      missing_count: 0,
    });
    const summary = await dashboard("/app/ops/overview.summaryForDashboard", {
      cookie,
      body: { period: "30d", brand },
    });
    expect(summary.status).toBe(200);
    expect(await summary.json()).toMatchObject({
      revenue: [
        { currency: "USD", amount: 0, has_transactions: true, missing_count: 0 },
        { currency: "CAD", amount: 0, has_transactions: false, previous_amount: 800 },
      ],
    });
    const products = await dashboard("/app/ops/products.statsForDashboard", {
      cookie,
      body: { brand, currency: "CAD" },
    });
    expect(products.status).toBe(200);
    expect(await products.json()).toMatchObject({ currency: "USD", currencies: ["USD"] });

    await db
      .update(payments)
      .set({ netAmount: null, paidAt: "2026-11-30T11:00:00.000Z", currency: "ZAR" })
      .where(eq(payments.id, "pay_chart_prior_only"));
    expect(await chartOf({ period: "30d", brand })).toMatchObject({
      currency: "ZAR",
      currencies: ["ZAR", "USD"],
      amount: 0,
      missing_count: 1,
      known_count: 0,
    });
    const partialProducts = await dashboard("/app/ops/products.statsForDashboard", {
      cookie,
      body: { brand },
    });
    expect(partialProducts.status).toBe(200);
    expect(await partialProducts.json()).toMatchObject({
      currency: "ZAR",
      products: [{ id: "prd_chart_p7", revenue: 0, missing_count: 1, known_count: 0 }],
    });

    const fullSales = await chartOf({ period: "30d", brand, currency: "ZAR", basis: "sales" });
    expect(fullSales).toMatchObject({
      currency: "ZAR",
      amount: 900,
      missing_count: 0,
      known_count: 1,
    });

    const [salesSummary, salesProducts] = await Promise.all([
      dashboard("/app/ops/overview.summaryForDashboard", {
        cookie,
        body: { period: "30d", brand, currency: "ZAR", basis: "sales" },
      }),
      dashboard("/app/ops/products.statsForDashboard", {
        cookie,
        body: { brand, currency: "ZAR", basis: "sales" },
      }),
    ]);
    expect(salesSummary.status).toBe(200);
    expect(salesProducts.status).toBe(200);
    const overview = await salesSummary.json<{ revenue: unknown[]; top_products: unknown[] }>();
    expect(overview.revenue[0]).toMatchObject({ currency: "ZAR", amount: 900, missing_count: 0 });
    expect(overview.top_products[0]).toMatchObject({
      currency: "ZAR",
      amount: 900,
      product_id: "prd_chart_p7",
    });
    expect(await salesProducts.json()).toMatchObject({
      currency: "ZAR",
      currencies: ["ZAR", "USD"],
      products: [{ id: "prd_chart_p7", revenue: 900, missing_count: 0 }],
    });
  });
});
