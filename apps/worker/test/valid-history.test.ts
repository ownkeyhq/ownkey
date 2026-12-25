import { env } from "cloudflare:test";
import {
  activations,
  brands,
  connections,
  customers,
  externalRefs,
  licensePeriods,
  licenses,
  payments,
  plans,
  products,
  refunds,
  sellerUsers,
  subscriptions,
  users,
} from "@ownkey/core/db/schema";
import { eq, like } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { dashboard, signIn } from "./dashboard-keys";
import { api, type Seller, seedSeller } from "./helpers";

const now = "2026-11-29T12:00:00.000Z";
const window = { from: "2026-11-20", to: "2026-11-29" };
const days = Array.from({ length: 10 }, (_, index) => `2026-11-${20 + index}`);
const userId = "usr_history_owner";
const db = drizzle(env.DB);
let seller: Seller;
let foreign: Seller;
let cookie: string;

type Period = {
  id?: string;
  starts: string;
  ends: string | null;
  voided?: string;
  payment?: string;
  created?: string;
};
type Payment = {
  id: string;
  kind: "new" | "renewal";
  paidAt: string;
  imported?: boolean;
  amount?: number;
};
type Fixture = {
  slug: string;
  product: "monthly" | "lifetime" | "other" | "foreign";
  created: string;
  paidUntil: string | null;
  disabled?: string;
  periods: Period[];
  payments?: Payment[];
};

