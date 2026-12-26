import { env } from "cloudflare:test";
import { registry, runOp } from "@ownkey/core";
import {
  activations,
  brands,
  checkouts,
  connections,
  customerAccounts,
  customers,
  externalRefs,
  importRuns,
  licensePeriods,
  licenses,
  payments,
  plans,
  products,
  providerEvents,
  providerPrices,
  sellers,
  subscriptions,
} from "@ownkey/core/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import { eddSource } from "../../../packages/core/src/providers/edd/connection";
import { planEddImportForSeller } from "../../../packages/core/src/providers/edd/preflight";
import fixture from "../../../packages/core/test/fixtures/edd/source-v1.json";
import { backgroundContext } from "../src/background";
import { api, createFixtureConnection, seedCatalog, seedSeller } from "./helpers";
import { drain, order, post, webhookBody } from "./lemonsqueezy";
import { postPolar } from "./polar";

const db = drizzle(env.DB);

function sourceOp(
  sellerId: string,
  name: "registerSource" | "listSources",
  input: unknown,
  scope: "admin" | "read" | "public" | "customer" = "admin",
) {
  const ctx = backgroundContext(env, sellerId, () => {});
  return runOp(registry, { ...ctx, auth: { ...ctx.auth, scope } }, `imports.edd.${name}`, input);
}

async function register(sellerId: string, brand: string, slug: string) {
  const result = await sourceOp(sellerId, "registerSource", { brand, slug });
  if (!result.ok) throw new Error(result.error.message);
  return eddSource.parse(result.data);
}

async function seed(suffix: string) {
  const sellerId = `sel_${suffix}`;
  const brandId = `brd_${suffix}`;
  const productId = `prd_${suffix}`;
  const planId = `pln_${suffix}`;
  const customerId = `cus_${suffix}`;
  await db.batch([
    db.insert(sellers).values({ id: sellerId, name: suffix }),
    db.insert(brands).values({ id: brandId, sellerId, slug: suffix, name: suffix }),
    db.insert(products).values({
      id: productId,
      sellerId,
      brandId,
      slug: suffix,
      name: suffix,
    }),
    db.insert(plans).values({ id: planId, sellerId, productId, name: suffix }),
    db.insert(customers).values({ id: customerId, sellerId, email: "buyer@example.test" }),
  ]);
  const { id: connectionId } = await register(sellerId, brandId, "store-fixture");
  const input = {
    connectionId,
    snapshot: JSON.stringify(fixture),
    customers: [{ sourceCustomerId: "9", customerId }],
    products: [{ downloadId: "41", priceId: "0", productId, planId }],
    licenseDates: { timeZone: "Europe/Berlin", expiration: "unix" },
  };
  return {
    sellerId,
    brandId,
    productId,
    planId,
    customerId,
    connectionId,
    input,
    plan: (request: unknown = input) =>
      planEddImportForSeller({ db, auth: { sellerId, scope: "admin" } }, request),
  };
}

async function seedLicense(seller: Awaited<ReturnType<typeof seed>>) {
  const id = `lic_${seller.sellerId}`;
  await db.batch([
    db.insert(licenses).values({
      id,
      sellerId: seller.sellerId,
      customerId: seller.customerId,
      productId: seller.productId,
      planId: seller.planId,
      source: "edd",
      key: "ABCDEF0123456789ABCDEF0123456789",
      keyNormalized: "ABCDEF0123456789ABCDEF0123456789",
    }),
    db.insert(externalRefs).values({
      id: `xrf_${seller.sellerId}`,
      sellerId: seller.sellerId,
      connectionId: seller.connectionId,
      kind: "edd-license",
      externalId: "10",
      targetId: id,
    }),
  ]);
  return id;
}

function storedRows() {
  return db.batch([
    db.select().from(connections),
    db.select().from(customers),
    db.select().from(customerAccounts),
    db.select().from(products),
    db.select().from(plans),
    db.select().from(licenses),
    db.select().from(licensePeriods),
    db.select().from(activations),
    db.select().from(payments),
    db.select().from(subscriptions),
    db.select().from(externalRefs),
    db.select().from(importRuns),
    db.select().from(checkouts),
  ]);
}

