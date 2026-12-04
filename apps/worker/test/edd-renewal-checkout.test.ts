import { createExecutionContext, env } from "cloudflare:test";
import {
  brands,
  checkouts,
  connections,
  customers,
  externalRefs,
  licensePeriods,
  licenses,
  payments,
} from "@ownkey/core/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, origin, seedCatalog, seedSeller, upload } from "./helpers";
import { fakeProviders, type PolarWorld, seedPolarWorld } from "./polar";

const db = drizzle(env.DB);
const key = "0123456789ABCDEF0123456789ABCDEF";
const paidUntil = "2099-01-01T00:00:00.000Z";
const assetName = "synthetic-build.zip";
const checkoutUrl = "https://sandbox.polar.sh/checkout/ready-sentinel";
const refId = "xrf_edd";
const period = {
  id: "per_edd",
  licenseId: "lic_edd",
  startsAt: "2026-01-01T00:00:00.000Z",
  endsAt: paidUntil,
};

let world: PolarWorld;
let token: string;
let otherSeller: Awaited<ReturnType<typeof seedSeller>>;
let otherProduct: string;
let otherCustomerToken: string;
let ref: typeof externalRefs.$inferInsert;

beforeAll(async () => {
  world = await seedPolarWorld();
  otherSeller = await seedSeller();
  const foreignCatalog = await seedCatalog(otherSeller, "-foreign");
  otherProduct = foreignCatalog.product.id;
  const otherBrand = await seedCatalog(world.seller, "-other");
  const sellerId = world.seller.sellerId;
  await db.batch([
    db.insert(customers).values([
      { id: "cus_edd", sellerId, email: "buyer@example.test" },
      { id: "cus_other", sellerId, email: "other@example.test" },
    ]),
    db.insert(licenses).values({
      id: period.licenseId,
      sellerId,
      key,
      keyNormalized: key,
      productId: world.product.id,
      planId: world.plan.id,
      customerId: "cus_edd",
      source: "edd",
      externalLicenseId: "10",
      paidUntil,
      activationLimit: 1,
    }),
    db.insert(licensePeriods).values({ ...period, sellerId }),
    db.insert(connections).values(
      [
        { id: "con_edd", sellerId, brandId: world.brand.id, externalStoreId: "original" },
        { id: "con_other_edd", sellerId, brandId: otherBrand.brand.id, externalStoreId: "other" },
        {
          id: "con_foreign_edd",
          sellerId: otherSeller.sellerId,
          brandId: foreignCatalog.brand.id,
          externalStoreId: "original",
        },
      ].map((source) => ({
        ...source,
        provider: "edd",
        mode: "live" as const,
        state: "legacy" as const,
        credentials: "",
      })),
    ),
  ]);
  ref = {
    id: refId,
    sellerId,
    connectionId: "con_edd",
    kind: "edd-license",
    externalId: "10",
    targetId: period.licenseId,
  };
  token = await customerToken("cus_edd");
  otherCustomerToken = await customerToken("cus_other");
});

async function customerToken(customerId: string) {
  const session = await api(world.seller.admin, "POST", `/v1/customers/${customerId}/sessions`);
  expect(session.status).toBe(200);
  return session.body.token as string;
}

const sellerPath = `/v1/licenses/${period.licenseId}/renewal-checkout`;
const customerPath = `/v1/account/licenses/${period.licenseId}/renew`;
const validatePath = (product: string) => `/v1/products/${product}/licenses/validate`;
const updatePath = (product: string) => `/v1/products/${product}/update`;

function readyCheckout() {
  return db.insert(checkouts).values({
    id: "chk_ready",
    sellerId: world.seller.sellerId,
    brandId: world.brand.id,
    connectionId: world.connection,
    customerId: "cus_edd",
    licenseId: period.licenseId,
    planId: world.plan.id,
    kind: "renewal",
    externalCheckoutId: "pchk_ready",
    status: "open",
    amount: 4900,
    currency: "USD",
    url: checkoutUrl,
    expiresAt: paidUntil,
  });
}

const checkoutRows = () =>
  db.select().from(checkouts).where(eq(checkouts.licenseId, period.licenseId));