// Each fixture names the break its counts catch.
const fixtures: Fixture[] = [
  {
    // A renewal chain must count on every day it covers.
    slug: "renewed",
    product: "monthly",
    created: "2026-09-05T10:00:00.000Z",
    paidUntil: "2026-12-05T10:00:00.000Z",
    payments: [
      { id: "renewed_1", kind: "new", paidAt: "2026-09-05T10:00:00.000Z" },
      { id: "renewed_2", kind: "renewal", paidAt: "2026-10-05T10:00:00.000Z" },
      { id: "renewed_3", kind: "renewal", paidAt: "2026-11-05T10:00:00.000Z" },
    ],
    periods: [
      {
        starts: "2026-09-05T10:00:00.000Z",
        ends: "2026-10-05T10:00:00.000Z",
        payment: "renewed_1",
      },
      {
        starts: "2026-10-05T10:00:00.000Z",
        ends: "2026-11-05T10:00:00.000Z",
        payment: "renewed_2",
      },
      {
        starts: "2026-11-05T10:00:00.000Z",
        ends: "2026-12-05T10:00:00.000Z",
        payment: "renewed_3",
      },
    ],
  },
  {
    // A lapse between periods must not count; valid means valid at the end of the day.
    slug: "lapsed",
    product: "monthly",
    created: "2026-10-01T00:00:00.000Z",
    paidUntil: "2026-12-25T08:00:00.000Z",
    payments: [{ id: "lapsed_back", kind: "renewal", paidAt: "2026-11-25T08:00:00.000Z" }],
    periods: [
      { starts: "2026-10-01T00:00:00.000Z", ends: "2026-11-22T10:00:00.000Z" },
      {
        starts: "2026-11-25T08:00:00.000Z",
        ends: "2026-12-25T08:00:00.000Z",
        payment: "lapsed_back",
      },
    ],
  },
  {
    // An open period (lifetime) never ends; the license counts only from its creation.
    slug: "lifetime",
    product: "lifetime",
    created: "2026-11-23T15:00:00.000Z",
    paidUntil: null,
    periods: [{ starts: "2026-11-23T15:00:00.000Z", ends: null }],
  },
  {
    // A refunded period counts until its void, not until its end, and a refunded year never
    // reads as expiring before its refund.
    slug: "refunded",
    product: "monthly",
    created: "2026-11-10T00:00:00.000Z",
    paidUntil: "2026-11-10T00:00:00.000Z",
    periods: [
      {
        starts: "2026-11-10T00:00:00.000Z",
        ends: "2027-11-10T00:00:00.000Z",
        voided: "2026-11-24T06:00:00.000Z",
      },
    ],
  },
  {
    // A disabled license counts until it was disabled.
    slug: "disabled",
    product: "monthly",
    created: "2026-11-01T00:00:00.000Z",
    paidUntil: "2026-12-01T00:00:00.000Z",
    disabled: "2026-11-26T09:00:00.000Z",
    periods: [{ starts: "2026-11-01T00:00:00.000Z", ends: "2026-12-01T00:00:00.000Z" }],
  },
  {
    // An EDD import's period counts from its source start, not from the day it was imported.
    slug: "edd",
    product: "other",
    created: "2025-06-01T00:00:00.000Z",
    paidUntil: "2026-11-27T00:00:00.000Z",
    periods: [
      {
        id: "imported",
        starts: "2025-06-01T00:00:00.000Z",
        ends: "2026-11-27T00:00:00.000Z",
        created: "2026-11-28T00:00:00.000Z",
      },
    ],
  },
  {
    // Imported payments before the imported period cover their plan interval, a free one too; a
    // fully refunded one covers nothing, and coverage stops at the imported period.
    slug: "lemon",
    product: "monthly",
    created: "2026-10-10T00:00:00.000Z",
    paidUntil: "2026-12-25T00:00:00.000Z",
    payments: [
      { id: "lemon_new", kind: "new", paidAt: "2026-10-10T00:00:00.000Z", imported: true },
      { id: "lemon_refunded", kind: "renewal", paidAt: "2026-11-21T12:00:00.000Z", imported: true },
      {
        id: "lemon_renewal",
        kind: "renewal",
        paidAt: "2026-11-22T00:00:00.000Z",
        imported: true,
        amount: 0,
      },
      { id: "lemon_latest", kind: "renewal", paidAt: "2026-11-25T00:00:00.000Z", imported: true },
    ],
    periods: [
      {
        id: "imported",
        starts: "2026-11-25T00:00:00.000Z",
        ends: "2026-12-25T00:00:00.000Z",
        payment: "lemon_latest",
        created: "2026-11-26T00:00:00.000Z",
      },
    ],
  },
  {
    // An imported payment covers nothing when an earlier period exists.
    slug: "lemon_after",
    product: "monthly",
    created: "2026-11-01T00:00:00.000Z",
    paidUntil: "2026-12-25T00:00:00.000Z",
    payments: [
      { id: "after_old", kind: "renewal", paidAt: "2026-11-20T00:00:00.000Z", imported: true },
      { id: "after_latest", kind: "renewal", paidAt: "2026-11-25T00:00:00.000Z", imported: true },
    ],
    periods: [
      { starts: "2026-11-01T00:00:00.000Z", ends: "2026-11-05T00:00:00.000Z" },
      {
        id: "imported",
        starts: "2026-11-25T00:00:00.000Z",
        ends: "2026-12-25T00:00:00.000Z",
        payment: "after_latest",
      },
    ],
  },
  {
    // An imported payment on a plan without an interval covers until the imported period.
    slug: "lemon_lifetime",
    product: "lifetime",
    created: "2026-11-24T00:00:00.000Z",
    paidUntil: null,
    payments: [
      { id: "life_new", kind: "new", paidAt: "2026-11-24T00:00:00.000Z", imported: true },
      { id: "life_latest", kind: "renewal", paidAt: "2026-11-28T00:00:00.000Z", imported: true },
    ],
    periods: [
      { id: "imported", starts: "2026-11-28T00:00:00.000Z", ends: null, payment: "life_latest" },
    ],
  },
  {
    // Another brand counts for the seller, and not for a brand filter.
    slug: "other_brand",
    product: "other",
    created: "2026-10-01T00:00:00.000Z",
    paidUntil: "2026-12-25T00:00:00.000Z",
    periods: [{ starts: "2026-10-01T00:00:00.000Z", ends: "2026-12-25T00:00:00.000Z" }],
  },
  {
    // A license without periods is covered until its paid_until, as the summary counts it.
    slug: "no_period",
    product: "monthly",
    created: "2026-11-27T00:00:00.000Z",
    paidUntil: null,
    periods: [],
  },
  {
    // A prepaid renewal counts from its payment, so a void before its start leaves no gap.
    slug: "prepaid",
    product: "monthly",
    created: "2026-11-01T00:00:00.000Z",
    paidUntil: "2027-01-01T00:00:00.000Z",
    payments: [
      { id: "prepaid_first", kind: "new", paidAt: "2026-11-01T00:00:00.000Z" },
      { id: "prepaid_next", kind: "renewal", paidAt: "2026-11-20T00:00:00.000Z" },
    ],
    periods: [
      {
        starts: "2026-11-01T00:00:00.000Z",
        ends: "2026-12-01T00:00:00.000Z",
        payment: "prepaid_first",
        voided: "2026-11-21T00:00:00.000Z",
      },
      {
        starts: "2026-12-01T00:00:00.000Z",
        ends: "2027-01-01T00:00:00.000Z",
        payment: "prepaid_next",
      },
    ],
  },
];