describe("EDD source registration", () => {
  it("converges on one connection across concurrent and sequential retries", async () => {
    const seller = await seed("registration");
    const slug = "s".repeat(64);
    const [source, ...retries] = await Promise.all(
      Array.from({ length: 8 }, () => register(seller.sellerId, seller.brandId, slug)),
    );
    expect(source).toEqual({ id: expect.stringMatching(/^con_/), brand_id: seller.brandId, slug });
    expect(retries).toEqual(Array(7).fill(source));
    const stored = () => db.select().from(connections).where(eq(connections.externalStoreId, slug));
    const before = await stored();
    expect(before).toEqual([
      expect.objectContaining({
        id: source?.id,
        provider: "edd",
        mode: "live",
        state: "legacy",
        credentials: "",
        webhookSecret: null,
        closesAt: null,
        taxBehavior: null,
      }),
    ]);
    expect(await register(seller.sellerId, "registration", slug)).toEqual(source);
    expect(await stored()).toEqual(before);
  });

  it("keeps a seller's slug bound to the first brand and isolates sellers", async () => {
    const seller = await seed("first_brand");
    const foreign = await seed("other_seller");
    const raceBrands = ["race-a", "race-b"];
    const rows = raceBrands.map((slug) => ({
      id: `brd_${slug}`,
      sellerId: seller.sellerId,
      slug,
      name: slug,
    }));
    await db.insert(brands).values(rows);
    const slug = "retail";
    const requests = raceBrands.map((brand) =>
      sourceOp(seller.sellerId, "registerSource", { brand, slug }),
    );
    const results = await Promise.all(requests);
    expect(results.filter(({ ok }) => !ok)).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({ code: "conflict", status: 409 }),
      }),
    ]);
    const successes = results.flatMap((result) =>
      result.ok ? [eddSource.parse(result.data)] : [],
    );
    expect(successes).toHaveLength(1);
    const source = eddSource.parse(successes[0]);
    expect(await register(seller.sellerId, source.brand_id, slug)).toEqual(source);
    const losingBrand = raceBrands.find((brand) => `brd_${brand}` !== source.brand_id);
    expect(
      await sourceOp(seller.sellerId, "registerSource", { brand: losingBrand, slug }),
    ).toMatchObject({ ok: false, error: { status: 409 } });
    const other = await register(foreign.sellerId, foreign.brandId, slug);
    expect(other).toEqual({ id: expect.any(String), brand_id: foreign.brandId, slug });
    expect(other.id).not.toBe(source.id);
    expect(
      await sourceOp(seller.sellerId, "listSources", { brand: source.brand_id }, "read"),
    ).toEqual({ ok: true, data: { sources: [source] } });
    for (const [op, input] of [
      ["registerSource", { brand: foreign.brandId, slug }],
      ["listSources", { brand: foreign.brandId }],
    ] as const) {
      expect(await sourceOp(seller.sellerId, op, input)).toMatchObject({
        ok: false,
        error: { status: 404 },
      });
    }
  });

  it("requires an admin to register and only exposes source metadata to seller keys", async () => {
    const seller = await seed("source_scope");
    const input = { brand: seller.brandId, slug: "private-store" };
    for (const scope of ["read", "public", "customer"] as const) {
      expect(await sourceOp(seller.sellerId, "registerSource", input, scope)).toMatchObject({
        ok: false,
        error: { status: 403 },
      });
    }
    for (const scope of ["public", "customer"] as const) {
      expect(await sourceOp(seller.sellerId, "listSources", {}, scope)).toMatchObject({
        ok: false,
        error: { status: 403 },
      });
    }
    for (const slug of [undefined, "", "a".repeat(65), "https://store.example.test", "Ü-store"]) {
      expect(await sourceOp(seller.sellerId, "registerSource", { ...input, slug })).toMatchObject({
        ok: false,
        error: { status: 400 },
      });
    }
    await db.insert(brands).values({
      id: "brd_empty",
      sellerId: seller.sellerId,
      slug: "empty-brand",
      name: "Empty brand",
    });
    expect(
      await sourceOp(seller.sellerId, "listSources", { brand: "empty-brand" }, "read"),
    ).toEqual({
      ok: true,
      data: { sources: [] },
    });
    expect(await sourceOp(seller.sellerId, "listSources", {}, "read")).toEqual({
      ok: true,
      data: {
        sources: [{ id: seller.connectionId, brand_id: seller.brandId, slug: "store-fixture" }],
      },
    });
  });

  it("keeps even an active EDD row out of payment operations", async () => {
    const seller = await seedSeller();
    const { brand, product, plan } = await seedCatalog(seller);
    const created = await createFixtureConnection(seller.admin, {
      brand: brand.id,
      provider: "lemonsqueezy",
      mode: "live",
      api_key: "synthetic-lemonsqueezy-token",
      store_id: "101",
    });
    expect(created.status).toBe(200);
    const list = () => api(seller.read, "GET", `/v1/connections?brand=${brand.id}`);
    expect((await list()).body).toEqual({ connections: [created.body] });
    const source = await register(seller.sellerId, brand.id, "import-source");
    const path = `/v1/connections/${source.id}`;
    expect(
      await api(seller.admin, "PUT", `${path}/credentials`, {
        api_key: "synthetic-replacement-token",
      }),
    ).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    expect(await register(seller.sellerId, brand.id, "import-source")).toEqual(source);
    await db.update(connections).set({ state: "active" }).where(eq(connections.id, source.id));

    expect((await list()).body).toEqual({ connections: [created.body] });
    expect((await api(seller.read, "GET", "/v1/connections")).body).toEqual({
      connections: [created.body],
    });
    for (const [method, route, body] of [
      ["POST", `${path}/test`],
      ["PUT", `${path}/state`, { state: "legacy" }],
      ["DELETE", path],
      ["PUT", `/v1/brands/${brand.id}/checkout-connection`, { connection_id: source.id }],
      [
        "POST",
        `/v1/plans/${plan.id}/provider-prices`,
        { connection_id: source.id, amount: 100, currency: "USD", kind: "new" },
      ],
      ["GET", `/v1/imports?connection=${source.id}`],
      ["POST", "/v1/imports/lemonsqueezy/plan", { connection: source.id }],
    ] as const) {
      const result = await api(seller.admin, method, route, body);
      expect(result.status, `${method} ${route}`).toBe(404);
      expect(result.body.error.code).toBe("not_found");
    }
    expect(
      await db.select().from(providerPrices).where(eq(providerPrices.connectionId, source.id)),
    ).toEqual([]);
    expect(await db.select().from(connections).where(eq(connections.id, source.id))).toEqual([
      expect.objectContaining({ state: "active", credentials: "", webhookSecret: null }),
    ]);
    await db.update(brands).set({ checkoutConnectionId: source.id }).where(eq(brands.id, brand.id));
    const checkout = await api(seller.admin, "POST", `/v1/plans/${plan.id}/checkouts`, {
      email: "buyer@example.test",
    });
    expect(checkout.status).toBe(409);
    expect(checkout.body.error.code).toBe("no_checkout_connection");
    const customerId = "cus_edd_checkout";
    const licenseId = "lic_edd_checkout";
    await db.batch([
      db
        .insert(customers)
        .values({ id: customerId, sellerId: seller.sellerId, email: "buyer@example.test" }),
      db.insert(licenses).values({
        id: licenseId,
        sellerId: seller.sellerId,
        customerId,
        productId: product.id,
        planId: plan.id,
        source: "edd",
        key: "ABCDEF0123456789ABCDEF0123456789",
        keyNormalized: "ABCDEF0123456789ABCDEF0123456789",
      }),
    ]);
    const renewal = await api(seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`);
    expect(renewal.status).toBe(409);
    expect(renewal.body.error.code).toBe("no_checkout_connection");
    expect(await db.select().from(checkouts).where(eq(checkouts.connectionId, source.id))).toEqual(
      [],
    );
    expect(await sourceOp(seller.sellerId, "listSources", {}, "read")).toEqual({
      ok: true,
      data: { sources: [] },
    });
  });

  it("refuses webhook intake and discards an already queued provider event for an EDD source", async () => {
    const seller = await seedSeller();
    const { brand } = await seedCatalog(seller);
    const source = await register(seller.sellerId, brand.id, "import-source");
    await db.update(connections).set({ state: "active" }).where(eq(connections.id, source.id));
    const raw = webhookBody("order_created", "orders", "100", order("100"));
    expect((await post(source.id, raw)).status).toBe(404);
    expect((await postPolar(source.id, { id: "evt_fixture", raw })).status).toBe(404);
    const events = () =>
      db.select().from(providerEvents).where(eq(providerEvents.connectionId, source.id));
    expect(await events()).toEqual([]);

    const event = "evt_corrupt_edd";
    await db.insert(providerEvents).values({
      id: event,
      sellerId: seller.sellerId,
      connectionId: source.id,
      externalEventId: "fixture-order",
      type: "order_created",
      receivedAt: "2025-04-05T07:59:59.000Z",
      body: raw,
    });
    expect((await api(seller.read, "GET", `/v1/provider-events/${event}`)).status).toBe(200);
    expect((await api(seller.admin, "POST", `/v1/provider-events/${event}/replay`)).status).toBe(
      404,
    );
    await drain(source.id);
    expect(await events()).toEqual([
      expect.objectContaining({
        status: "failed",
        attempts: 1,
        error: "the connection does not support provider webhooks",
      }),
    ]);
    expect(await db.select().from(payments).where(eq(payments.connectionId, source.id))).toEqual(
      [],
    );
    expect(
      await db.select().from(subscriptions).where(eq(subscriptions.connectionId, source.id)),
    ).toEqual([]);
  });

  it("registers through REST and lists only owned source handles with a read key", async () => {
    const seller = await seedSeller();
    const foreign = await seedSeller();
    const { brand } = await seedCatalog(seller);
    const path = "/v1/imports/edd/sources";
    const source = { brand: brand.id, slug: "edd-fixture" };
    expect(await api(seller.read, "POST", path, source)).toMatchObject({ status: 403 });
    const registered = await api(seller.admin, "POST", path, source);
    expect(registered).toMatchObject({
      status: 200,
      body: { id: expect.any(String), brand_id: brand.id, slug: source.slug },
    });
    expect((await api(seller.admin, "POST", path, source)).body).toEqual(registered.body);
    expect((await api(seller.read, "GET", path)).body).toEqual({ sources: [registered.body] });
    expect((await api(foreign.read, "GET", path)).body).toEqual({ sources: [] });
  });
});

describe("EDD seller planning", () => {
  it("requires explicit mappings even when a seller customer has the source email", async () => {
    const seller = await seed("mapping");
    const before = await storedRows();
    const result = await seller.plan();
    expect(result.licenses[0]).toMatchObject({
      key: "aBcDeF0123456789abcdef0123456789",
      customerId: seller.customerId,
      productId: seller.productId,
      planId: seller.planId,
      period: { endsAt: "2025-04-05T07:59:59.000Z", paymentId: null },
    });
    const unmapped = await seller.plan({ ...seller.input, customers: [], products: [] });
    expect(unmapped.licenses[0]).toMatchObject({ customerId: null, productId: null, planId: null });
    expect(unmapped.issues).toEqual(
      expect.arrayContaining([
        { entity: "license", id: "10", code: "missing_customer_mapping", relatedIds: ["9"] },
        { entity: "license", id: "10", code: "missing_product_mapping", relatedIds: ["41"] },
      ]),
    );
    expect(unmapped.billingIssues).toEqual(result.billingIssues);
    expect(result.billingIssues).toContainEqual({
      entity: "license",
      id: "10",
      code: "unverified_renewal_billing",
      relatedIds: [],
    });
    expect(await storedRows()).toEqual(before);
  });

  it("requires an admin and a registered source on its seller's brand", async () => {
    const seller = await seed("connection");
    const foreign = await seed("connection_foreign");
    await db.insert(connections).values([
      {
        id: "con_unbound",
        sellerId: seller.sellerId,
        brandId: seller.brandId,
        provider: "edd",
        mode: "live",
        state: "legacy",
        credentials: "",
      },
      {
        id: "con_foreign_brand",
        sellerId: seller.sellerId,
        brandId: foreign.brandId,
        provider: "edd",
        mode: "live",
        state: "legacy",
        externalStoreId: "foreign-brand",
        credentials: "",
      },
      {
        id: "con_url_identity",
        sellerId: seller.sellerId,
        brandId: seller.brandId,
        provider: "edd",
        mode: "live",
        state: "legacy",
        externalStoreId: "https://store.example.test",
        credentials: "",
      },
      {
        id: "con_wrong",
        sellerId: seller.sellerId,
        brandId: seller.brandId,
        provider: "polar",
        mode: "live",
        state: "legacy",
        externalStoreId: "store-fixture",
        credentials: "",
      },
    ]);
    await expect(seller.plan({ ...seller.input, connectionId: undefined })).rejects.toHaveProperty(
      "issues",
    );
    for (const connectionId of [
      foreign.connectionId,
      "con_unbound",
      "con_foreign_brand",
      "con_url_identity",
      "con_wrong",
    ]) {
      await expect(seller.plan({ ...seller.input, connectionId })).rejects.toMatchObject({
        code: "not_found",
        status: 404,
      });
    }
    await expect(
      planEddImportForSeller(
        { db, auth: { sellerId: seller.sellerId, scope: "read" } },
        seller.input,
      ),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });
    expect(await sourceOp(seller.sellerId, "listSources", {}, "read")).toEqual({
      ok: true,
      data: {
        sources: [{ id: seller.connectionId, brand_id: seller.brandId, slug: "store-fixture" }],
      },
    });
    await expect(seller.plan({ ...seller.input, snapshot: "invalid export" })).rejects.toThrow(
      "Invalid EDD export JSON",
    );
  });

  it("refuses foreign targets and plans that do not belong to the mapped product", async () => {
    const seller = await seed("catalog");
    const foreign = await seed("catalog_foreign");
    await db.insert(products).values({
      id: "prd_other",
      sellerId: seller.sellerId,
      brandId: seller.brandId,
      slug: "other",
      name: "Other",
    });
    const before = await storedRows();
    await expect(
      seller.plan({ ...seller.input, customers: foreign.input.customers }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: "EDD customer mapping must target a seller-owned customer",
    });
    for (const products of [
      foreign.input.products,
      [{ ...seller.input.products[0], productId: "prd_other" }],
    ]) {
      await expect(seller.plan({ ...seller.input, products })).rejects.toMatchObject({
        code: "invalid_input",
        message:
          "EDD product mapping must target a seller-owned plan of the mapped product on the connection's brand",
      });
    }
    expect(await storedRows()).toEqual(before);
  });

  it("refuses a plan of a sales-only product", async () => {
    const seller = await seed("catalog_sales");
    await db.update(products).set({ salesOnly: true }).where(eq(products.id, seller.productId));
    await expect(seller.plan()).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("sales-only"),
    });
  });

  it("preserves connection scope after a URL change and reports a case-insensitive key collision on a second store", async () => {
    const seller = await seed("original");
    const foreign = await seed("clone_foreign");
    const cloneSource = await register(seller.sellerId, seller.brandId, "clone-fixture");
    const existingLicense = await seedLicense(seller);
    const before = await storedRows();
    const original = await seller.plan();
    const retried = await register(seller.sellerId, seller.brandId, "store-fixture");
    const moved = await seller.plan({
      ...seller.input,
      connectionId: retried.id,
      snapshot: JSON.stringify({
        ...fixture,
        source: { ...fixture.source, home: "https://moved.example.test" },
      }),
    });
    expect(moved).toEqual({
      ...original,
      connectionId: seller.connectionId,
      sourceLabel: "https://moved.example.test",
    });

    const collision = {
      entity: "license",
      id: "10",
      code: "existing_normalized_key",
      relatedIds: [existingLicense],
    };
    const clone = await seller.plan({ ...seller.input, connectionId: cloneSource.id });
    expect(clone.connectionId).toBe(cloneSource.id);
    expect(clone.issues).toEqual([...original.issues, collision]);
    const distinct = await seller.plan({
      ...seller.input,
      connectionId: cloneSource.id,
      snapshot: JSON.stringify({
        ...fixture,
        licenses: fixture.licenses.map((row) =>
          row.id === "10" ? { ...row, license_key: "00000000000000000000000000000020" } : row,
        ),
      }),
    });
    expect(distinct.issues).toEqual(original.issues);
    expect((await foreign.plan()).issues).toEqual(original.issues);
    expect(await storedRows()).toEqual(before);
  });

  it("checks a source binding beyond the first D1 bind batch", async () => {
    const seller = await seed("batch");
    const existingLicense = await seedLicense(seller);
    const source = fixture.licenses.find(({ id }) => id === "10");
    if (!source) throw new Error("Missing fixture license");
    const snapshot = {
      ...fixture,
      licenses: [
        ...Array.from({ length: 101 }, (_, index) => ({
          ...source,
          id: String(index + 100),
          license_key: (index + 100).toString(16).padStart(32, "0"),
        })),
        { ...source, id: "201" },
      ],
      license_meta: [],
      activations: [],
    };
    await db.insert(externalRefs).values({
      id: "xrf_dangling",
      sellerId: seller.sellerId,
      connectionId: seller.connectionId,
      kind: "edd-license",
      externalId: "201",
      targetId: "lic_missing",
    });
    const result = await seller.plan({ ...seller.input, snapshot: JSON.stringify(snapshot) });
    expect(result.issues.slice(-2)).toEqual([
      { entity: "license", id: "201", code: "source_license_binding_conflict", relatedIds: [] },
      {
        entity: "license",
        id: "201",
        code: "existing_normalized_key",
        relatedIds: [existingLicense],
      },
    ]);
  });

  it("ignores a foreign seller's reference attached to the source", async () => {
    const seller = await seed("binding_owner");
    const foreign = await seed("binding_foreign");
    const before = await seller.plan();
    await db.insert(externalRefs).values({
      id: "xrf_wrong_owner",
      sellerId: foreign.sellerId,
      connectionId: seller.connectionId,
      kind: "edd-license",
      externalId: "10",
      targetId: "lic_unrelated",
    });
    expect((await seller.plan()).issues).toEqual(before.issues);
  });
});