async function expectHeldFromBothRoutes() {
  for (const [auth, path] of [
    [token, customerPath],
    [world.seller.admin, sellerPath],
  ] as const) {
    expect(await api(auth, "POST", path)).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "not_renewable",
          message: "Billing for this EDD license has not been verified",
        },
      },
    });
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  await db.batch([
    db.delete(externalRefs).where(eq(externalRefs.id, refId)),
    db.delete(checkouts).where(eq(checkouts.licenseId, period.licenseId)),
    db
      .update(connections)
      .set({ state: "legacy", closesAt: null, mode: "live", externalStoreId: "original" })
      .where(eq(connections.id, "con_edd")),
    db
      .update(brands)
      .set({ checkoutConnectionId: world.connection })
      .where(eq(brands.id, world.brand.id)),
    db
      .update(licenses)
      .set({
        source: "edd",
        lockedRenewalAmount: null,
        lockedRenewalCurrency: null,
      })
      .where(eq(licenses.id, period.licenseId)),
  ]);
});

describe("EDD renewal checkout hold", () => {
  it("reports a renewal as unavailable when a staging brand only offers a live checkout", async () => {
    await db.update(licenses).set({ source: "manual" }).where(eq(licenses.id, period.licenseId));
    await db.update(connections).set({ mode: "live" }).where(eq(connections.id, world.connection));
    try {
      const response = await worker.fetch(
        new Request(`${origin}/v1/licenses/${period.licenseId}`, {
          headers: { authorization: `Bearer ${world.seller.admin}` },
        }),
        { ...env, PROVIDER_CONNECTION_MODE: "sandbox" },
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        renewal: { renewable: false, reason: null },
      });
    } finally {
      await db
        .update(connections)
        .set({ mode: "sandbox" })
        .where(eq(connections.id, world.connection));
    }
  });

  it("does not fall back to a sandbox checkout for live EDD billing in staging", async () => {
    const payment = "pay_staging_isolation";
    await db.insert(externalRefs).values(ref);
    await db.insert(payments).values({
      id: payment,
      sellerId: world.seller.sellerId,
      licenseId: period.licenseId,
      connectionId: world.lsConnection,
      externalPaymentId: "billing-fixture",
      kind: "renewal",
      amount: 4900,
      currency: "USD",
      paidAt: period.startsAt,
    });
    try {
      await readyCheckout();
      expect((await api(world.seller.admin, "POST", sellerPath)).status).toBe(200);
      const response = await worker.fetch(
        new Request(`${origin}${sellerPath}`, {
          method: "POST",
          headers: { authorization: `Bearer ${world.seller.admin}` },
        }),
        { ...env, PROVIDER_CONNECTION_MODE: "sandbox" },
        createExecutionContext(),
      );
      expect(response.status).toBe(409);
    } finally {
      await db.delete(payments).where(eq(payments.id, payment));
    }
  });

  it("blocks both routes before checkout connection lookup even after a locked price edit", async () => {
    await db.insert(externalRefs).values(ref);
    const provider = fakeProviders();
    await expectHeldFromBothRoutes();
    await db
      .update(brands)
      .set({ checkoutConnectionId: null })
      .where(eq(brands.id, world.brand.id));
    expect(
      await api(world.seller.admin, "PUT", `/v1/licenses/${period.licenseId}/locked-price`, {
        amount: 3900,
        currency: "USD",
      }),
    ).toMatchObject({ status: 200, body: { locked_renewal_amount: 3900 } });
    expect(
      await db
        .select({ amount: licenses.lockedRenewalAmount, currency: licenses.lockedRenewalCurrency })
        .from(licenses)
        .where(eq(licenses.id, period.licenseId)),
    ).toEqual([{ amount: 3900, currency: "USD" }]);
    await expectHeldFromBothRoutes();
    expect(provider.calls).toEqual([]);
    expect(await checkoutRows()).toEqual([]);
  });

  it("withholds a ready checkout after source closure and preserves the paid window", async () => {
    await readyCheckout();
    await db.insert(externalRefs).values(ref);
    await db
      .update(connections)
      .set({ state: "closed", closesAt: period.startsAt })
      .where(eq(connections.id, "con_edd"));
    const existing = await checkoutRows();
    const provider = fakeProviders();
    await expectHeldFromBothRoutes();
    expect(provider.calls).toEqual([]);
    expect(await checkoutRows()).toEqual(existing);
    expect(await api(otherSeller.admin, "POST", sellerPath)).toMatchObject({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect(await api(otherCustomerToken, "POST", customerPath)).toMatchObject({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect((await api(world.seller.read, "POST", sellerPath)).status).toBe(403);
    expect(await api(null, "POST", validatePath(world.product.id), { key })).toMatchObject({
      status: 200,
      body: { valid: true, status: "valid", paid_until: paidUntil, activation_limit: 1 },
    });
    expect(await api(null, "POST", validatePath(otherProduct), { key })).toMatchObject({
      status: 200,
      body: { valid: false },
    });
    const details = await api(world.seller.admin, "GET", `/v1/licenses/${period.licenseId}`);
    expect(details).toMatchObject({
      status: 200,
      body: {
        paid_until: paidUntil,
        periods: [
          {
            payment_id: null,
            starts_at: period.startsAt,
            ends_at: paidUntil,
            voided_at: null,
          },
        ],
      },
    });
    const release = await api(world.seller.admin, "POST", "/v1/releases", {
      product: world.product.id,
      version: "1.0.0",
    });
    expect(release.status).toBe(200);
    expect(
      (
        await upload(
          world.seller.admin,
          release.body.id,
          assetName,
          new TextEncoder().encode("synthetic zip"),
        )
      ).status,
    ).toBe(200);
    expect(await api(null, "POST", updatePath(world.product.id), { key })).toMatchObject({
      status: 200,
      body: { version: "1.0.0", download_link: expect.stringContaining("/download/") },
    });
  });

  it.each([
    ["manual license with an EDD reference", "manual", () => ({})],
    ["EDD source marker alone", "edd", null],
    [
      "another seller's reference on the owned source",
      "edd",
      () => ({ sellerId: otherSeller.sellerId }),
    ],
    [
      "owned reference on another seller's EDD connection",
      "edd",
      () => ({ connectionId: "con_foreign_edd" }),
    ],
    [
      "owned reference on another brand's EDD connection",
      "edd",
      () => ({ connectionId: "con_other_edd" }),
    ],
    ["owned reference on a payment connection", "edd", () => ({ connectionId: world.connection })],
    ["a different kind in the same namespace", "edd", () => ({ kind: "edd-payment" })],
    ["a reference to a different target", "edd", () => ({ targetId: "pay_other" })],
    ["a malformed source license ID", "edd", () => ({ externalId: "10x" })],
    ["a source license ID with an embedded NUL", "edd", () => ({ externalId: "10\u0000x" })],
  ] as const)("reuses an existing checkout for %s", async (_case, source, binding) => {
    await db.update(licenses).set({ source }).where(eq(licenses.id, period.licenseId));
    if (binding) await db.insert(externalRefs).values({ ...ref, ...binding() });
    await readyCheckout();
    const provider = fakeProviders();
    expect(await api(token, "POST", customerPath)).toMatchObject({
      status: 200,
      body: { url: checkoutUrl },
    });
    expect(await api(world.seller.admin, "POST", sellerPath)).toMatchObject({
      status: 200,
      body: { id: "chk_ready", url: checkoutUrl, amount: 4900, currency: "USD" },
    });
    expect(provider.calls).toEqual([]);
  });

  it.each([
    ["sandbox source", { mode: "sandbox" as const }],
    ["connection without a store", { externalStoreId: null }],
  ])("allows the normal checkout path for a %s", async (_case, values) => {
    await db.update(connections).set(values).where(eq(connections.id, "con_edd"));
    await db.insert(externalRefs).values(ref);
    await readyCheckout();
    const provider = fakeProviders();
    expect(await api(token, "POST", customerPath)).toMatchObject({
      status: 200,
      body: { url: checkoutUrl },
    });
    expect(provider.calls).toEqual([]);
  });
});