async function insertEach<T>(rows: T[], insert: (row: T) => BatchItem<"sqlite">) {
  const [first, ...rest] = rows.map(insert);
  if (first) await db.batch([first, ...rest]);
}

beforeAll(async () => {
  seller = await seedSeller("History fixture");
  foreign = await seedSeller("History foreign fixture");
  const { sellerId } = seller;
  const owner = (slug: string) => (slug === "foreign" ? foreign.sellerId : sellerId);
  await db.batch([
    db.insert(users).values({ id: userId, email: "history-owner@example.test" }),
    db.insert(sellerUsers).values({ id: "sus_history_owner", sellerId, userId, role: "owner" }),
    db.insert(brands).values([
      { id: "brd_history_main", sellerId, slug: "history-main", name: "Main" },
      { id: "brd_history_other", sellerId, slug: "history-other", name: "Other" },
      {
        id: "brd_history_foreign",
        sellerId: foreign.sellerId,
        slug: "history-foreign",
        name: "Foreign",
      },
    ]),
    db.insert(connections).values([
      {
        id: "con_history",
        sellerId,
        brandId: "brd_history_main",
        provider: "lemonsqueezy",
        state: "active",
        mode: "live",
        credentials: "",
      },
      {
        id: "con_history_edd",
        sellerId,
        brandId: "brd_history_other",
        provider: "edd",
        state: "active",
        mode: "live",
        credentials: "",
      },
      {
        id: "con_history_foreign",
        sellerId: foreign.sellerId,
        brandId: "brd_history_foreign",
        provider: "polar",
        state: "active",
        mode: "live",
        credentials: "",
      },
    ]),
    db.insert(customers).values([
      { id: "cus_history", sellerId, email: "history@example.test" },
      {
        id: "cus_history_foreign",
        sellerId: foreign.sellerId,
        email: "history-foreign@example.test",
      },
    ]),
    db.insert(products).values([
      {
        id: "prd_history_monthly",
        sellerId,
        brandId: "brd_history_main",
        slug: "h-monthly",
        name: "Monthly",
      },
      {
        id: "prd_history_lifetime",
        sellerId,
        brandId: "brd_history_main",
        slug: "h-lifetime",
        name: "Lifetime",
      },
      {
        id: "prd_history_other",
        sellerId,
        brandId: "brd_history_other",
        slug: "h-other",
        name: "Other",
      },
      {
        id: "prd_history_foreign",
        sellerId: foreign.sellerId,
        brandId: "brd_history_foreign",
        slug: "h-foreign",
        name: "Foreign",
      },
    ]),
    db.insert(plans).values([
      {
        id: "pln_history_monthly",
        sellerId,
        productId: "prd_history_monthly",
        name: "Monthly",
        interval: "month",
      },
      { id: "pln_history_lifetime", sellerId, productId: "prd_history_lifetime", name: "Lifetime" },
      {
        id: "pln_history_other",
        sellerId,
        productId: "prd_history_other",
        name: "Other",
        interval: "month",
      },
      {
        id: "pln_history_foreign",
        sellerId: foreign.sellerId,
        productId: "prd_history_foreign",
        name: "Foreign",
        interval: "month",
      },
    ]),
  ]);

  const rows: Fixture[] = [
    ...fixtures,
    {
      // Another seller's license never counts.
      slug: "foreign",
      product: "foreign",
      created: "2026-10-01T00:00:00.000Z",
      paidUntil: null,
      periods: [{ starts: "2026-10-01T00:00:00.000Z", ends: null }],
    },
  ];
  await insertEach(rows, (fixture) =>
    db.insert(licenses).values({
      id: `lic_history_${fixture.slug}`,
      sellerId: owner(fixture.slug),
      key: `HISTORY-${fixture.slug}`,
      keyNormalized: `HISTORY-${fixture.slug.toUpperCase()}`,
      productId: `prd_history_${fixture.product}`,
      planId: `pln_history_${fixture.product}`,
      customerId: fixture.slug === "foreign" ? "cus_history_foreign" : "cus_history",
      source: "manual",
      paidUntil: fixture.paidUntil,
      disabledAt: fixture.disabled ?? null,
      createdAt: fixture.created,
    }),
  );
  await insertEach(
    rows.flatMap((fixture) => (fixture.payments ?? []).map((payment) => ({ fixture, payment }))),
    ({ fixture, payment }) =>
      db.insert(payments).values({
        id: `pay_history_${payment.id}`,
        sellerId,
        licenseId: `lic_history_${fixture.slug}`,
        customerId: "cus_history",
        connectionId: "con_history",
        externalPaymentId: `history_${payment.id}`,
        kind: payment.kind,
        amount: payment.amount ?? 1000,
        currency: "USD",
        paidAt: payment.paidAt,
        importedAt: payment.imported ? "2026-11-26T00:00:00.000Z" : null,
      }),
  );
  await insertEach(
    rows.flatMap((fixture) => fixture.periods.map((period, index) => ({ fixture, period, index }))),
    ({ fixture, period, index }) =>
      db.insert(licensePeriods).values({
        id:
          period.id === "imported"
            ? `per_history_${fixture.slug}`
            : `per_history_${fixture.slug}_${index}`,
        sellerId: owner(fixture.slug),
        licenseId: `lic_history_${fixture.slug}`,
        paymentId: period.payment ? `pay_history_${period.payment}` : null,
        startsAt: period.starts,
        endsAt: period.ends,
        voidedAt: period.voided ?? null,
        createdAt: period.created ?? period.starts,
      }),
  );
  await db.insert(refunds).values({
    id: "ref_history_lemon",
    sellerId,
    paymentId: "pay_history_lemon_refunded",
    connectionId: "con_history",
    externalRefundId: "history_lemon_refunded",
    kind: "refund",
    amount: 1000,
    currency: "USD",
    refundedAt: "2026-11-23T00:00:00.000Z",
  });

  // A license past due now is not expiring today, as the Licenses page counts it.
  await db.insert(subscriptions).values({
    id: "sub_history_renewed",
    sellerId,
    licenseId: "lic_history_renewed",
    connectionId: "con_history",
    externalSubscriptionId: "history_renewed",
    status: "past_due",
  });

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  cookie = await signIn({ sellerId, userId });
});

afterAll(() => vi.useRealTimers());

async function history(body: object) {
  const response = await dashboard("/app/ops/overview.validLicenseHistory", { cookie, body });
  expect(response.status).toBe(200);
  return ((await response.json()) as { daily: { date: string; count: number }[] }).daily;
}

describe("overview.validLicenseHistory", () => {
  it("counts each day's valid licenses from periods, disables and imported payments", async () => {
    expect(await history(window)).toEqual(
      [7, 7, 7, 8, 8, 10, 9, 9, 9, 9].map((count, index) => ({ date: days[index], count })),
    );
  });

  it("scopes the counts to a brand", async () => {
    expect(await history({ ...window, brand: "brd_history_main" })).toEqual(
      [5, 5, 5, 6, 6, 8, 7, 8, 8, 8].map((count, index) => ({ date: days[index], count })),
    );
  });

  it("counts nothing for another seller's brand", async () => {
    const daily = await history({ ...window, brand: "brd_history_foreign" });
    expect(daily.map(({ count }) => count)).toEqual(days.map(() => 0));
  });

  it("ends on the Valid licenses count of overview.summary", async () => {
    for (const [query, brand] of [
      ["", undefined],
      ["&brand=brd_history_main", "brd_history_main"],
    ] as const) {
      const summary = await api(seller.read, "GET", `/v1/overview?period=7d${query}`);
      expect(summary.status).toBe(200);
      const daily = await history({ ...window, ...(brand ? { brand } : {}) });
      expect(daily.at(-1)?.count).toBe(summary.body.valid_licenses.count);
    }
  });

  it("returns one row per day of a 365-day period", async () => {
    const daily = await history({ from: "2025-11-30", to: "2026-11-29" });
    expect(daily).toHaveLength(365);
    expect(daily[0]).toEqual({ date: "2025-11-30", count: 1 });
    expect(daily.at(-1)).toEqual({ date: "2026-11-29", count: 9 });
  });
});

type StatusDay = { date: string; valid: number; expiring: number; disabled: number };

async function statusHistory(body: object) {
  const response = await dashboard("/app/ops/licenses.statusHistory", { cookie, body });
  expect(response.status).toBe(200);
  return (await response.json()) as { from: string; to: string; daily: StatusDay[] };
}

async function listCounts(body: object) {
  const response = await dashboard("/app/ops/licenses.listForDashboard", { cookie, body });
  expect(response.status).toBe(200);
  return ((await response.json()) as { counts: Record<string, number> }).counts;
}

const lastTen = (daily: StatusDay[], series: "valid" | "expiring" | "disabled") =>
  daily.slice(-10).map((day) => day[series]);

describe("licenses.statusHistory", () => {
  it("counts each of the last 30 days' valid, expiring and disabled licenses", async () => {
    const { from, to, daily } = await statusHistory({});
    expect({ from, to, length: daily.length }).toEqual({
      from: "2026-10-31",
      to: "2026-11-29",
      length: 30,
    });
    expect(daily.slice(-10).map(({ date }) => date)).toEqual(days);
    expect(lastTen(daily, "valid")).toEqual([7, 7, 7, 8, 8, 10, 9, 9, 9, 9]);
    // Expiring reads the paid-until of each day, so a renewal paid later does not hide the days
    // before it, and the license past due now drops out today only.
    expect(lastTen(daily, "expiring")).toEqual([4, 4, 4, 4, 5, 8, 7, 6, 5, 4]);
    expect(lastTen(daily, "disabled")).toEqual([0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
  });

  it("scopes the counts to products and a brand", async () => {
    const { daily } = await statusHistory({ products: ["prd_history_monthly"] });
    expect(lastTen(daily, "expiring")).toEqual([3, 3, 3, 3, 3, 5, 4, 4, 4, 3]);
    const other = await statusHistory({ brand: "brd_history_other" });
    expect(lastTen(other.daily, "expiring")).toEqual([1, 1, 1, 1, 1, 2, 2, 1, 1, 1]);
    const foreign = await statusHistory({ brand: "brd_history_foreign" });
    expect(foreign.daily.every((day) => day.valid + day.expiring + day.disabled === 0)).toBe(true);
  });

  it("ends on the Licenses page counts", async () => {
    for (const [history, list] of [
      [{}, {}],
      [{ products: ["prd_history_monthly"] }, { product: "prd_history_monthly" }],
      [{ brand: "brd_history_main" }, { brand: "brd_history_main" }],
    ] as const) {
      const today = (await statusHistory(history)).daily.at(-1);
      const counts = await listCounts(list);
      expect(today).toMatchObject({
        valid: counts.valid,
        expiring: counts.expiring,
        disabled: counts.disabled,
      });
    }
  });

  it("includes licenses in grace today without extending previous days", async () => {
    const sub = "sub_history_grace";
    await db.insert(subscriptions).values({
      id: sub,
      sellerId: seller.sellerId,
      connectionId: "con_history",
      licenseId: "lic_history_edd",
      externalSubscriptionId: sub,
      status: "past_due",
    });
    onTestFinished(async () => {
      await db.delete(subscriptions).where(eq(subscriptions.id, sub));
    });
    const { daily } = await statusHistory({});
    expect(daily.at(-2)?.valid).toBe(9);
    expect(daily.at(-1)?.valid).toBe(10);
    expect((await listCounts({})).valid).toBe(10);
  });
});

describe("licenses.statusHistory import disables", () => {
  const createdAt = "2026-11-20T08:00:00.000Z";
  const importedAt = "2026-11-27T08:00:00.000Z";
  const periodEnd = "2026-11-22T08:00:00.000Z";
  const refundAt = "2026-11-24T08:00:00.000Z";
  const manualAt = "2026-11-28T08:00:00.000Z";
  const productId = "prd_history_other";

  it.each([
    { name: "latest refund", source: "lemonsqueezy", endsAt: periodEnd, refund: true, expected: 4 },
    {
      name: "latest refund on a shared EDD order",
      source: "edd",
      endsAt: periodEnd,
      refund: true,
      expected: 4,
    },
    { name: "last non-voided period", source: "edd", endsAt: periodEnd, expected: 2 },
    { name: "creation without a period end", source: "edd", endsAt: null, expected: 0 },
    {
      name: "refund of an EDD lifetime license",
      source: "edd",
      endsAt: null,
      refund: true,
      lifetime: true,
      expected: 4,
    },
    {
      name: "disable date when the period ends later",
      source: "edd",
      endsAt: manualAt,
      expected: 7,
    },
    {
      name: "manual disable of a Lemon import",
      source: "lemonsqueezy",
      endsAt: periodEnd,
      manual: true,
      expected: 8,
    },
  ])("dates a disable by $name", async ({ source, endsAt, refund, manual, lifetime, expected }) => {
    const { sellerId } = seller;
    const baseline = lifetime ? await statusHistory({ products: [productId] }) : undefined;
    const licenseId = "lic_history_import_disable";
    const paymentId = "pay_history_import_disable";
    onTestFinished(async () => {
      await db.batch([
        db.delete(refunds).where(eq(refunds.paymentId, paymentId)),
        db.delete(payments).where(eq(payments.id, paymentId)),
        db.delete(licensePeriods).where(eq(licensePeriods.licenseId, licenseId)),
        db.delete(externalRefs).where(eq(externalRefs.targetId, licenseId)),
        db.delete(licenses).where(eq(licenses.id, licenseId)),
      ]);
    });

    await db.batch([
      db.insert(licenses).values({
        id: licenseId,
        sellerId,
        key: "HISTORY-IMPORT-DISABLE",
        keyNormalized: "HISTORY-IMPORT-DISABLE",
        productId,
        planId: "pln_history_other",
        customerId: "cus_history",
        externalLicenseId: "42",
        source,
        createdAt,
        disabledReason: "manual",
        disabledAt: manual ? manualAt : importedAt,
        paidUntil: endsAt,
        updatedAt: manual ? manualAt : importedAt,
      }),
      db.insert(licensePeriods).values([
        {
          id: "per_history_import_disable",
          sellerId,
          licenseId,
          startsAt: createdAt,
          endsAt,
          createdAt: source === "lemonsqueezy" ? refundAt : importedAt,
          updatedAt: importedAt,
        },
        {
          id: "per_history_import_disable_voided",
          sellerId,
          licenseId,
          startsAt: periodEnd,
          endsAt: manualAt,
          voidedAt: refundAt,
        },
      ]),
    ]);
    if (source === "edd") {
      await db.insert(externalRefs).values({
        id: "xrf_history_import_disable",
        sellerId,
        connectionId: "con_history_edd",
        kind: "edd-license",
        externalId: "42",
        targetId: licenseId,
        createdAt: importedAt,
      });
    }
    if (refund) {
      const sharedOrder = source === "edd";
      if (sharedOrder) {
        await db.insert(externalRefs).values({
          id: "xrf_history_import_disable_order",
          sellerId,
          connectionId: "con_history_edd",
          kind: "edd-order-license",
          externalId: "123:42",
          targetId: licenseId,
        });
      }
      await db.batch([
        db.insert(payments).values({
          id: paymentId,
          sellerId,
          licenseId: sharedOrder ? null : licenseId,
          customerId: "cus_history",
          connectionId: sharedOrder ? "con_history_edd" : "con_history",
          externalPaymentId: sharedOrder ? "edd-order:123" : "history_import_disable",
          externalOrderId: sharedOrder ? "123" : null,
          kind: "new",
          amount: 1000,
          currency: "USD",
          paidAt: createdAt,
          importedAt,
        }),
        db.insert(refunds).values(
          [periodEnd, refundAt].map((refundedAt, index) => ({
            id: `ref_history_import_disable_${index}`,
            sellerId,
            paymentId,
            connectionId: "con_history",
            externalRefundId: `history_import_disable_${index}`,
            kind: "refund" as const,
            amount: 100,
            currency: "USD",
            refundedAt,
          })),
        ),
      ]);
    }

    const { daily } = await statusHistory({ products: [productId] });
    expect(lastTen(daily, "disabled")).toEqual(days.map((_, index) => Number(index >= expected)));
    expect(daily.at(-1)?.disabled).toBe(1);
    expect((await listCounts({ product: productId })).disabled).toBe(1);

    const overview = await history(window);
    await api(seller.admin, "POST", `/v1/licenses/${licenseId}/enable`);
    expect((await history(window)).slice(0, -1)).toEqual(overview.slice(0, -1));
    const enabled = (await statusHistory({ products: [productId] })).daily;
    expect(enabled.slice(0, -1)).toEqual(daily.slice(0, -1));
    expect(enabled.at(-1)?.disabled).toBe(0);
    if (baseline) {
      expect(daily).toEqual(
        baseline.daily.map((day) => ({
          ...day,
          valid: day.valid + Number(day.date >= "2026-11-20" && day.date < "2026-11-24"),
          disabled: day.disabled + Number(day.date >= "2026-11-24"),
        })),
      );
    }
  });
});

describe("overview.productionSiteHistory", () => {
  const importedAt = "2026-11-26T08:00:00.000Z";
  const eddLicense = "lic_history_sites_edd";
  // Each site names the days it counts on, 2026-11-20 to 2026-11-29.
  const sites = [
    // A native site counts from the day it was first seen.
    ["native", "lic_history_renewed", "monthly", "production", "2026-11-22T10:00:00.000Z", null],
    // An earlier span of the same site counts only on its own days.
    [
      "native_earlier",
      "lic_history_renewed",
      "monthly",
      "production",
      "2026-11-19T00:00:00.000Z",
      "2026-11-21T12:00:00.000Z",
    ],
    // A deactivated site stops counting on its deactivation day.
    [
      "native_gone",
      "lic_history_renewed",
      "monthly",
      "production",
      "2026-11-18T10:00:00.000Z",
      "2026-11-25T09:00:00.000Z",
    ],
    // A site gone before the window never counts.
    [
      "native_old",
      "lic_history_renewed",
      "monthly",
      "production",
      "2026-11-01T00:00:00.000Z",
      "2026-11-10T00:00:00.000Z",
    ],
    // A Lemon Squeezy import keeps its source date; this one is in the other brand.
    ["lemon", "lic_history_other_brand", "other", "production", "2026-11-19T00:00:00.000Z", null],
    // An old Lemon Squeezy import stored a second row for the same site, closed at the import;
    // one site counts once.
    [
      "lemon_duplicate",
      "lic_history_other_brand",
      "other",
      "production",
      "2026-11-21T00:00:00.000Z",
      "2026-11-24T00:00:00.000Z",
    ],
    ["staging", "lic_history_renewed", "monthly", "staging", "2026-11-19T00:00:00.000Z", null],
    // An EDD import has no source date, so it counts from its license's creation.
    ["edd", eddLicense, "monthly", "production", importedAt, null],
    // A site that was inactive in EDD at import never counts.
    ["edd_inactive", eddLicense, "monthly", "production", importedAt, importedAt],
    ["edd_later_off", eddLicense, "monthly", "production", importedAt, "2026-11-28T10:00:00.000Z"],
    // A site observed after the import keeps its observation date.
    ["edd_observed", eddLicense, "monthly", "production", "2026-11-27T10:00:00.000Z", null],
  ] as const;

  const site = (slug: string) => `${slug.replace(/_(duplicate|earlier)$/, "")}.example.test`;

  beforeAll(async () => {
    const { sellerId } = seller;
    await db.batch([
      db.insert(licenses).values({
        id: eddLicense,
        sellerId,
        key: "HISTORY-SITES-EDD",
        keyNormalized: "HISTORY-SITES-EDD",
        productId: "prd_history_monthly",
        planId: "pln_history_monthly",
        customerId: "cus_history",
        externalLicenseId: "77",
        source: "edd",
        createdAt: "2026-11-21T00:00:00.000Z",
        updatedAt: importedAt,
      }),
      db.insert(externalRefs).values({
        id: "xrf_history_sites_edd",
        sellerId,
        connectionId: "con_history_edd",
        kind: "edd-license",
        externalId: "77",
        targetId: eddLicense,
        createdAt: importedAt,
      }),
    ]);
    await insertEach(
      [
        ...sites,
        [
          "foreign",
          "lic_history_foreign",
          "foreign",
          "production",
          "2026-11-19T00:00:00.000Z",
          null,
        ],
      ] as const,
      ([slug, licenseId, product, kind, firstSeenAt, deactivatedAt]) =>
        db.insert(activations).values({
          id: `act_history_${slug}`,
          sellerId: slug === "foreign" ? foreign.sellerId : sellerId,
          licenseId,
          productId: `prd_history_${product}`,
          instanceId: slug,
          siteUrl: `https://${site(slug)}`,
          siteUrlNormalized: site(slug),
          kind,
          firstSeenAt,
          lastSeenAt: firstSeenAt,
          deactivatedAt,
        }),
    );
  });

  afterAll(async () => {
    await db.batch([
      db.delete(activations).where(like(activations.id, "act_history_%")),
      db.delete(externalRefs).where(eq(externalRefs.id, "xrf_history_sites_edd")),
      db.delete(licenses).where(eq(licenses.id, eddLicense)),
    ]);
  });

  async function siteHistory(body: object) {
    const response = await dashboard("/app/ops/overview.productionSiteHistory", { cookie, body });
    expect(response.status).toBe(200);
    return ((await response.json()) as { daily: { date: string; count: number }[] }).daily;
  }

  it("counts each day's active production sites, dating EDD imports by their license", async () => {
    expect(await siteHistory(window)).toEqual(
      [3, 4, 5, 5, 5, 4, 4, 5, 4, 4].map((count, index) => ({ date: days[index], count })),
    );
  });

  it("scopes the counts to a brand", async () => {
    const counts = async (brand: string) =>
      (await siteHistory({ ...window, brand })).map(({ count }) => count);
    expect(await counts("brd_history_main")).toEqual([2, 3, 4, 4, 4, 3, 3, 4, 3, 3]);
    expect(await counts("brd_history_foreign")).toEqual(days.map(() => 0));
  });

  it("ends on the Production sites count of overview.summary", async () => {
    for (const [query, brand] of [
      ["", undefined],
      ["&brand=brd_history_main", "brd_history_main"],
    ] as const) {
      const summary = await api(seller.read, "GET", `/v1/overview?period=7d${query}`);
      expect(summary.status).toBe(200);
      const daily = await siteHistory({ ...window, ...(brand ? { brand } : {}) });
      expect(daily.at(-1)?.count).toBe(summary.body.production_sites);
    }
  });
});
