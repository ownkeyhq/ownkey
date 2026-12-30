import { env, SELF } from "cloudflare:test";
import {
  activations,
  checkouts,
  connections,
  customerAccounts,
  customers,
  emails,
  externalRefs,
  importRuns,
  licensePeriods,
  licenses,
  payments,
  planGrants,
  subscriptions,
} from "@ownkey/core/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../../packages/core/src/encoding";
import { settle } from "../../../packages/core/src/licenses/ledger";
import {
  eddCustomerRef,
  eddSourceFields,
} from "../../../packages/core/src/providers/edd/connection";
import {
  advanceEddJob,
  planEddJob,
  reserveEddJob,
  statusOfEddJob,
  sweepEddSnapshots,
  uploadEddJob,
} from "../../../packages/core/src/providers/edd/jobs";
import { readEddSnapshot } from "../../../packages/core/src/providers/edd/snapshot";
import { parseEddExport } from "../../../packages/core/src/providers/edd/source";
import {
  type EddWriteCheckpoint,
  writeEddImportForSeller,
  writeEddImportSliceForSeller,
} from "../../../packages/core/src/providers/edd/write";
import fixture from "../../../packages/core/test/fixtures/edd/source-v1.json";
import { createClient } from "../../../packages/sdk/src/index.ts";
import worker from "../src/index";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import { explore } from "./explore";
import {
  api,
  callTool,
  mcp,
  origin,
  type Seller,
  seedCatalog,
  seedSeller,
  upload,
} from "./helpers";
import { fakeProviders, seedPolarWorld } from "./polar";

const db = drizzle(env.DB);
const at = "2026-04-01T00:00:00.000Z";
const endsAt = "2099-04-05T07:59:59.000Z";
const key = "aBcDeF0123456789abcdef0123456789";
const anotherKey = "1334567890abcdef1234567890abcdef";

function snapshot() {
  const input = parseEddExport(JSON.stringify(fixture));
  input.licenses = input.licenses.filter(({ id }) => id === "10");
  input.license_meta = input.license_meta.filter(({ license_id }) => license_id === "10");
  for (const order of input.orders) order.mode = "test";
  const [license] = input.licenses;
  if (!license) throw new Error("Missing fixture license");
  license.expiration = String(Date.parse(endsAt) / 1000);
  return { input, license };
}

const testOrders = [1, 2, 3].map((orderIndex) => ({
  orderIndex,
  outcome: "skipped",
  code: "test_order",
}));

function saleSnapshot(shared = false) {
  const { input, license } = snapshot();
  const [order] = input.orders;
  const [item] = input.order_items;
  if (!order || !item) throw new Error("Missing fixture order or item");
  Object.assign(order, { mode: "live", subtotal: "22", discount: "2", tax: "1" });
  Object.assign(item, { subtotal: "22", discount: "2", tax: "1", total: "21" });
  if (shared) {
    input.licenses.push({
      ...license,
      id: "15",
      download_id: "42",
      license_key: anotherKey,
      cart_index: "1",
    });
    Object.assign(item, { subtotal: "11", discount: "1", tax: "0.5", total: "10.5" });
    input.order_items.push({ ...item, id: "405", product_id: "42", cart_index: "1" });
  }
  return { input, order, item };
}

async function register(sellerId: string, brandId: string, slug: string) {
  const [source] = await db
    .insert(connections)
    .values({ sellerId, brandId, externalStoreId: slug, ...eddSourceFields })
    .returning({ id: connections.id });
  if (!source) throw new Error("Missing fixture source");
  return source.id;
}

async function seed(world?: { seller: Seller } & Awaited<ReturnType<typeof seedCatalog>>) {
  const seller = world?.seller ?? (await seedSeller());
  const { brand, product, plan } = world ?? (await seedCatalog(seller));
  const sellerId = seller.sellerId;
  const brandId = String(brand.id);
  const productId = String(product.id);
  const planId = String(plan.id);
  const [customer] = await db
    .insert(customers)
    .values({ sellerId, email: "mapped@example.test" })
    .returning({ id: customers.id });
  if (!customer) throw new Error("Missing fixture customer");
  const connectionId = await register(sellerId, brandId, "edd-fixture");
  const request = {
    connectionId,
    snapshot: JSON.stringify(snapshot().input),
    customers: [{ sourceCustomerId: "9", customerId: customer.id }],
    products: [{ downloadId: "41", priceId: "0", productId, planId }],
    licenseDates: { timeZone: "Europe/Berlin", expiration: "unix" },
  };
  const ctx = {
    db,
    d1: env.DB,
    auth: { sellerId, scope: "admin" as const, apiKeyId: "fixture" },
    now: () => new Date(at),
  };
  return {
    seller,
    sellerId,
    brandId,
    productId,
    planId,
    customerId: customer.id,
    connectionId,
    request,
    ctx,
    write: (input: unknown = request) => writeEddImportForSeller(ctx, input),
    otherStore: () => register(sellerId, brandId, "other-edd-fixture"),
  };
}

function stored(sellerId: string) {
  return db.batch([
    db.select().from(licenses).where(eq(licenses.sellerId, sellerId)),
    db.select().from(licensePeriods).where(eq(licensePeriods.sellerId, sellerId)),
    db.select().from(externalRefs).where(eq(externalRefs.sellerId, sellerId)),
    db
      .select()
      .from(activations)
      .where(eq(activations.sellerId, sellerId))
      .orderBy(activations.instanceId),
    db.select().from(payments).where(eq(payments.sellerId, sellerId)),
    db.select().from(subscriptions).where(eq(subscriptions.sellerId, sellerId)),
  ]);
}

type World = Awaited<ReturnType<typeof seed>>;

function beforeBatch(world: World, mutate: () => Promise<unknown>) {
  const d1 = new Proxy(env.DB, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          await mutate();
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return (request: unknown = world.request) =>
    writeEddImportForSeller({ ...world.ctx, d1 }, request);
}

function skipped(connectionId: string, code: string) {
  return {
    ok: true,
    connectionId,
    licenses: [{ sourceId: "10", outcome: "skipped", code }],
    activationIssues: [],
    historicalPayments: testOrders,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("EDD entitlement writer", () => {
  it("atomically publishes a usable entitlement and holds both renewals before reuse or provider calls", async () => {
    const polar = await seedPolarWorld();
    const world = await seed(polar);
    const provider = fakeProviders();
    const productPath = `/v1/products/${world.productId}`;
    const publicPath = `${productPath}/licenses`;
    const site_url = "http://customer.example.test/multisite/Subsite";
    const nativeLicense = "lic_native_fixture";
    const nativeKey = "SYNTHETIC-NATIVE-KEY";
    const fingerprint = "synthetic-device";
    await db.insert(licenses).values({
      id: nativeLicense,
      sellerId: world.sellerId,
      productId: world.productId,
      planId: world.planId,
      customerId: world.customerId,
      source: "manual",
      key: nativeKey,
      keyNormalized: nativeKey,
      paidUntil: endsAt,
      activationLimit: 2,
    });
    const device = await api(null, "POST", `${publicPath}/machines/activate`, {
      key: nativeKey,
      fingerprint,
    });
    expect(device).toMatchObject({ status: 200, body: { kind: "machine", created: true } });
    expect(
      await api(null, "POST", `${publicPath}/activate`, { key: nativeKey, site_url }),
    ).toMatchObject({ status: 200, body: { created: true } });
    const nativeActivations = () =>
      db.select().from(activations).where(eq(activations.licenseId, nativeLicense));
    const nativeBefore = await nativeActivations();
    expect(nativeBefore).toHaveLength(2);
    expect(nativeBefore).toContainEqual(
      expect.objectContaining({
        instanceId: device.body.instance_id,
        fingerprintHash: expect.any(String),
      }),
    );
    const result = await beforeBatch(world, async () => {
      expect(await api(null, "POST", `${publicPath}/validate`, { key, site_url })).toMatchObject({
        status: 200,
        body: { valid: false, status: "not_found" },
      });
    })();
    const [storedLicenses, periods, refs, sites, ...billing] = await stored(world.sellerId);
    const license = storedLicenses.find((row) => row.source === "edd");
    if (!license) throw new Error("Missing imported license");
    const { id } = license;
    expect(result).toEqual({
      ok: true,
      connectionId: world.connectionId,
      licenses: [{ sourceId: "10", outcome: "imported", licenseId: id, activationCount: 2 }],
      activationIssues: [],
      historicalPayments: testOrders,
    });
    expect(license).toMatchObject({
      id,
      key,
      keyNormalized: key.toUpperCase(),
      source: "edd",
      externalLicenseId: "10",
      externalOrderId: null,
      customerId: world.customerId,
      productId: world.productId,
      planId: world.planId,
      paidUntil: endsAt,
      createdAt: "2022-04-04T16:00:00.000Z",
      updatedAt: at,
      activationLimit: 7,
      lockedRenewalAmount: null,
      lockedRenewalCurrency: null,
    });
    expect(periods).toMatchObject([
      {
        id: `per_${id.slice(4)}`,
        licenseId: id,
        paymentId: null,
        startsAt: "2022-04-04T16:00:00.000Z",
        endsAt,
        createdAt: at,
      },
    ]);
    expect(refs).toMatchObject([
      { connectionId: world.connectionId, kind: "edd-license", externalId: "10", targetId: id },
    ]);
    expect(sites.filter(({ licenseId }) => licenseId === id)).toMatchObject([
      { licenseId: id, instanceId: "edd-1", deactivatedAt: null, firstSeenAt: at, lastSeenAt: at },
      { licenseId: id, instanceId: "edd-2", deactivatedAt: at, firstSeenAt: at, lastSeenAt: at },
    ]);
    expect(billing).toEqual([[], []]);

    expect(
      await api(null, "POST", `${publicPath}/activate`, { key: key.toLowerCase(), site_url }),
    ).toMatchObject({ status: 200, body: { instance_id: "edd-1", created: false } });
    expect(await api(null, "POST", `${publicPath}/validate`, { key, site_url })).toMatchObject({
      status: 200,
      body: { valid: true, status: "valid", paid_until: endsAt, activation_limit: 7 },
    });

    const session = await api(
      world.seller.admin,
      "POST",
      `/v1/customers/${world.customerId}/sessions`,
    );
    expect(session.status).toBe(200);
    expect(
      await api(String(session.body.token), "GET", `/v1/account?brand=${world.brandId}`),
    ).toMatchObject({
      status: 200,
      body: {
        licenses: [
          { id, status: "valid", paid_until: endsAt, renewable: false, renew_blocked_by: null },
          { id: nativeLicense, status: "valid", renewable: true, renew_blocked_by: null },
        ],
      },
    });
    const checkoutRows = () => db.select().from(checkouts).where(eq(checkouts.licenseId, id));
    for (const cached of [false, true]) {
      if (cached) {
        await db.insert(checkouts).values({
          sellerId: world.sellerId,
          brandId: world.brandId,
          connectionId: polar.connection,
          customerId: world.customerId,
          licenseId: id,
          planId: world.planId,
          kind: "renewal",
          externalCheckoutId: "pchk_edd_ready_fixture",
          status: "open",
          amount: 4900,
          currency: "USD",
          url: "https://sandbox.polar.sh/checkout/ready-edd-fixture",
          expiresAt: endsAt,
        });
      }
      const before = await checkoutRows();
      expect(before).toHaveLength(cached ? 1 : 0);
      for (const [token, path] of [
        [world.seller.admin, `/v1/licenses/${id}/renewal-checkout`],
        [String(session.body.token), `/v1/account/licenses/${id}/renew`],
      ] as const) {
        expect(await api(token, "POST", path)).toMatchObject({
          status: 409,
          body: {
            error: {
              code: "not_renewable",
              message: "Billing for this EDD license has not been verified",
            },
          },
        });
      }
      expect(await checkoutRows()).toEqual(before);
    }
    expect(provider.calls).toEqual([]);

    const release = await api(world.seller.admin, "POST", "/v1/releases", {
      product: world.productId,
      version: "1.0.0",
    });
    expect(release.status).toBe(200);
    const contents = "synthetic EDD fixture archive";
    expect(
      (
        await upload(
          world.seller.admin,
          release.body.id,
          "fixture.zip",
          new TextEncoder().encode(contents),
        )
      ).status,
    ).toBe(200);
    const update = await api(null, "POST", `${productPath}/update`, { key });
    expect(update).toMatchObject({
      status: 200,
      body: { version: "1.0.0", download_link: expect.stringContaining("/download/") },
    });
    const download = await SELF.fetch(update.body.download_link);
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(
      new TextEncoder().encode(contents),
    );

    expect(await api(null, "POST", `${publicPath}/deactivate`, { key, site_url })).toMatchObject({
      status: 200,
      body: { deactivated: true },
    });
    const after = await stored(world.sellerId);
    const changed = snapshot();
    changed.license.license_key = key.toUpperCase();
    changed.license.activation_limit = "1";
    changed.license.expiration = "0";
    expect(
      await world.write({ ...world.request, snapshot: JSON.stringify(changed.input) }),
    ).toEqual({
      ...result,
      licenses: [{ sourceId: "10", outcome: "replayed", licenseId: id }],
    });
    expect(await stored(world.sellerId)).toEqual(after);
    expect(await nativeActivations()).toEqual(nativeBefore);
  });

  it.each([
    ["expired", "1743839999", "expired", "2025-04-05T07:59:59.000Z"],
    ["inactive", "0", "valid", null],
    ["disabled", "0", "disabled", null],
  ])(
    "preserves %s source access through public validation",
    async (source, epoch, status, paidUntil) => {
      const world = await seed();
      const payload = snapshot();
      payload.license.expiration = epoch;
      payload.license.status = source;
      payload.input.activations = [];
      expect(
        await world.write({ ...world.request, snapshot: JSON.stringify(payload.input) }),
      ).toMatchObject({ licenses: [{ outcome: "imported" }] });
      const [licenses, periods] = await stored(world.sellerId);
      expect(licenses).toMatchObject([
        { paidUntil, disabledAt: source === "disabled" ? at : null },
      ]);
      expect(periods).toMatchObject([{ endsAt: paidUntil, paymentId: null }]);
      expect(
        await api(null, "POST", `/v1/products/${world.productId}/licenses/validate`, { key }),
      ).toMatchObject({
        status: 200,
        body: { valid: status === "valid", status, paid_until: paidUntil },
      });
    },
  );

  it("labels the imported period edd_import and a period added later by hand manual", async () => {
    const world = await seed();
    expect(await world.write()).toMatchObject({ ok: true });
    const [[license]] = await stored(world.sellerId);
    if (!license) throw new Error("Missing imported license");
    const path = `/v1/licenses/${license.id}`;
    expect(
      await api(world.seller.admin, "POST", `${path}/periods`, { interval: "month" }),
    ).toMatchObject({ status: 200 });
    const got = await api(world.seller.admin, "GET", path);
    expect(got.body.periods.map((p: { id: string; origin: string }) => [p.id, p.origin])).toEqual([
      [`per_${license.id.slice(4)}`, "edd_import"],
      [expect.not.stringMatching(`^per_${license.id.slice(4)}$`), "manual"],
    ]);
  });

  it("skips malformed or ambiguous entitlement evidence without exposing snapshot data", async () => {
    const world = await seed();
    const foreign = await seed();
    for (const request of [
      { ...world.request, snapshot: "{private-source" },
      { ...world.request, connectionId: undefined },
      { ...world.request, customers: foreign.request.customers },
      { ...world.request, products: foreign.request.products },
    ]) {
      expect(await world.write(request)).toEqual({ ok: false, code: "invalid_input" });
    }
    expect(await world.write({ ...world.request, connectionId: foreign.connectionId })).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(
      await writeEddImportForSeller(
        { ...world.ctx, auth: { ...world.ctx.auth, scope: "read" } },
        world.request,
      ),
    ).toEqual({ ok: false, code: "forbidden" });

    for (const [field, value, diagnostic] of [
      ["expiration", null, "unresolved_expiration"],
      ["date_created", "2022-04-31 18:00:00", "unresolved_creation_date"],
      ["status", "expired", "inconsistent_entitlement"],
      ["activation_limit", "-1", "unresolved_activation_limit"],
    ] as const) {
      const payload = snapshot();
      Object.assign(payload.license, { [field]: value });
      expect(
        await world.write({ ...world.request, snapshot: JSON.stringify(payload.input) }),
      ).toEqual(skipped(world.connectionId, diagnostic));
    }

    const payload = snapshot();
    payload.input.licenses.push({ ...payload.license, id: "11", license_key: key.toUpperCase() });
    expect(
      await world.write({ ...world.request, snapshot: JSON.stringify(payload.input) }),
    ).toMatchObject({
      licenses: ["10", "11"].map((sourceId) => ({
        sourceId,
        outcome: "skipped",
        code: "duplicate_key",
      })),
    });
    expect(await stored(world.sellerId)).toEqual([[], [], [], [], [], []]);
    expect(await stored(foreign.sellerId)).toEqual([[], [], [], [], [], []]);
  });

  it("keeps only safe site rows and derives no payments from a refunded order or subscription", async () => {
    const world = await seed();
    const payload = snapshot();
    const [active, inactive] = payload.input.activations;
    if (!active || !inactive) throw new Error("Missing fixture activation");
    const order = payload.input.orders.find(({ id }) => id === "301");
    if (!order) throw new Error("Missing fixture order");
    order.status = "refunded";
    payload.input.activations.push(
      { ...active, id: "3" },
      { ...active, id: "4", site_name: "https://login:secret@private.example.test/" },
      { ...active, id: "5", site_name: "https://private.example.test/?token=synthetic" },
    );
    expect(
      await world.write({ ...world.request, snapshot: JSON.stringify(payload.input) }),
    ).toEqual({
      ok: true,
      connectionId: world.connectionId,
      licenses: [
        { sourceId: "10", outcome: "imported", licenseId: expect.any(String), activationCount: 1 },
      ],
      activationIssues: [
        { sourceId: "1", code: "duplicate_active_site" },
        { sourceId: "3", code: "duplicate_active_site" },
        { sourceId: "4", code: "invalid_site_url" },
        { sourceId: "5", code: "unsafe_site_url" },
      ],
      historicalPayments: [
        { orderIndex: 1, outcome: "skipped", code: "unresolved_order_adjustment" },
        ...testOrders.slice(1),
      ],
    });
    const [licenses, periods, , sites, ...billing] = await stored(world.sellerId);
    expect(licenses).toMatchObject([{ paidUntil: endsAt, lockedRenewalAmount: null }]);
    expect(periods).toMatchObject([{ endsAt, paymentId: null }]);
    expect(sites).toMatchObject([{ instanceId: "edd-2", deactivatedAt: at }]);
    expect(billing).toEqual([[], []]);
  });

  it("converges on one set of rows across concurrent retries and scopes source IDs to seller and store", async () => {
    const world = await seed();
    const other = await seed();
    const store = await world.otherStore();
    let count = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const concurrent = beforeBatch(world, async () => {
      if (++count === 4) release();
      await gate;
    });
    const results = await Promise.all(Array.from({ length: 4 }, () => concurrent()));
    const first = await stored(world.sellerId);
    const id = first[0][0]?.id;
    expect(first.map((rows) => rows.length)).toEqual([1, 1, 1, 2, 0, 0]);
    const outcomes = results.flatMap((result) => (result.ok ? result.licenses : []));
    expect(outcomes.filter(({ outcome }) => outcome === "imported")).toEqual([
      { sourceId: "10", outcome: "imported", licenseId: id, activationCount: 2 },
    ]);
    expect(outcomes.filter(({ outcome }) => outcome === "replayed")).toEqual(
      Array(3).fill({ sourceId: "10", outcome: "replayed", licenseId: id }),
    );
    expect(await world.write()).toMatchObject({
      licenses: [{ outcome: "replayed", licenseId: id }],
    });

    const payload = snapshot();
    payload.license.license_key = anotherKey;
    expect(
      await world.write({ ...world.request, snapshot: JSON.stringify(payload.input) }),
    ).toEqual(skipped(world.connectionId, "source_license_binding_conflict"));
    expect(await world.write({ ...world.request, connectionId: store })).toEqual(
      skipped(store, "existing_normalized_key"),
    );
    const changedMapping = await db
      .insert(customers)
      .values({ sellerId: world.sellerId, email: "other@example.test" })
      .returning({ id: customers.id });
    expect(
      await world.write({
        ...world.request,
        customers: [{ sourceCustomerId: "9", customerId: changedMapping[0]?.id }],
      }),
    ).toEqual(skipped(world.connectionId, "source_license_binding_conflict"));
    expect(await stored(world.sellerId)).toEqual(first);

    expect(
      await world.write({
        ...world.request,
        connectionId: store,
        snapshot: JSON.stringify(payload.input),
      }),
    ).toMatchObject({ licenses: [{ sourceId: "10", outcome: "imported" }] });
    expect(await other.write()).toMatchObject({
      licenses: [{ sourceId: "10", outcome: "imported" }],
    });
    expect((await stored(world.sellerId))[2]).toMatchObject(
      expect.arrayContaining([
        { ...first[2][0] },
        expect.objectContaining({ connectionId: store, externalId: "10" }),
      ]),
    );
    expect((await stored(other.sellerId))[2]).toMatchObject([
      { connectionId: other.connectionId, externalId: "10" },
    ]);
  });

  it.each(["store", "grant", "customer"] as const)(
    "revalidates the %s at the commit boundary",
    async (changed) => {
      const world = await seed();
      const other = await seed();
      const write = beforeBatch(world, () => {
        switch (changed) {
          case "store":
            return db
              .update(connections)
              .set({ externalStoreId: "moved-binding" })
              .where(eq(connections.id, world.connectionId))
              .run();
          case "grant":
            return db.delete(planGrants).where(eq(planGrants.planId, world.planId)).run();
          case "customer":
            return db
              .update(customers)
              .set({ sellerId: other.sellerId, email: "moved@example.test" })
              .where(eq(customers.id, world.customerId))
              .run();
        }
      });
      expect(await write()).toEqual(skipped(world.connectionId, "source_or_mapping_changed"));
      expect(await stored(world.sellerId)).toEqual([[], [], [], [], [], []]);
      expect(await stored(other.sellerId)).toEqual([[], [], [], [], [], []]);
    },
  );

  it("refuses a matching binding whose detached period is missing", async () => {
    const world = await seed();
    expect(await world.write()).toMatchObject({ licenses: [{ outcome: "imported" }] });
    await db.delete(licensePeriods).where(eq(licensePeriods.sellerId, world.sellerId));
    const before = await stored(world.sellerId);
    expect(await world.write()).toEqual(
      skipped(world.connectionId, "source_license_binding_conflict"),
    );
    expect(await stored(world.sellerId)).toEqual(before);
  });

  it.each(["key", "source", "foreign reference"] as const)(
    "refuses a %s collision arriving after planning",
    async (collision) => {
      const world = await seed();
      const other = await seed();
      const write = beforeBatch(world, async () => {
        if (collision === "key") {
          await db.insert(licenses).values({
            sellerId: world.sellerId,
            productId: world.productId,
            planId: world.planId,
            customerId: world.customerId,
            key,
            keyNormalized: key.toUpperCase(),
            source: "manual",
          });
        } else {
          await db.insert(externalRefs).values({
            sellerId: collision === "source" ? world.sellerId : other.sellerId,
            connectionId: world.connectionId,
            kind: "edd-license",
            externalId: "10",
          });
        }
      });
      const code = {
        key: "existing_normalized_key",
        source: "source_license_binding_conflict",
        "foreign reference": "write_failed",
      }[collision];
      expect(await write()).toEqual(skipped(world.connectionId, code));
      const [keys, periods, refs, ...rest] = await stored(world.sellerId);
      expect(keys.map(({ source }) => source)).toEqual(collision === "key" ? ["manual"] : []);
      expect(refs.map(({ targetId }) => targetId)).toEqual(collision === "source" ? [null] : []);
      expect([periods, ...rest]).toEqual([[], [], [], []]);
      expect((await stored(other.sellerId))[2].map(({ targetId }) => targetId)).toEqual(
        collision === "foreign reference" ? [null] : [],
      );
    },
  );

  it("rule-18: leaves a complete first import or no rows across every three-step commit/failure sequence", async () => {
    const failure = sql`CREATE TRIGGER edd_fixture_failure BEFORE INSERT ON activations
      WHEN NEW.instance_id = 'edd-2'
      BEGIN SELECT RAISE(ABORT, 'synthetic private database failure'); END`;
    const removeFailure = sql`DROP TRIGGER IF EXISTS edd_fixture_failure`;
    for (let mask = 0; mask < 8; mask++) {
      const world = await seed();
      let original: Awaited<ReturnType<typeof stored>> | undefined;
      for (let step = 0; step < 3; step++) {
        const fail = Boolean(mask & (1 << step));
        let result: Awaited<ReturnType<World["write"]>>;
        if (fail) await db.run(failure);
        try {
          result = await world.write();
        } finally {
          await db.run(removeFailure);
        }
        const rows = await stored(world.sellerId);
        const path = `mask ${mask}, step ${step}`;
        if (original) {
          expect(result, path).toMatchObject({
            licenses: [{ outcome: "replayed", licenseId: original[0][0]?.id }],
          });
          expect(rows, path).toEqual(original);
        } else if (fail) {
          expect(result, path).toEqual(skipped(world.connectionId, "write_failed"));
          expect(rows, path).toEqual([[], [], [], [], [], []]);
        } else {
          expect(result, path).toMatchObject({
            licenses: [{ outcome: "imported", licenseId: rows[0][0]?.id }],
          });
          expect(
            rows.map((table) => table.length),
            path,
          ).toEqual([1, 1, 1, 2, 0, 0]);
          original = rows;
        }
      }
    }
  });
});

function historyRequest(world: World, payload: ReturnType<typeof saleSnapshot>, shared = false) {
  return {
    ...world.request,
    snapshot: JSON.stringify(payload.input),
    products: [
      ...world.request.products,
      ...(shared ? [{ ...world.request.products[0]!, downloadId: "42" }] : []),
    ],
  };
}

function historyOutcome(outcome: "imported" | "replayed" | "skipped", code?: string) {
  return {
    historicalPayments: [{ orderIndex: 1, outcome, ...(code && { code }) }, ...testOrders.slice(1)],
  };
}

function variantHistory() {
  const payload = saleSnapshot();
  const { input, item } = payload;
  const renewal = input.orders[2]!;
  const renewalItem = input.order_items[1]!;
  item.price_id = "1";
  renewal.mode = "live";
  const historyLink = {
    id: "7",
    license_id: "10",
    meta_key: "_edd_sl_payment_id",
    meta_value: renewal.id,
  };
  input.license_meta.push(historyLink);
  return { ...payload, renewal, renewalItem, historyLink };
}

function undatedVariantHistory() {
  const payload = variantHistory();
  const transaction = payload.input.transactions[1]!;
  payload.renewal.date_completed = null;
  transaction.date_created = "2024-04-04 14:59:59";
  return { ...payload, transaction };
}

describe("EDD historical sales writer", () => {
  it("holds the import of a full trial and goes on from there once the seller pays", async () => {
    const world = await seed();
    const { connectionId, ...envelope } = world.request;
    const ctx = { ...world.ctx, files: env.FILES };
    const job = await reserveEddJob(ctx, connectionId);
    const body = new Blob([JSON.stringify(envelope)]);
    await uploadEddJob(ctx, job.id, { stream: body.stream(), length: body.size });
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE sellers SET trial_ends_at = '2099-01-01T00:00:00.000Z' WHERE id = ?",
      ).bind(world.sellerId),
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
          INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
          SELECT 'lic_full_' || i, ?1, 'FULL-' || i, 'FULL-' || i, ?2, ?3, ?4, 'manual' FROM n`,
      ).bind(world.sellerId, world.productId, world.planId, world.customerId),
    ]);
    await expect(advanceEddJob(ctx, job.id)).rejects.toMatchObject({
      code: "trial_license_limit",
      status: 409,
    });
    await env.DB.prepare("UPDATE sellers SET plan = 'pro' WHERE id = ?").bind(world.sellerId).run();
    expect(await advanceEddJob(ctx, job.id)).toMatchObject({ counts: { entitlements: 1 } });
  });

  it("recovers the original variant purchase and preserves the existing entitlement and renewal", async () => {
    const world = await seed();
    const payload = variantHistory();
    const verifiedRequest = historyRequest(world, payload);
    payload.input.license_meta.pop();
    const earlier = await world.write(historyRequest(world, payload));
    expect(earlier).toMatchObject({
      historicalPayments: [
        { orderIndex: 1, outcome: "skipped", code: "unresolved_order_licenses" },
        testOrders[1],
        { orderIndex: 3, outcome: "imported" },
      ],
    });
    const before = await stored(world.sellerId);
    expect(before[0]).toMatchObject([{ planId: world.planId, paidUntil: endsAt }]);
    expect(before[1]).toMatchObject([{ paymentId: null, endsAt }]);
    expect(before[3]).toHaveLength(2);

    const ctx = { ...world.ctx, files: env.FILES };
    const { connectionId, ...envelope } = verifiedRequest;
    const job = await reserveEddJob(ctx, connectionId);
    const body = new Blob([JSON.stringify(envelope)]);
    await uploadEddJob(ctx, job.id, { stream: body.stream(), length: body.size });
    expect(await planEddJob(ctx, job.id)).toMatchObject({
      counts: { historicalSales: 2 },
      historySkipped: { test_order: 1 },
    });
    expect(await advanceEddJob(ctx, job.id)).toMatchObject({ phase: "history" });
    expect(await advanceEddJob(ctx, job.id)).toMatchObject({
      status: "done",
      counts: { history: 2 },
    });
    const after = await stored(world.sellerId);
    expect(after[4]).toEqual(
      expect.arrayContaining([
        ...before[4],
        expect.objectContaining({
          externalOrderId: payload.order.id,
          customerId: world.customerId,
          licenseId: before[0][0]?.id,
          kind: "new",
          amount: 2000,
          currency: "USD",
          paidAt: "2022-04-04T15:00:01.000Z",
        }),
      ]),
    );
    expect(after[4]).toHaveLength(2);
    expect(after[2]).toEqual(expect.arrayContaining(before[2]));
    expect([after[0], after[1], after[3], after[5]]).toEqual([
      before[0],
      before[1],
      before[3],
      before[5],
    ]);
    expect(await world.write(verifiedRequest)).toMatchObject({
      historicalPayments: [
        { orderIndex: 1, outcome: "replayed" },
        testOrders[1],
        { orderIndex: 3, outcome: "replayed" },
      ],
    });
    expect(await stored(world.sellerId)).toEqual(after);
  });

  it("uses the completed renewal transaction for lineage while leaving its missing payment date unresolved", async () => {
    const world = await seed();
    const payload = undatedVariantHistory();
    const request = historyRequest(world, payload);
    expect(await world.write(request)).toMatchObject({
      historicalPayments: [
        { orderIndex: 1, outcome: "imported" },
        testOrders[1],
        { orderIndex: 3, outcome: "skipped", code: "unresolved_payment_date" },
      ],
    });
    const [licenseRows, periods, refs, , payments] = await stored(world.sellerId);
    expect(payments).toMatchObject([
      {
        externalOrderId: payload.order.id,
        licenseId: licenseRows[0]?.id,
        customerId: world.customerId,
        kind: "new",
        amount: 2000,
        currency: "USD",
        paidAt: "2022-04-04T15:00:01.000Z",
      },
    ]);
    expect(refs.filter(({ kind }) => kind === "edd-order-license")).toMatchObject([
      { externalId: `${payload.order.id}:10` },
    ]);
    expect(periods).toMatchObject([{ paymentId: null, endsAt }]);
  });

  it.each<readonly [string, (payload: ReturnType<typeof undatedVariantHistory>) => void]>([
    [
      "no transaction date",
      ({ transaction }) => {
        transaction.date_created = null;
      },
    ],
    [
      "transaction before the purchase",
      ({ transaction }) => {
        transaction.date_created = "2022-04-04 15:00:00";
      },
    ],
    [
      "transaction after snapshot acceptance",
      ({ transaction }) => {
        transaction.date_created = "2027-04-04 15:00:00";
      },
    ],
    [
      "completion before order creation",
      ({ renewal, transaction }) => {
        renewal.date_completed = transaction.date_created;
      },
    ],
    [
      "unsettled transaction",
      ({ transaction }) => {
        transaction.status = "pending";
      },
    ],
    [
      "conflicting transaction amount",
      ({ transaction }) => {
        transaction.total = "31";
      },
    ],
    [
      "conflicting payment kind",
      ({ input, renewalItem }) => {
        input.order_item_meta.push({
          id: "801",
          order_item_id: renewalItem.id,
          meta_key: "_option_is_upgrade",
          meta_value: "1",
        });
      },
    ],
    [
      "missing license history",
      ({ input }) => {
        input.license_meta.pop();
      },
    ],
    [
      "different renewal product",
      ({ renewalItem }) => {
        renewalItem.product_id = "42";
      },
    ],
    [
      "different renewal customer",
      ({ renewal }) => {
        renewal.customer_id = "10";
      },
    ],
  ])(
    "leaves the purchase unresolved with undated renewal evidence and %s",
    async (_case, alter) => {
      const world = await seed();
      const payload = undatedVariantHistory();
      alter(payload);
      const request = historyRequest(world, payload);
      request.customers = [
        ...request.customers,
        { sourceCustomerId: "10", customerId: world.customerId },
      ];
      expect(await world.write(request)).toMatchObject({
        historicalPayments: [
          { orderIndex: 1, outcome: "skipped", code: "unresolved_order_licenses" },
          testOrders[1],
          { orderIndex: 3, outcome: "skipped" },
        ],
      });
      expect((await stored(world.sellerId))[4]).toEqual([]);
    },
  );

  it.each([
    [
      "duplicate renewal history reference",
      ({ input, historyLink }) => {
        input.license_meta.push({ ...historyLink, id: "8" });
      },
    ],
    [
      "multiple renewal lines",
      ({ input, renewalItem }) => {
        input.order_items.push({ ...renewalItem, id: "404", cart_index: "1" });
      },
    ],
    [
      "multiple renewal entitlements",
      ({ input, historyLink }) => {
        input.licenses.push({
          ...input.licenses[0]!,
          id: "15",
          license_key: anotherKey,
          payment_id: null,
        });
        input.license_meta.push({ ...historyLink, id: "8", license_id: "15" });
      },
    ],
    [
      "different renewal customer",
      ({ renewal }) => {
        renewal.customer_id = "10";
      },
    ],
    [
      "different renewal product",
      ({ renewalItem }) => {
        renewalItem.product_id = "42";
      },
    ],
    [
      "different purchase product",
      ({ item }) => {
        item.product_id = "42";
      },
    ],
    [
      "different purchase cart index",
      ({ item }) => {
        item.cart_index = "1";
      },
    ],
    [
      "different original payment ID",
      ({ input, order, historyLink }) => {
        input.licenses[0]!.payment_id = "302";
        input.license_meta.push({ ...historyLink, id: "8", meta_value: order.id });
      },
    ],
    [
      "different renewal variant",
      ({ renewalItem }) => {
        renewalItem.price_id = "1";
      },
    ],
    [
      "missing purchase variant",
      ({ item }) => {
        item.price_id = null;
      },
    ],
    [
      "unpaid renewal",
      ({ renewal }) => {
        renewal.status = "pending";
      },
    ],
    [
      "future renewal",
      ({ renewal }) => {
        renewal.date_completed = "2027-04-04 15:00:00";
      },
    ],
    [
      "earlier renewal",
      ({ renewal }) => {
        renewal.date_created = "2022-04-01 15:00:00";
        renewal.date_completed = "2022-04-01 15:00:01";
      },
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, (payload: ReturnType<typeof variantHistory>) => void]
  >)("leaves the original variant purchase for review with %s", async (_case, alter) => {
    const world = await seed();
    const payload = variantHistory();
    alter(payload);
    const request = historyRequest(world, payload);
    request.customers = [
      ...request.customers,
      { sourceCustomerId: "10", customerId: world.customerId },
    ];
    const result = await world.write(request);
    expect(result.ok && result.historicalPayments[0]).toMatchObject({
      orderIndex: 1,
      outcome: "skipped",
    });
    expect(
      (await stored(world.sellerId))[4].map(({ externalOrderId }) => externalOrderId),
    ).not.toContain(payload.order.id);
  });

  it("imports an order with matching EDD Paddle Classic extension evidence", async () => {
    const world = await seed();
    const payload = saleSnapshot();
    payload.order.gateway = payload.input.transactions[0]!.gateway = "owp_edd_paddle";
    expect(await world.write(historyRequest(world, payload))).toMatchObject(
      historyOutcome("imported"),
    );
    expect((await stored(world.sellerId))[4]).toMatchObject([
      { amount: 2000, currency: "USD", kind: "new" },
    ]);
  });

  it.each([
    [
      "missing completion",
      "unresolved_payment_date",
      ({ order }) => {
        order.date_completed = null;
      },
    ],
    [
      "invalid creation",
      "unresolved_payment_date",
      ({ order }) => {
        order.date_created = "0000-00-00 00:00:00";
      },
    ],
    [
      "future completion",
      "unresolved_payment_date",
      ({ order }) => {
        order.date_completed = "2027-04-04 15:00:00";
      },
    ],
    [
      "unpaid order",
      "order_not_completed",
      ({ order }) => {
        order.status = "pending";
      },
    ],
    [
      "fractional net",
      "unresolved_payment_amount",
      ({ order }) => {
        order.tax = "0.999";
      },
    ],
    [
      "conflicting tax",
      "unresolved_payment_amount",
      ({ item }) => {
        item.tax = "0";
      },
    ],
    [
      "unsupported currency",
      "unresolved_payment_amount",
      ({ order }) => {
        order.currency = "XXX";
      },
    ],
    [
      "missing transaction",
      "unresolved_payment_gateway",
      ({ input }) => {
        input.transactions = input.transactions.slice(1);
      },
    ],
    [
      "unverified gateway",
      "unresolved_payment_gateway",
      ({ order, input }) => {
        order.gateway = input.transactions[0]!.gateway = "synthetic-private-gateway";
      },
    ],
    [
      "conflicting gateway",
      "unresolved_payment_gateway",
      ({ input }) => {
        input.transactions[0]!.gateway = "stripe";
      },
    ],
    [
      "unsettled transaction",
      "unresolved_payment_evidence",
      ({ input }) => {
        input.transactions[0]!.status = "pending";
      },
    ],
    [
      "missing customer",
      "missing_customer_mapping",
      ({ order }) => {
        order.customer_id = "0";
      },
    ],
    [
      "suspect license link",
      "unresolved_order_licenses",
      ({ item }) => {
        item.cart_index = "3";
      },
    ],
    [
      "mixed purchase kinds",
      "unresolved_payment_kind",
      ({ input }) => {
        input.order_item_meta.push({
          id: "801",
          order_item_id: "405",
          meta_key: "_option_is_renewal",
          meta_value: "1",
        });
      },
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, string, (payload: ReturnType<typeof saleSnapshot>) => void]
  >)(
    "leaves %s for review and returns only a safe order diagnostic",
    async (_case, code, alter) => {
      const world = await seed();
      const payload = saleSnapshot(true);
      alter(payload);
      const result = await world.write(historyRequest(world, payload, true));
      expect(result.ok && result.historicalPayments).toEqual(
        historyOutcome("skipped", code).historicalPayments,
      );
      const rows = await stored(world.sellerId);
      expect(rows[4]).toEqual([]);
      expect(rows[2].map(({ kind }) => kind)).toEqual(["edd-license", "edd-license"]);
    },
  );

  it("leaves a refund and its still-completed parent sale for review", async () => {
    const world = await seed();
    const payload = saleSnapshot();
    payload.input.orders.push({
      ...payload.order,
      id: "304",
      type: "refund",
      parent: "301",
      total: "-21",
    });
    expect(await world.write(historyRequest(world, payload))).toMatchObject({
      historicalPayments: [
        { orderIndex: 1, outcome: "skipped", code: "unresolved_order_adjustment" },
        ...testOrders.slice(1),
        { orderIndex: 4, outcome: "skipped", code: "unresolved_order_adjustment" },
      ],
    });
    expect((await stored(world.sellerId))[4]).toEqual([]);
  });

  it.each(["paddle", "owp_edd_paddle"])(
    "holds duplicate Paddle transactions across %s orders",
    async (gateway) => {
      const world = await seed();
      const payload = saleSnapshot();
      payload.input.orders[2]!.mode = "live";
      payload.input.orders[2]!.gateway = payload.input.transactions[1]!.gateway = gateway;
      payload.input.transactions[1]!.transaction_id = payload.input.transactions[0]!.transaction_id;
      expect(await world.write(historyRequest(world, payload))).toMatchObject({
        historicalPayments: [
          { orderIndex: 1, outcome: "skipped", code: "reused_transaction_id" },
          testOrders[1],
          { orderIndex: 3, outcome: "skipped", code: "reused_transaction_id" },
        ],
      });
      expect((await stored(world.sellerId))[4]).toEqual([]);
    },
  );

  it("records verified purchases, upgrades and renewals as separate orders without creating paid periods", async () => {
    const world = await seed();
    const payload = saleSnapshot();
    const [, upgrade, renewal] = payload.input.orders;
    if (!upgrade || !renewal) throw new Error("Missing fixture history");
    upgrade.mode = renewal.mode = "live";
    payload.input.order_items.push({
      ...payload.item,
      id: "403",
      order_id: upgrade.id,
      subtotal: "40",
      discount: "0",
      tax: "0",
      total: "40",
    });
    payload.input.order_item_meta.push({
      id: "801",
      order_item_id: "403",
      meta_key: "_option_is_upgrade",
      meta_value: "1",
    });
    payload.input.transactions.push({
      ...payload.input.transactions[0]!,
      id: "703",
      order_id: upgrade.id,
      transaction_id: "upgrade-fixture",
      total: "40",
    });
    expect(await world.write(historyRequest(world, payload))).toMatchObject({
      historicalPayments: [1, 2, 3].map((orderIndex) => ({ orderIndex, outcome: "imported" })),
    });
    const [licenseRows, periods, , , payments, subscriptions] = await stored(world.sellerId);
    expect(payments.toSorted((a, b) => a.paidAt.localeCompare(b.paidAt))).toMatchObject([
      {
        externalOrderId: "301",
        licenseId: licenseRows[0]?.id,
        kind: "new",
        amount: 2000,
        currency: "USD",
      },
      {
        externalOrderId: "302",
        licenseId: licenseRows[0]?.id,
        kind: "upgrade",
        amount: 4000,
        currency: "EUR",
      },
      {
        externalOrderId: "303",
        licenseId: licenseRows[0]?.id,
        kind: "renewal",
        amount: 3000,
        currency: "USD",
      },
    ]);
    expect(periods).toMatchObject([{ paymentId: null, endsAt }]);
    expect(subscriptions).toEqual([]);
  });

  it("records the full shared sale once with exact associations and leaves incomplete and foreign mappings out", async () => {
    const world = await seed();
    const foreign = await seed();
    const payload = saleSnapshot(true);
    const request = historyRequest(world, payload, true);

    expect(await world.write(historyRequest(world, payload))).toMatchObject(
      historyOutcome("skipped", "unresolved_entitlement_binding"),
    );
    expect((await stored(world.sellerId))[4]).toEqual([]);
    expect(
      await world.write({
        ...request,
        customers: [{ sourceCustomerId: "9", customerId: foreign.customerId }],
      }),
    ).toEqual({ ok: false, code: "invalid_input" });
    expect((await stored(foreign.sellerId))[4]).toEqual([]);

    expect(await world.write(request)).toMatchObject(historyOutcome("imported"));
    const before = await stored(world.sellerId);
    const licenseIds = new Map(before[0].map((row) => [row.externalLicenseId, row.id]));
    expect(before[4]).toMatchObject([
      {
        sellerId: world.sellerId,
        connectionId: world.connectionId,
        customerId: world.customerId,
        licenseId: null,
        checkoutId: null,
        externalSubscriptionId: null,
        externalOrderId: "301",
        externalPaymentId: "edd-order:301",
        kind: "new",
        amount: 2000,
        currency: "USD",
        paidAt: "2022-04-04T15:00:01.000Z",
        importedAt: at,
      },
    ]);
    expect(before[2].filter((row) => row.kind === "edd-order-license")).toMatchObject([
      { connectionId: world.connectionId, externalId: "301:10", targetId: licenseIds.get("10") },
      { connectionId: world.connectionId, externalId: "301:15", targetId: licenseIds.get("15") },
    ]);
    expect(before[1]).toMatchObject([{ paymentId: null }, { paymentId: null }]);
    expect(before[5]).toEqual([]);
    payload.input.source.home = "https://moved.example.test";
    const [txn] = payload.input.transactions;
    if (!txn) throw new Error("Missing fixture transaction");
    txn.transaction_id = "changed-gateway-id";
    expect(
      await writeEddImportForSeller(
        { ...world.ctx, now: () => new Date("2026-05-01T00:00:00.000Z") },
        historyRequest(world, payload, true),
      ),
    ).toMatchObject(historyOutcome("replayed"));
    expect(await stored(world.sellerId)).toEqual(before);
    const changed = saleSnapshot(true);
    changed.input.licenses[1]!.id = "16";
    changed.input.licenses[1]!.license_key = "ab000000000000000000000000000000";
    expect(await world.write(historyRequest(world, changed, true))).toMatchObject(
      historyOutcome("skipped", "historical_payment_collision"),
    );
    expect((await stored(world.sellerId))[4]).toEqual(before[4]);
    expect(
      (await stored(world.sellerId))[2].filter((row) => row.kind === "edd-order-license"),
    ).toEqual(before[2].filter((row) => row.kind === "edd-order-license"));
  });

  it("scopes the same order to the selected seller and store and preserves another provider's ledger", async () => {
    const polar = await seedPolarWorld();
    const world = await seed(polar);
    const other = await seed();
    const anotherStore = await world.otherStore();
    const payload = saleSnapshot();
    const [oldPayment] = await db
      .insert(payments)
      .values({
        sellerId: world.sellerId,
        connectionId: polar.connection,
        customerId: world.customerId,
        externalOrderId: "301",
        externalPaymentId: "edd-order:301",
        kind: "new",
        amount: 4700,
        currency: "EUR",
        paidAt: at,
      })
      .returning();
    expect(await world.write(historyRequest(world, payload))).toMatchObject(
      historyOutcome("imported"),
    );
    expect(await other.write(historyRequest(other, payload))).toMatchObject(
      historyOutcome("imported"),
    );
    payload.input.licenses[0]!.license_key = anotherKey;
    expect(
      await world.write({ ...historyRequest(world, payload), connectionId: anotherStore }),
    ).toMatchObject(historyOutcome("imported"));
    const receipts = (await stored(world.sellerId))[4];
    expect(receipts.filter(({ connectionId }) => connectionId === polar.connection)).toEqual([
      oldPayment,
    ]);
    expect(receipts.filter(({ importedAt }) => importedAt !== null)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          connectionId: world.connectionId,
          externalPaymentId: "edd-order:301",
          amount: 2000,
        }),
        expect.objectContaining({
          connectionId: anotherStore,
          externalPaymentId: "edd-order:301",
          amount: 2000,
        }),
      ]),
    );
    expect((await stored(other.sellerId))[4]).toMatchObject([
      { connectionId: other.connectionId, externalPaymentId: "edd-order:301", amount: 2000 },
    ]);
  });

  it.each(["amount", "date", "unmarked payment", "other order key"] as const)(
    "reports a collision on %s without adopting or updating first-recorded data",
    async (conflict) => {
      const world = await seed();
      const payload = saleSnapshot();
      const request = historyRequest(world, payload);
      if (conflict === "unmarked payment" || conflict === "other order key") {
        await db.insert(payments).values({
          sellerId: world.sellerId,
          connectionId: world.connectionId,
          customerId: world.customerId,
          externalOrderId: "301",
          externalPaymentId: conflict === "other order key" ? "different-payment" : "edd-order:301",
          kind: "new",
          amount: 2000,
          currency: "USD",
          paidAt: "2022-04-04T15:00:01.000Z",
        });
      } else {
        expect(await world.write(request)).toMatchObject(historyOutcome("imported"));
      }
      const before = (await stored(world.sellerId)).slice(4);
      if (conflict === "amount") {
        payload.order.subtotal = "23";
        payload.order.total = "22";
        payload.item.total = "22";
        payload.item.subtotal = "23";
        payload.input.transactions[0]!.total = "22";
      } else if (conflict === "date") {
        payload.order.date_completed = "2022-04-04 15:00:02";
      }
      expect(await world.write(historyRequest(world, payload))).toMatchObject(
        historyOutcome("skipped", "historical_payment_collision"),
      );
      expect((await stored(world.sellerId)).slice(4)).toEqual(before);
    },
  );

  it.each(["binding", "store", "customer", "grant"] as const)(
    "checks the %s again after entitlement writes and before recording the payment",
    async (changed) => {
      const world = await seed();
      const foreign = await seed();
      let batches = 0;
      const write = beforeBatch(world, () => {
        if (++batches !== 2) return Promise.resolve();
        switch (changed) {
          case "binding":
            return db
              .update(externalRefs)
              .set({ sellerId: foreign.sellerId })
              .where(eq(externalRefs.connectionId, world.connectionId))
              .run();
          case "store":
            return db
              .update(connections)
              .set({ externalStoreId: "different-store" })
              .where(eq(connections.id, world.connectionId))
              .run();
          case "customer":
            return db
              .update(customers)
              .set({ sellerId: foreign.sellerId, email: "moved-after-entitlement@example.test" })
              .where(eq(customers.id, world.customerId))
              .run();
          case "grant":
            return db.delete(planGrants).where(eq(planGrants.planId, world.planId)).run();
        }
      });
      expect(await write(historyRequest(world, saleSnapshot()))).toMatchObject(
        historyOutcome("skipped", "source_or_mapping_changed"),
      );
      expect((await stored(world.sellerId))[4]).toEqual([]);
      expect((await stored(foreign.sellerId))[4]).toEqual([]);
    },
  );

  it("rule-18: leaves one unchanged payment and its associations across concurrent attempts", async () => {
    const world = await seed();
    const request = historyRequest(world, saleSnapshot());
    let ready = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const results = await Promise.all(
      Array.from({ length: 4 }, () => {
        let batches = 0;
        return beforeBatch(world, async () => {
          if (++batches !== 2) return;
          if (++ready === 4) release();
          await gate;
        })(request);
      }),
    );
    expect(
      results
        .map((result) => (result.ok ? result.historicalPayments[0]?.outcome : result.code))
        .sort(),
    ).toEqual(["imported", "replayed", "replayed", "replayed"]);
    const before = await stored(world.sellerId);
    expect(before.map((rows) => rows.length)).toEqual([1, 1, 2, 2, 1, 0]);
    expect(await world.write(request)).toMatchObject(historyOutcome("replayed"));
    expect(await stored(world.sellerId)).toEqual(before);
  });

  it("rule-18: resumes after a payment association fails across all three-attempt success and failure sequences", async () => {
    const fail = sql`CREATE TRIGGER edd_history_fixture_failure BEFORE INSERT ON external_refs
      WHEN NEW.kind = 'edd-order-license' AND NEW.external_id = '301:15'
      BEGIN SELECT RAISE(ABORT, 'synthetic private database failure'); END`;
    for (let mask = 0; mask < 8; mask++) {
      const world = await seed();
      const request = historyRequest(world, saleSnapshot(true), true);
      let committed: Awaited<ReturnType<typeof stored>> | undefined;
      for (let step = 0; step < 3; step++) {
        const failing = Boolean(mask & (1 << step));
        if (failing) await db.run(fail);
        const result = await world
          .write(request)
          .finally(() => db.run(sql`DROP TRIGGER IF EXISTS edd_history_fixture_failure`));
        const rows = await stored(world.sellerId);
        const path = `mask ${mask}, step ${step}`;
        expect(rows[0], path).toHaveLength(2);
        if (committed) {
          expect(result, path).toMatchObject(historyOutcome("replayed"));
          expect(rows, path).toEqual(committed);
        } else if (failing) {
          expect(result, path).toMatchObject(
            historyOutcome("skipped", "historical_payment_write_failed"),
          );
          expect(
            rows.map((table) => table.length),
            path,
          ).toEqual([2, 2, 2, 2, 0, 0]);
        } else {
          expect(result, path).toMatchObject(historyOutcome("imported"));
          expect(
            rows.map((table) => table.length),
            path,
          ).toEqual([2, 2, 4, 2, 1, 0]);
          committed = rows;
        }
      }
    }
  });

  it("leaves the paid window and access intact through later ledger settlement and import replay, and renews at the last renewal price", async () => {
    const polar = await seedPolarWorld();
    const world = await seed(polar);
    const providers = fakeProviders();
    await world.write();
    const payload = saleSnapshot();
    payload.order.mode = "test";
    const renewal = payload.input.orders[2]!;
    Object.assign(renewal, {
      mode: "live",
      date_created: "2026-05-01 00:00:00",
      date_completed: "2026-05-01 00:00:01",
    });
    const request = historyRequest(world, payload);
    const importedAt = "2026-06-01T00:00:00.000Z";
    const write = () =>
      writeEddImportForSeller({ ...world.ctx, now: () => new Date(importedAt) }, request);
    expect(await write()).toMatchObject({
      historicalPayments: [...testOrders.slice(0, 2), { orderIndex: 3, outcome: "imported" }],
    });
    const before = await stored(world.sellerId);
    const license = before[0][0];
    if (!license) throw new Error("Missing imported license");
    expect(before[4]).toMatchObject([
      {
        licenseId: license.id,
        importedAt,
        paidAt: "2026-05-01T00:00:01.000Z",
        kind: "renewal",
      },
    ]);
    expect(before[1]).toMatchObject([{ paymentId: null, endsAt, createdAt: at }]);

    const later = "2026-07-01T00:00:00.000Z";
    await env.DB.batch(settle(env.DB, sql`${license.id}`, later));
    expect(await stored(world.sellerId)).toEqual(before);

    const [live] = await db
      .insert(payments)
      .values({
        sellerId: world.sellerId,
        connectionId: polar.connection,
        customerId: world.customerId,
        licenseId: license.id,
        externalPaymentId: "live-renewal-fixture",
        kind: "renewal",
        amount: 3000,
        currency: "USD",
        paidAt: later,
        createdAt: later,
        updatedAt: later,
      })
      .returning();
    await env.DB.batch(settle(env.DB, sql`${license.id}`, later));
    const settled = await stored(world.sellerId);
    const livePeriod = settled[1].find((period) => period.paymentId === live?.id);
    expect(livePeriod).toMatchObject({ startsAt: endsAt, endsAt: "2100-04-05T07:59:59.000Z" });
    expect(settled[1]).toHaveLength(2);
    expect(settled[1].find(({ paymentId }) => paymentId === null)).toEqual(before[1][0]);
    expect(await write()).toMatchObject({
      historicalPayments: [...testOrders.slice(0, 2), { orderIndex: 3, outcome: "replayed" }],
    });
    const bounded = await writerJob(world, request, importedAt);
    const history = checkpoint(await bounded.run());
    expect(await bounded.run(history)).toMatchObject({
      checkpoint: { position: { phase: "complete" } },
      summary: { phase: "history", applied: 1, skipped: { test_order: 2 } },
    });
    await env.DB.batch(settle(env.DB, sql`${license.id}`, "2026-07-02T00:00:00.000Z"));
    expect(await stored(world.sellerId)).toEqual(settled);
    expect(
      await api(null, "POST", `/v1/products/${world.productId}/licenses/validate`, {
        key,
        site_url: "http://customer.example.test/multisite/Subsite",
      }),
    ).toMatchObject({
      status: 200,
      body: {
        valid: true,
        status: "valid",
        paid_until: "2100-04-05T07:59:59.000Z",
        activation_limit: 7,
      },
    });

    const session = await api(
      world.seller.admin,
      "POST",
      `/v1/customers/${world.customerId}/sessions`,
    );
    const opened = await api(
      world.seller.admin,
      "POST",
      `/v1/licenses/${license.id}/renewal-checkout`,
    );
    expect(opened).toMatchObject({ status: 200, body: { amount: 3000, currency: "USD" } });
    expect(
      await api(String(session.body.token), "POST", `/v1/account/licenses/${license.id}/renew`),
    ).toMatchObject({ status: 200, body: { url: opened.body.url } });
    expect(providers.calls.filter(({ path }) => path.endsWith("/v1/checkouts/"))).toHaveLength(1);
    expect(
      await db
        .select({ connectionId: checkouts.connectionId, amount: checkouts.amount })
        .from(checkouts)
        .where(and(eq(checkouts.sellerId, world.sellerId), eq(checkouts.licenseId, license.id))),
    ).toEqual([{ connectionId: polar.connection, amount: 3000 }]);
  });
});

async function writerJob(world: World, request: unknown = world.request, acceptedAt = at) {
  const provenance = {
    sellerId: world.sellerId,
    connectionId: world.connectionId,
    brandId: world.brandId,
    storeSlug: "edd-fixture",
    snapshotDigest: await sha256Hex(JSON.stringify(request)),
    acceptedAt,
  };
  return {
    provenance,
    run(previous?: EddWriteCheckpoint, limit?: number, d1 = env.DB) {
      return writeEddImportSliceForSeller(
        { ...world.ctx, d1, db: drizzle(d1) },
        request,
        provenance,
        previous,
        limit,
      );
    },
  };
}

function checkpoint(result: Awaited<ReturnType<typeof writeEddImportSliceForSeller>>) {
  if (!result.ok) throw new Error(result.code);
  return result.checkpoint;
}

type D1Fault =
  | { beforeBatch: number }
  | { afterBatch: number }
  | { bindingLookup: true }
  | { loseFirstSnapshotClaim: true };

function meteredD1(fault?: D1Fault) {
  const stats = {
    singles: 0,
    batches: 0,
    statements: 0,
    rowsRead: 0,
    rowsWritten: 0,
    changes: 0,
    maxBinds: 0,
    maxBindBytes: 0,
  };
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const bytes = new TextEncoder();
  let lostSnapshotClaim = false;
  function record(result: D1Result) {
    stats.rowsRead += result.meta.rows_read;
    stats.rowsWritten += result.meta.rows_written;
    stats.changes += result.meta.changes;
  }
  function track(statement: D1PreparedStatement, query: string) {
    const tracked = new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...args: unknown[]) => {
            stats.maxBinds = Math.max(stats.maxBinds, args.length);
            for (const value of args) {
              if (typeof value === "string") {
                stats.maxBindBytes = Math.max(stats.maxBindBytes, bytes.encode(value).byteLength);
              }
            }
            return track(target.bind(...args), query);
          };
        }
        if (property === "raw" || property === "all") {
          return async (...args: unknown[]) => {
            stats.singles++;
            stats.statements++;
            if (fault && "bindingLookup" in fault && query.includes("AS sourceId, (SELECT l.id")) {
              throw new Error("Synthetic binding read failure");
            }
            if (property === "all") {
              const result = await target.all();
              record(result);
              return result;
            }
            const result = await Reflect.apply(target.raw, target, args);
            if (
              fault &&
              "loseFirstSnapshotClaim" in fault &&
              !lostSnapshotClaim &&
              query.startsWith('update "import_runs"')
            ) {
              lostSnapshotClaim = true;
              throw new Error("Synthetic lost snapshot claim response");
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    originals.set(tracked, statement);
    return tracked;
  }

  const d1 = new Proxy(env.DB, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) => track(target.prepare(query), query);
      }
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          stats.batches++;
          stats.statements += statements.length;
          if (fault && "beforeBatch" in fault && fault.beforeBatch === stats.batches) {
            throw new Error("Synthetic batch failure");
          }
          const result = await target.batch(statements.map((stmt) => originals.get(stmt) ?? stmt));
          for (const row of result) record(row);
          if (fault && "afterBatch" in fault && fault.afterBatch === stats.batches) {
            throw new Error("Synthetic lost batch response");
          }
          return result;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { d1, stats };
}

async function importedState(world: World) {
  const [licenses, periods, refs, sites, payments, subscriptions] = await stored(world.sellerId);
  const sourceId = new Map(licenses.map((row) => [row.id, row.externalLicenseId]));
  return {
    licenses: licenses
      .map((row) => [row.externalLicenseId, row.paidUntil, row.activationLimit])
      .sort(),
    periods: periods
      .map((row) => [sourceId.get(row.licenseId), row.startsAt, row.endsAt, row.paymentId])
      .sort(),
    refs: refs
      .map((row) => [row.kind, row.externalId, row.targetId && sourceId.get(row.targetId)])
      .sort(),
    sites: sites
      .map((row) => [sourceId.get(row.licenseId), row.instanceId, row.deactivatedAt])
      .sort(),
    payments: payments
      .map((row) => [
        row.externalOrderId,
        row.licenseId && sourceId.get(row.licenseId),
        row.kind,
        row.amount,
        row.currency,
        row.paidAt,
        row.importedAt,
      ])
      .sort(),
    subscriptions: subscriptions.length,
  };
}

describe("bounded EDD writer", () => {
  it("rule-18: converges on one buyer across all two-step provisioning retry sequences", async () => {
    const events = ["beforeBatch", "afterBatch", "race"] as const;
    for (const first of events) {
      for (const second of events) {
        const world = await seed();
        const job = await writerJob(world, {
          ...world.request,
          customers: [],
          provisionCustomers: ["9"],
        });
        const buyers = () =>
          db
            .select()
            .from(customers)
            .where(
              and(
                eq(customers.sellerId, world.sellerId),
                eq(customers.email, "buyer@example.test"),
              ),
            );
        let committed = false;
        let id: string | undefined;
        for (const event of [first, second]) {
          if (event === "race") {
            const [left, right] = await Promise.all([job.run(), job.run()]);
            expect(left).toEqual(right);
            expect(left).toMatchObject({ summary: { phase: "buyers", applied: 1 } });
          } else {
            const fault = meteredD1(
              event === "beforeBatch" ? { beforeBatch: 1 } : { afterBatch: 1 },
            );
            expect(await job.run(undefined, undefined, fault.d1)).toEqual({
              ok: false,
              code: "buyer_provisioning_failed",
              retryable: true,
            });
          }
          committed ||= event !== "beforeBatch";
          const rows = await buyers();
          expect(rows).toHaveLength(committed ? 1 : 0);
          id ??= rows[0]?.id;
          expect(rows[0]?.id).toBe(id);
          expect((await stored(world.sellerId))[0]).toEqual([]);
        }
        const saved = checkpoint(await job.run());
        expect((await buyers())[0]).toMatchObject({
          name: "Renée Example",
          createdAt: at,
          updatedAt: at,
        });
        const entitlement = await job.run(saved);
        expect(checkpoint(entitlement).position).toEqual({ phase: "history", offset: 0 });
        expect((await stored(world.sellerId))[0]).toMatchObject([
          { customerId: (await buyers())[0]?.id },
        ]);
      }
    }
  });

  it("refuses entitlement writes when the selected buyer no longer exists on the seller", async () => {
    const world = await seed();
    const foreign = await seedSeller();
    await db.insert(customers).values({ sellerId: foreign.sellerId, email: "buyer@example.test" });
    const job = await writerJob(world, {
      ...world.request,
      customers: [],
      provisionCustomers: ["9"],
    });
    const saved = checkpoint(await job.run());
    await db
      .delete(customers)
      .where(
        and(eq(customers.sellerId, world.sellerId), eq(customers.email, "buyer@example.test")),
      );
    expect(await job.run(saved)).toEqual({
      ok: false,
      code: "source_or_mapping_changed",
      retryable: false,
    });
    expect((await stored(world.sellerId)).every((rows) => rows.length === 0)).toBe(true);
  });

  it("writes the same entitlements and complete shared payment as the original writer one item at a time", async () => {
    const world = await seed();
    const original = await seed();
    const payload = saleSnapshot(true);
    const request = historyRequest(world, payload, true);
    expect(await original.write(historyRequest(original, payload, true))).toMatchObject(
      historyOutcome("imported"),
    );

    const job = await writerJob(world, request);
    const first = checkpoint(await job.run(undefined, 1));
    expect(first.position).toEqual({ phase: "entitlements", offset: 1 });
    expect((await stored(world.sellerId)).map((table) => table.length)).toEqual([1, 1, 1, 2, 0, 0]);
    const second = checkpoint(await job.run(first, 1));
    expect(second.position).toEqual({ phase: "history", offset: 0 });
    expect((await stored(world.sellerId))[4]).toEqual([]);
    const meter = meteredD1();
    const sale = await job.run(second, 1, meter.d1);
    expect(sale).toMatchObject({ summary: { phase: "history", applied: 1 } });
    expect(meter.stats).toMatchObject({ singles: 4, batches: 1, statements: 7, changes: 3 });
    const skip = await job.run(checkpoint(sale), 1);
    expect(skip).toMatchObject({
      summary: { phase: "history", applied: 0, skipped: { test_order: 1 } },
    });
    expect(checkpoint(await job.run(checkpoint(skip), 1)).position).toEqual({ phase: "complete" });
    expect(await importedState(world)).toEqual(await importedState(original));
  });

  it("uses the exact verified snapshot and store identity on every phase", async () => {
    const world = await seed();
    const request = historyRequest(world, saleSnapshot(true), true);
    const job = await writerJob(world, request);
    const first = checkpoint(await job.run(undefined, 1));
    const equal = await writerJob(world, structuredClone(request));
    expect(checkpoint(await equal.run(first, 1)).position).toEqual({ phase: "history", offset: 0 });

    const remapped = await writerJob(world, { ...request, products: request.products.slice(1) });
    const wrongTime = await writerJob(world, request, "2026-04-02T00:00:00.000Z");
    const unchanged = await stored(world.sellerId);
    for (const different of [remapped, wrongTime]) {
      const meter = meteredD1();
      expect(await different.run(first, 1, meter.d1)).toEqual({
        ok: false,
        code: "snapshot_provenance_changed",
        retryable: false,
      });
      expect(meter.stats.statements).toBe(0);
    }
    const other = await seed();
    expect(await writeEddImportSliceForSeller(other.ctx, request, job.provenance, first)).toEqual({
      ok: false,
      code: "forbidden",
      retryable: false,
    });

    await db
      .update(connections)
      .set({ externalStoreId: "changed-edd-fixture" })
      .where(eq(connections.id, world.connectionId));
    expect(await job.run(first, 1)).toEqual({
      ok: false,
      code: "source_or_mapping_changed",
      retryable: false,
    });
    expect(await stored(world.sellerId)).toEqual(unchanged);
  });

  it("independently checks all historical bindings and retries a failed lookup", async () => {
    const world = await seed();
    const job = await writerJob(world, historyRequest(world, saleSnapshot(true), true));
    const history = checkpoint(await job.run());
    expect(history.position).toEqual({ phase: "history", offset: 0 });
    const before = await stored(world.sellerId);
    const failed = meteredD1({ bindingLookup: true });
    expect(await job.run(history, 1, failed.d1)).toEqual({
      ok: false,
      code: "binding_lookup_failed",
      retryable: true,
    });
    expect(failed.stats.batches).toBe(0);
    expect(await stored(world.sellerId)).toEqual(before);

    const [first, second] = before[0];
    await db
      .update(externalRefs)
      .set({ targetId: first!.id })
      .where(eq(externalRefs.targetId, second!.id));
    const drifted = await stored(world.sellerId);
    const invalid = meteredD1();
    expect(await job.run(history, 1, invalid.d1)).toMatchObject({
      summary: { phase: "history", applied: 0, skipped: { unresolved_entitlement_binding: 1 } },
      checkpoint: { position: { phase: "history", offset: 1 } },
    });
    expect(invalid.stats.batches).toBe(0);
    expect(await stored(world.sellerId)).toEqual(drifted);
  });

  it("rule-18: converges after three-stage interleavings of commit, lost response and concurrent replay", async () => {
    const events = ["commit", "lose response", "race"] as const;
    for (const first of events)
      for (const second of events)
        for (const third of events) {
          const world = await seed();
          const job = await writerJob(world, historyRequest(world, saleSnapshot(true), true));
          let saved: EddWriteCheckpoint | undefined;
          for (const event of [first, second, third]) {
            const history = saved?.position.phase === "history";
            const path = [first, second, third, saved?.position.phase ?? "initial", event].join(
              " / ",
            );
            if (event === "lose response" && saved?.position.phase !== "complete") {
              const lost = meteredD1({ afterBatch: history ? 1 : 2 });
              expect(await job.run(saved, undefined, lost.d1), path).toEqual({
                ok: false,
                code: history ? "historical_payment_write_failed" : "write_failed",
                retryable: true,
              });
            } else if (event === "race") {
              const [left, right] = await Promise.all([job.run(saved), job.run(saved)]);
              expect(left, path).toEqual(right);
              saved = checkpoint(left);
            } else {
              saved = checkpoint(await job.run(saved));
            }
            const [entitlements, periods, refs, sites, paid, subscriptions] = await stored(
              world.sellerId,
            );
            expect(
              entitlements.map(({ paidUntil }) => paidUntil),
              path,
            ).toEqual([endsAt, endsAt]);
            expect(periods, path).toMatchObject(
              Array(2).fill({ paymentId: null, endsAt, createdAt: at }),
            );
            expect(sites, path).toHaveLength(2);
            expect(subscriptions, path).toEqual([]);
            if (history || saved?.position.phase === "complete") {
              expect(paid, path).toMatchObject([{ licenseId: null, amount: 2000 }]);
              expect(
                refs.filter(({ kind }) => kind === "edd-order-license"),
                path,
              ).toHaveLength(2);
            } else {
              expect(paid, path).toEqual([]);
              expect(refs, path).toHaveLength(2);
            }
          }
          const settled = await stored(world.sellerId);
          const next = checkpoint(await job.run(saved));
          expect(checkpoint(await job.run(next)).position).toEqual({ phase: "complete" });
          const final = await stored(world.sellerId);
          if (settled[4].length) expect(final).toEqual(settled);
        }
  });

  it("retries the whole slice after a later entitlement batch fails without counting prior partial progress", async () => {
    const world = await seed();
    const job = await writerJob(world, historyRequest(world, saleSnapshot(true), true));
    const interrupted = meteredD1({ beforeBatch: 2 });
    expect(await job.run(undefined, 2, interrupted.d1)).toEqual({
      ok: false,
      code: "write_failed",
      retryable: true,
    });
    expect((await stored(world.sellerId)).map((table) => table.length)).toEqual([1, 1, 1, 2, 0, 0]);
    const resumed = await job.run(undefined, 2);
    expect(resumed).toMatchObject({ summary: { applied: 2, skipped: {} } });
    expect(checkpoint(resumed).position).toEqual({ phase: "history", offset: 0 });
  });

  it("caps planning queries and keeps an oversized atomic item at its current position", async () => {
    const world = await seed();
    const invalid = await writerJob(world, {
      ...world.request,
      customers: Array.from({ length: 160 * 90 + 1 }, (_, index) => ({
        sourceCustomerId: String(index + 1),
        customerId: `synthetic-${index}`,
      })),
    });
    const plan = meteredD1();
    expect(await invalid.run(undefined, undefined, plan.d1)).toEqual({
      ok: false,
      code: "mapping_query_limit",
      retryable: false,
    });
    expect(plan.stats).toMatchObject({ singles: 1, batches: 0, statements: 1 });

    const { input } = snapshot();
    input.activations = Array.from({ length: 1021 }, (_, index) => ({
      id: String(index + 1),
      license_id: "10",
      site_name: `https://synthetic.example.test/${index}`,
      activated: "1",
      is_local: "0",
    }));
    const wide = await writerJob(world, { ...world.request, snapshot: JSON.stringify(input) });
    const meter = meteredD1();
    expect(await wide.run(undefined, 257, meter.d1)).toEqual({
      ok: false,
      code: "invalid_slice_limit",
      retryable: false,
    });
    expect(meter.stats.statements).toBe(0);
    expect(await wide.run(undefined, undefined, meter.d1)).toEqual({
      ok: false,
      code: "slice_item_limit",
      retryable: false,
    });
    expect(meter.stats).toMatchObject({ singles: 3, batches: 0, statements: 3 });
    expect((await stored(world.sellerId)).map((table) => table.length)).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe("EDD import job persistence", () => {
  function jobFile(world: World, source = saleSnapshot().input) {
    const body = new Blob([JSON.stringify({ ...world.request, snapshot: JSON.stringify(source) })]);
    return { stream: body.stream(), length: body.size };
  }

  it("backfills an older v1 buyer on reimport and holds conflicting registration evidence", async () => {
    const world = await seed();
    const foreign = await seed();
    const ctx = { ...world.ctx, files: env.FILES };
    const { input } = snapshot();
    const [buyer] = input.customers;
    if (!buyer) throw new Error("Missing fixture buyer");

    async function rerun(connectionId = world.connectionId) {
      const job = await reserveEddJob(ctx, connectionId);
      const body = new Blob([
        JSON.stringify({ snapshot: JSON.stringify(input), provisionCustomers: ["9"] }),
      ]);
      await uploadEddJob(ctx, job.id, { stream: body.stream(), length: body.size });
      const receipt = await advanceEddJob(ctx, job.id);
      await advanceEddJob(ctx, job.id);
      expect(await advanceEddJob(ctx, job.id)).toMatchObject({ status: "done" });
      return receipt.counts;
    }

    const registrationRefs = () =>
      db.select().from(externalRefs).where(eq(externalRefs.kind, eddCustomerRef));
    const profiles = () =>
      db.select().from(customers).where(eq(customers.sellerId, world.sellerId));
    expect(await rerun()).toEqual({ buyers: 1 });
    const original = (await profiles()).find(({ email }) => email === buyer.email);
    if (!original) throw new Error("Buyer was not provisioned by the v1 job");
    expect(await registrationRefs()).toEqual([]);
    const detail = () => api(world.seller.admin, "GET", `/v1/customers/${original.id}`);
    expect(await detail()).toMatchObject({ status: 200, body: { edd_created_on: null } });

    buyer.created_on = "2020-02-29";
    expect(await rerun()).toEqual({ buyers: 1 });
    const [reference] = await registrationRefs();
    expect(reference).toMatchObject({
      sellerId: world.sellerId,
      connectionId: world.connectionId,
      externalId: "9",
      targetId: original.id,
      note: "2020-02-29",
    });
    expect((await profiles()).find(({ id }) => id === original.id)).toEqual(original);
    expect(await detail()).toMatchObject({
      status: 200,
      body: { edd_created_on: "2020-02-29", created_at: original.createdAt, name: original.name },
    });

    for (const disputed of [
      { created_on: "2020-03-01" },
      { created_on: "2020-02-29", email: "different@example.test" },
    ]) {
      Object.assign(buyer, disputed);
      expect(await rerun()).toEqual({ buyers: 1, "buyers:skipped:edd_customer_date_conflict": 1 });
      expect(await registrationRefs()).toEqual([reference]);
    }
    Object.assign(buyer, { email: original.email, created_on: "2026-04-02" });
    const otherStore = await world.otherStore();
    expect(await rerun(otherStore)).toEqual({
      buyers: 1,
      "buyers:skipped:future_edd_customer_date": 1,
    });
    expect(await registrationRefs()).toEqual([reference]);

    await db.insert(externalRefs).values([
      {
        sellerId: world.sellerId,
        connectionId: foreign.connectionId,
        kind: eddCustomerRef,
        externalId: "9",
        targetId: original.id,
        note: "2019-01-01",
      },
      {
        sellerId: foreign.sellerId,
        connectionId: world.connectionId,
        kind: eddCustomerRef,
        externalId: "99",
        targetId: original.id,
        note: "2019-01-02",
      },
    ]);
    expect(await detail()).toMatchObject({ body: { edd_created_on: "2020-02-29" } });
    expect(await api(foreign.seller.admin, "GET", `/v1/customers/${original.id}`)).toMatchObject({
      status: 404,
    });

    buyer.created_on = "2020-03-01";
    expect(await rerun(otherStore)).toEqual({ buyers: 1 });
    expect(await registrationRefs()).toContainEqual(
      expect.objectContaining({
        connectionId: otherStore,
        externalId: "9",
        targetId: original.id,
        note: "2020-03-01",
      }),
    );
    expect(await detail()).toMatchObject({ body: { edd_created_on: null } });
  });

  it.each([
    { name: null, concurrentUpdate: false },
    { name: " \t\u00a0 ", concurrentUpdate: true },
  ])(
    "fills a blank buyer name once and preserves newer profile changes (%j)",
    async ({ name, concurrentUpdate }) => {
      const world = await seed();
      const foreign = await seedSeller();
      const email = "buyer@example.test";
      const [buyer, foreignBuyer] = await db
        .insert(customers)
        .values([
          { sellerId: world.sellerId, email, name, country: "DE", createdAt: at, updatedAt: at },
          { sellerId: foreign.sellerId, email, createdAt: at, updatedAt: at },
        ])
        .returning();
      const profiles = () =>
        db
          .select()
          .from(customers)
          .where(
            and(
              eq(customers.email, email),
              inArray(customers.sellerId, [world.sellerId, foreign.sellerId]),
            ),
          )
          .orderBy(customers.id);
      const mappedProfile = () =>
        db.select().from(customers).where(eq(customers.id, world.customerId));
      const mappedBefore = await mappedProfile();
      const body = new Blob([
        JSON.stringify({
          ...world.request,
          customers: [{ sourceCustomerId: "10", customerId: world.customerId }],
          provisionCustomers: ["9"],
        }),
      ]);
      const filledAt = "2026-04-02T00:00:00.000Z";
      const ctx = { ...world.ctx, files: env.FILES, now: () => new Date(filledAt) };
      const job = await reserveEddJob(ctx, world.connectionId);
      await uploadEddJob(ctx, job.id, { stream: body.stream(), length: body.size });
      const updatedDuringImport = "2026-04-02T00:00:01.000Z";
      if (concurrentUpdate && buyer) {
        await db
          .update(customers)
          .set({ country: "FR", updatedAt: updatedDuringImport })
          .where(eq(customers.id, buyer.id));
      }
      expect((await advanceEddJob(ctx, job.id)).counts).toEqual({ buyers: 1 });
      const filled = await profiles();
      expect(filled).toHaveLength(2);
      expect(filled.find(({ id }) => id === buyer?.id)).toEqual({
        ...buyer,
        name: "Renée Example",
        country: concurrentUpdate ? "FR" : "DE",
        updatedAt: concurrentUpdate ? updatedDuringImport : filledAt,
      });
      expect(filled.find(({ id }) => id === foreignBuyer?.id)).toEqual(foreignBuyer);
      expect((await stored(world.sellerId)).every((rows) => rows.length === 0)).toBe(true);
      await advanceEddJob(ctx, job.id);
      expect(await advanceEddJob(ctx, job.id)).toMatchObject({ status: "done" });

      const rerun = { ...ctx, now: () => new Date("2026-04-03T00:00:00.000Z") };
      const next = await reserveEddJob(rerun, world.connectionId);
      await uploadEddJob(rerun, next.id, { stream: body.stream(), length: body.size });
      const imported = await stored(world.sellerId);
      expect(imported[0]).toMatchObject([{ customerId: buyer?.id }]);
      expect((await advanceEddJob(rerun, next.id)).counts).toEqual({ buyers: 1 });
      expect(await profiles()).toEqual(filled);
      expect(await mappedProfile()).toEqual(mappedBefore);
      expect(await stored(world.sellerId)).toEqual(imported);
      await advanceEddJob(rerun, next.id);
      expect(await advanceEddJob(rerun, next.id)).toMatchObject({ status: "done" });
      expect(await profiles()).toEqual(filled);
      expect((await stored(world.sellerId))[0].map(({ id }) => id)).toEqual(
        imported[0].map(({ id }) => id),
      );
    },
  );

  it("resumes buyer provisioning after a lost D1 response and bounds each slice", async () => {
    const world = await seed();
    const ctx = { ...world.ctx, files: env.FILES };
    const job = await reserveEddJob(ctx, world.connectionId);
    const [blankBuyer] = await db
      .insert(customers)
      .values({
        sellerId: world.sellerId,
        email: "buyer-1@example.test",
        name: " ",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      })
      .returning();
    const { input } = saleSnapshot();
    const extraBuyers = Array.from({ length: 256 }, (_, index) => ({
      id: String(1000 + index),
      user_id: "0",
      email: `buyer-${index}@example.test`,
      name: index < 2 ? " \t\u00a0 " : "Example Buyer",
      created_on: "2019-04-05",
    }));
    input.customers.push(...extraBuyers);
    const body = new Blob([
      JSON.stringify({
        ...world.request,
        customers: [],
        provisionCustomers: [...extraBuyers.map(({ id }) => id), "9"],
        snapshot: JSON.stringify(input),
      }),
    ]);
    await uploadEddJob(ctx, job.id, { stream: body.stream(), length: body.size });

    const lost = meteredD1({ afterBatch: 1 });
    await expect(
      advanceEddJob({ ...ctx, d1: lost.d1, db: drizzle(lost.d1) }, job.id),
    ).rejects.toMatchObject({
      code: "buyer_provisioning_failed",
      status: 503,
    });
    expect((await statusOfEddJob(ctx, job.id)).counts).toEqual({});
    const buyers = () =>
      db
        .select()
        .from(customers)
        .where(eq(customers.sellerId, world.sellerId))
        .orderBy(customers.email);
    const committed = await buyers();
    expect(committed).toHaveLength(257);
    expect(committed.find(({ email }) => email === "buyer-0@example.test")?.name).toBeNull();
    expect(committed.find(({ email }) => email === "buyer-1@example.test")).toEqual(blankBuyer);
    expect(committed.some(({ email }) => email === "buyer@example.test")).toBe(false);
    const [initialLicenses, , committedRefs] = await stored(world.sellerId);
    expect(initialLicenses).toEqual([]);
    expect(committedRefs).toHaveLength(256);
    expect(
      committedRefs.every(({ kind, note }) => kind === eddCustomerRef && note === "2019-04-05"),
    ).toBe(true);

    expect((await advanceEddJob(ctx, job.id)).counts).toEqual({ buyers: 256 });
    expect(await buyers()).toEqual(committed);
    expect((await stored(world.sellerId))[2]).toEqual(committedRefs);
    expect((await advanceEddJob(ctx, job.id)).counts).toEqual({ buyers: 257 });
    expect((await stored(world.sellerId))[0]).toEqual([]);
    expect(await advanceEddJob(ctx, job.id)).toMatchObject({
      phase: "history",
      counts: { buyers: 257, entitlements: 1 },
    });
    expect(await advanceEddJob(ctx, job.id)).toMatchObject({
      status: "done",
      counts: { buyers: 257, entitlements: 1, history: 1 },
    });
    const [licenses, , , , payments] = await stored(world.sellerId);
    const canonical = (await buyers()).find(({ email }) => email === "buyer@example.test");
    expect(licenses[0]?.customerId).toBe(canonical?.id);
    expect(payments[0]?.customerId).toBe(canonical?.id);
  });

  it("retains one receipt and removes the snapshot after concurrent completion or lost cleanup", async () => {
    const world = await seed();
    const ctx = { ...world.ctx, files: env.FILES };
    const job = await reserveEddJob(ctx, world.connectionId);
    expect(job).toMatchObject({ status: "uploading", counts: {} });
    await expect(advanceEddJob(ctx, job.id)).rejects.toMatchObject({ status: 409 });
    expect(await uploadEddJob(ctx, job.id, jobFile(world))).toMatchObject({ status: "ready" });
    expect(await uploadEddJob(ctx, job.id, jobFile(world))).toMatchObject({ status: "ready" });

    const key = `edd-snapshots/${world.sellerId}/${world.connectionId}/${job.id}`;
    expect(await env.FILES.head(key)).not.toBeNull();
    let calls = 0;
    let release = () => {};
    const bothReached = new Promise<void>((resolve) => {
      release = resolve;
    });
    const racing = new Proxy(env.DB, {
      get(target, property) {
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (++calls === 2) release();
            await bothReached;
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const advance = () => advanceEddJob({ ...ctx, d1: racing }, job.id);
    await Promise.all([advance(), advance()]);
    expect(await statusOfEddJob(ctx, job.id)).toMatchObject({
      status: "ready",
      counts: { entitlements: 1 },
    });
    const files = new Proxy(env.FILES, {
      get(target, property) {
        if (property === "delete")
          return async () => {
            throw new Error("Lost cleanup");
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(advanceEddJob({ ...ctx, files }, job.id)).rejects.toThrow("Lost cleanup");
    expect(await env.FILES.head(key)).not.toBeNull();
    await sweepEddSnapshots(ctx, new Date(Date.parse(at) + 1));
    const completed = await statusOfEddJob(ctx, job.id);
    expect(completed).toMatchObject({ status: "done", counts: { entitlements: 1, history: 1 } });
    expect(await env.FILES.head(key)).toBeNull();
    expect(await advanceEddJob(ctx, job.id)).toEqual(completed);
    const [licenses, periods, , , payments] = await stored(world.sellerId);
    expect(licenses).toHaveLength(1);
    expect(licenses[0]?.paidUntil).toBe(endsAt);
    expect(periods).toHaveLength(1);
    expect(periods[0]?.paymentId).toBeNull();
    expect(payments).toHaveLength(1);
  });

  it("retries a committed entitlement from the persisted cursor after losing its response", async () => {
    const world = await seed();
    const ctx = { ...world.ctx, files: env.FILES };
    const job = await reserveEddJob(ctx, world.connectionId);
    await uploadEddJob(ctx, job.id, jobFile(world));
    const lost = meteredD1({ afterBatch: 1 });
    await expect(advanceEddJob({ ...ctx, d1: lost.d1 }, job.id)).rejects.toMatchObject({
      code: "write_failed",
      status: 503,
    });
    expect(await statusOfEddJob(ctx, job.id)).toMatchObject({ status: "ready", counts: {} });
    const [committed] = await stored(world.sellerId);
    expect(committed).toHaveLength(1);
    await advanceEddJob(ctx, job.id);
    expect(await advanceEddJob(ctx, job.id)).toMatchObject({
      status: "done",
      counts: { entitlements: 1, history: 1 },
    });
    expect((await stored(world.sellerId))[0]).toEqual(committed);
  });

  it("isolates the job and expires the exact snapshot while preserving an unrelated object", async () => {
    const world = await seed();
    const foreign = await seed();
    const ctx = { ...world.ctx, files: env.FILES };
    const job = await reserveEddJob(ctx, world.connectionId);
    await uploadEddJob(ctx, job.id, jobFile(world));
    const key = `edd-snapshots/${world.sellerId}/${world.connectionId}/${job.id}`;
    const other = `edd-snapshots/${world.sellerId}/${world.connectionId}/imp_other`;
    await env.FILES.put(other, "synthetic");
    await expect(advanceEddJob({ ...foreign.ctx, files: env.FILES }, job.id)).rejects.toMatchObject(
      { status: 404 },
    );
    expect(await env.FILES.head(key)).not.toBeNull();
    const expired = { ...ctx, now: () => new Date(job.expiresAt) };
    expect(await advanceEddJob(expired, job.id)).toMatchObject({ status: "expired", counts: {} });
    expect(await env.FILES.head(key)).toBeNull();
    expect(await (await env.FILES.get(other))?.text()).toBe("synthetic");
    expect((await stored(world.sellerId))[0]).toEqual([]);
  });

  it("sweeps abandoned jobs at the exact deadline without touching other namespaces", async () => {
    const world = await seed();
    const foreign = await seed();
    const ctx = { ...world.ctx, files: env.FILES };
    const job = await reserveEddJob(ctx, world.connectionId);
    await uploadEddJob(ctx, job.id, jobFile(world));
    const abandoned = await reserveEddJob(ctx, world.connectionId);
    const prefix = `edd-snapshots/${world.sellerId}/${world.connectionId}`;
    const key = `${prefix}/${job.id}`;
    const abandonedKey = `${prefix}/${abandoned.id}`;
    await env.FILES.put(abandonedKey, "synthetic upload before its D1 update");
    const otherSource = await world.otherStore();
    const later = {
      ...foreign.ctx,
      files: env.FILES,
      now: () => new Date(Date.parse(at) + 1),
    };
    const active = await reserveEddJob(later, foreign.connectionId);
    await uploadEddJob(later, active.id, jobFile(foreign));
    await db.insert(importRuns).values([
      {
        id: "imp_other_part",
        sellerId: world.sellerId,
        connectionId: world.connectionId,
        source: "edd",
        part: "catalog",
        status: "ready",
        startedAt: at,
      },
      {
        id: "imp_other_provider",
        sellerId: world.sellerId,
        connectionId: world.connectionId,
        source: "lemonsqueezy",
        part: "snapshot",
        status: "ready",
        startedAt: at,
      },
    ]);
    const protectedKeys = [
      `edd-snapshots/${foreign.sellerId}/${world.connectionId}/${job.id}`,
      `edd-snapshots/${world.sellerId}/${otherSource}/${job.id}`,
      `${prefix}/imp_other_job`,
      `${prefix}/imp_other_part`,
      `${prefix}/imp_other_provider`,
      `${key}/receipt.json`,
      `${world.sellerId}/${world.productId}/1.0.0/release.zip`,
    ];
    for (const other of protectedKeys) await env.FILES.put(other, "untouched");

    // The scheduled handler also polls Polar connections seeded by earlier tests.
    fakeProviders();
    const tick = async (time: number) => {
      vi.setSystemTime(time);
      await worker.scheduled({ cron: "*/10 * * * *", scheduledTime: time, noRetry() {} }, env);
    };
    const expiry = Date.parse(job.expiresAt);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await tick(expiry - 1);
      expect(await env.FILES.head(key)).not.toBeNull();
      expect(await env.FILES.head(abandonedKey)).not.toBeNull();
      await tick(expiry);
    } finally {
      vi.useRealTimers();
    }
    expect(await env.FILES.head(key)).toBeNull();
    expect(await env.FILES.head(abandonedKey)).toBeNull();
    expect(
      await db
        .select({ status: importRuns.status })
        .from(importRuns)
        .where(
          and(
            eq(importRuns.sellerId, world.sellerId),
            eq(importRuns.part, "snapshot"),
            eq(importRuns.source, "edd"),
          ),
        ),
    ).toEqual([{ status: "expired" }, { status: "expired" }]);
    const activeKey = `edd-snapshots/${foreign.sellerId}/${foreign.connectionId}/${active.id}`;
    expect(await env.FILES.head(activeKey)).not.toBeNull();
    for (const other of protectedKeys) {
      expect(await (await env.FILES.get(other))?.text()).toBe("untouched");
    }
  });

  it.each(["before", "after"] as const)(
    "cleans an abandoned PUT that commits %s the first sweep without an upload response",
    async (commit) => {
      const world = await seed();
      const ctx = { ...world.ctx, files: env.FILES };
      const job = await reserveEddJob(ctx, world.connectionId);
      const ref = { ...job, sellerId: world.sellerId, connectionId: world.connectionId };
      const key = `edd-snapshots/${ref.sellerId}/${ref.connectionId}/${ref.id}`;
      const expiry = Date.parse(job.expiresAt);
      let time = expiry - 1;
      const now = () => new Date(time);
      let signal = () => {};
      const entered = new Promise<void>((resolve) => {
        signal = resolve;
      });
      let proceed = () => {};
      const resume = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      const files = new Proxy(env.FILES, {
        get(target, property) {
          if (property === "put") {
            return async (key: string, bytes: ArrayBuffer, options: R2PutOptions) => {
              signal();
              await resume;
              await target.put(key, bytes, options);
              throw new Error("Synthetic lost PUT response");
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const upload = uploadEddJob({ ...ctx, files, now }, job.id, jobFile(world));
      const lost = expect(upload).rejects.toThrow("Synthetic lost PUT response");
      await entered;
      time = expiry;
      if (commit === "before") {
        proceed();
        await lost;
      }
      await sweepEddSnapshots(ctx, now());
      expect(await env.FILES.head(key)).toBeNull();
      if (commit === "after") {
        proceed();
        await lost;
        const object = await env.FILES.head(key);
        expect(object).not.toBeNull();
        await expect(
          readEddSnapshot({ ...ctx, now }, ref, {
            size: object?.size ?? 0,
            sha256: await sha256Hex(await new Response(jobFile(world).stream).text()),
          }),
        ).rejects.toMatchObject({ status: 404 });
      }
      expect(await statusOfEddJob({ ...ctx, now }, job.id)).toMatchObject({ status: "expired" });
      time += 1;
      await sweepEddSnapshots(ctx, now());
      expect(await env.FILES.head(key)).toBeNull();
      expect(await statusOfEddJob(ctx, job.id)).toMatchObject({ status: "expired", counts: {} });
    },
  );

  it("bounds the sweep and rotates jobs after failed deletes and lost D1 or R2 responses", async () => {
    const world = await seed();
    const jobs = Array.from({ length: 34 }, (_, index) => ({
      id: `imp_sweep_${String(index).padStart(2, "0")}`,
      sellerId: world.sellerId,
      connectionId: world.connectionId,
      part: "snapshot",
      source: "edd",
      status: "uploading",
      startedAt: at,
      updatedAt: at,
    }));
    for (let offset = 0; offset < jobs.length; offset += 10) {
      await db.insert(importRuns).values(jobs.slice(offset, offset + 10));
    }
    const keys = jobs.map(
      ({ id }) => `edd-snapshots/${world.sellerId}/${world.connectionId}/${id}`,
    );
    const [lostClaim, failedDelete, lostDelete, cleared] = keys;
    if (!lostClaim || !failedDelete || !lostDelete || !cleared) throw new Error("Missing jobs");
    for (const key of keys) await env.FILES.put(key, "synthetic");
    const files = new Proxy(env.FILES, {
      get(target, property) {
        if (property === "delete") {
          return async (key: string) => {
            if (key === failedDelete) throw new Error("Synthetic failed delete");
            await target.delete(key);
            if (key === lostDelete) throw new Error("Synthetic lost delete response");
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const deadline = new Date(Date.parse(at) + 24 * 60 * 60 * 1000);
    const fault = meteredD1({ loseFirstSnapshotClaim: true });
    const rows = () =>
      db
        .select({ id: importRuns.id, status: importRuns.status, finishedAt: importRuns.finishedAt })
        .from(importRuns)
        .where(eq(importRuns.sellerId, world.sellerId))
        .orderBy(importRuns.id);

    await sweepEddSnapshots({ db: drizzle(fault.d1), files }, deadline);
    const first = await rows();
    expect(first.map((row) => row.status)).toEqual([
      ...Array.from({ length: 32 }, () => "expired"),
      "uploading",
      "uploading",
    ]);
    expect(await env.FILES.head(lostClaim)).not.toBeNull();
    expect(await env.FILES.head(failedDelete)).not.toBeNull();
    expect(await env.FILES.head(lostDelete)).toBeNull();
    expect(await env.FILES.head(cleared)).toBeNull();
    await env.FILES.put(lostDelete, "synthetic late upload");

    const next = new Date(deadline.getTime() + 10 * 60 * 1000);
    await sweepEddSnapshots({ db, files: env.FILES }, next);
    expect(await rows()).toEqual(
      jobs.map(({ id }, index) => ({
        id,
        status: "expired",
        finishedAt: (index < 32 ? deadline : next).toISOString(),
      })),
    );
    for (const key of keys) expect(await env.FILES.head(key)).toBeNull();
  });
});

const eddJobsPath = "/v1/imports/edd/jobs";
const eddHistoryPath = (source: string) => `/v1/imports/edd/sources/${source}/jobs`;
const encode = (text: string) => Uint8Array.from(new TextEncoder().encode(text));

async function reserveThroughRest(world: World) {
  const result = await api(world.seller.admin, "POST", eddJobsPath, { source: world.connectionId });
  expect(result).toMatchObject({ status: 200, body: { status: "uploading", phase: null } });
  const id: string = result.body.id;
  return {
    id,
    path: `${eddJobsPath}/${id}`,
    object: `edd-snapshots/${world.sellerId}/${world.connectionId}/${id}`,
  };
}

function putSnapshot(
  key: string | null,
  path: string,
  bytes = new Uint8Array([0x7b, 0x7d]),
  headers: Record<string, string> = {},
) {
  return SELF.fetch(`${origin}${path}/snapshot`, {
    method: "PUT",
    headers: {
      ...(key === null ? {} : { Authorization: `Bearer ${key}` }),
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytes.length),
      ...headers,
    },
    body: new Blob([bytes]).stream(),
  });
}

describe("rule-18: EDD cutover catch-up", () => {
  async function fixture() {
    const world = await seed();
    const payload = saleSnapshot();
    const initial = historyRequest(world, payload);
    await world.write(initial);
    const [[license], [period], , , history] = await stored(world.sellerId);
    if (!license || !period || !history.length) throw new Error("Missing imported fixture");
    const request = {
      source: world.connectionId,
      brand: world.brandId,
      store_slug: "edd-fixture",
      source_license: "10",
      key,
      customer: world.customerId,
      product: world.productId,
      plan: world.planId,
      expected: {
        paid_until: endsAt,
        activation_limit: license.activationLimit,
        license_updated_at: license.updatedAt,
        period_created_at: period.createdAt,
        period_updated_at: period.updatedAt,
        observed_at: period.eddObservedAt,
        payment_covered_through: period.eddPaymentCoveredThrough,
      },
      observed: {
        paid_until: "2100-04-05T07:59:59.000Z",
        status: "active",
        at: "2026-05-02T00:00:00.000Z",
        payment_covered_through: "2026-05-01T00:00:00.000Z",
      },
    };
    const path = `/v1/imports/edd/licenses/${license.id}/catch-up`;
    return {
      world,
      payload,
      license,
      period,
      path,
      request,
      submit: (input: unknown = request) => api(world.seller.admin, "POST", path, input),
      state: () => stored(world.sellerId),
    };
  }

  it("keeps regular jobs replay-only and applies a concurrent opt-in exactly once", async () => {
    const f = await fixture();
    const { input } = f.payload;
    const [sourceLicense] = input.licenses;
    if (!sourceLicense) throw new Error("Missing source license");
    sourceLicense.expiration = String(Date.parse(f.request.observed.paid_until) / 1000);
    const native = await api(null, "POST", `/v1/products/${f.world.productId}/licenses/activate`, {
      key,
      site_url: "https://native.example.test",
    });
    expect(native).toMatchObject({ status: 200, body: { created: true } });
    const before = await f.state();
    const { admin } = f.world.seller;
    const job = await reserveThroughRest(f.world);
    expect(
      (
        await putSnapshot(
          admin,
          job.path,
          encode(JSON.stringify(historyRequest(f.world, f.payload))),
        )
      ).status,
    ).toBe(200);
    expect(await api(admin, "POST", `${job.path}/run`)).toMatchObject({
      status: 200,
      body: { phase: "history", counts: { entitlements: 1 } },
    });
    expect(await api(admin, "POST", `${job.path}/run`)).toMatchObject({
      status: 200,
      body: { status: "done" },
    });
    expect(await f.state()).toEqual(before);

    const results = await Promise.all([f.submit(), f.submit()]);
    expect(results.map(({ status }) => status)).toEqual([200, 200]);
    expect(results.map(({ body }) => body.outcome).sort()).toEqual(["applied", "replayed"]);
    expect(results.every(({ text }) => !text.includes(key))).toBe(true);
    const after = await f.state();
    const [[license], [period], ...other] = after;
    expect(license).toEqual({
      ...f.license,
      paidUntil: f.request.observed.paid_until,
      updatedAt: expect.any(String),
    });
    expect(period).toEqual({
      ...f.period,
      endsAt: f.request.observed.paid_until,
      updatedAt: license?.updatedAt,
      eddObservedAt: f.request.observed.at,
      eddPaymentCoveredThrough: f.request.observed.payment_covered_through,
    });
    expect(other).toEqual(before.slice(2));
    expect(await f.submit()).toMatchObject({ status: 200, body: { outcome: "replayed" } });
    expect(await f.state()).toEqual(after);
  });

  it("uses the proven coverage in shared settlement while keeping the payment record", async () => {
    const f = await fixture();
    expect((await f.submit()).status).toBe(200);
    const { id: licenseId, sellerId, customerId } = f.license;
    const [payment] = await db
      .insert(payments)
      .values({
        sellerId,
        licenseId,
        customerId,
        connectionId: f.world.connectionId,
        externalPaymentId: "synthetic-covered-ledger-payment",
        kind: "renewal",
        amount: 3000,
        currency: "USD",
        paidAt: f.request.observed.payment_covered_through,
      })
      .returning();
    await env.DB.batch(settle(env.DB, sql`${licenseId}`, "2026-05-03T00:00:00.000Z"));
    const [[license], periods, , , history] = await f.state();
    expect(license?.paidUntil).toBe(f.request.observed.paid_until);
    expect(periods.map(({ paymentId, endsAt }) => [paymentId, endsAt])).toEqual([
      [null, f.request.observed.paid_until],
    ]);
    expect(history).toContainEqual(payment);
  });

  it("rolls back the imported period when the license write fails, then accepts a retry", async () => {
    const f = await fixture();
    const before = await f.state();
    await env.DB.prepare(`CREATE TRIGGER reject_catch_up BEFORE UPDATE OF paid_until ON licenses
      WHEN NEW.source = 'edd' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`).run();
    try {
      expect((await f.submit()).status).toBe(500);
      expect(await f.state()).toEqual(before);
    } finally {
      await env.DB.prepare("DROP TRIGGER reject_catch_up").run();
    }
    expect(await f.submit()).toMatchObject({ status: 200, body: { outcome: "applied" } });
  });

  it("refuses an older observation and competing evidence for the same watermark", async () => {
    const f = await fixture();
    const alternate = {
      ...f.request,
      observed: { ...f.request.observed, paid_until: "2101-04-05T07:59:59.000Z" },
    };
    const results = await Promise.all([f.submit(), f.submit(alternate)]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    const after = await f.state();
    const [[license], [period]] = after;
    if (!license?.paidUntil || !period) throw new Error("Missing caught-up fixture");
    expect(period.endsAt).toBe(license.paidUntil);
    expect(period.eddObservedAt).toBe(f.request.observed.at);

    const expected = {
      ...f.request.expected,
      paid_until: license.paidUntil,
      license_updated_at: license.updatedAt,
      period_updated_at: period.updatedAt,
      observed_at: period.eddObservedAt,
      payment_covered_through: period.eddPaymentCoveredThrough,
    };
    for (const observedAt of ["2026-05-01T12:00:00.000Z", f.request.observed.at]) {
      expect(
        await f.submit({
          ...alternate,
          expected,
          observed: { ...alternate.observed, at: observedAt },
        }),
      ).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    }
    expect(await f.state()).toEqual(after);

    const nextObservation = {
      ...f.request.observed,
      paid_until: license.paidUntil,
      at: "2026-05-05T00:00:00.000Z",
      payment_covered_through: "2026-05-04T00:00:00.000Z",
    };
    expect(await f.submit({ ...f.request, expected, observed: nextObservation })).toMatchObject({
      status: 200,
      body: { outcome: "applied" },
    });
    const [[licenseAfter], [periodAfter]] = await f.state();
    expect(licenseAfter?.paidUntil).toBe(license.paidUntil);
    expect(periodAfter).toMatchObject({
      endsAt: license.paidUntil,
      eddObservedAt: nextObservation.at,
      eddPaymentCoveredThrough: nextObservation.payment_covered_through,
    });
  });

  it("requires an admin and the exact seller, source, key and mapped entitlement", async () => {
    const f = await fixture();
    const before = await f.state();
    expect((await api(null, "POST", f.path, f.request)).status).toBe(401);
    expect((await api(f.world.seller.read, "POST", f.path, f.request)).status).toBe(403);
    const foreign = await seedSeller();
    expect((await api(foreign.admin, "POST", f.path, f.request)).status).toBe(409);
    expect((await f.submit({})).status).toBe(400);
    expect(
      (
        await f.submit({
          ...f.request,
          observed: { ...f.request.observed, payment_covered_through: "2026-05-03T00:00:00.000Z" },
        })
      ).status,
    ).toBe(400);
    const otherSource = await f.world.otherStore();
    for (const changed of [
      { source: otherSource, store_slug: "other-edd-fixture" },
      { source_license: "11" },
      { key: key.toLowerCase() },
      { customer: "cus_old_mapping" },
      { product: "prd_old_mapping" },
      { plan: "pln_old_mapping" },
    ]) {
      expect((await f.submit({ ...f.request, ...changed })).status).toBe(409);
    }
    expect(await f.state()).toEqual(before);

    const [mappedBuyer] = await db
      .insert(customers)
      .values({ sellerId: f.world.sellerId, email: "remapped@example.test" })
      .returning();
    if (!mappedBuyer) throw new Error("Missing remapped buyer");
    await db
      .update(licenses)
      .set({ customerId: mappedBuyer.id })
      .where(eq(licenses.id, f.license.id));
    const remapped = await f.state();
    expect((await f.submit()).status).toBe(409);
    expect(await f.state()).toEqual(remapped);
  });

  it.each(["disabled", "previously enabled", "another period", "open checkout", "native payment"])(
    "leaves all state intact when it encounters %s",
    async (conflict) => {
      const f = await fixture();
      const { id: licenseId, sellerId, planId, customerId } = f.license;
      if (conflict === "disabled" || conflict === "previously enabled") {
        const state =
          conflict === "disabled"
            ? { disabledAt: at, disabledReason: "manual" as const }
            : { enabledAt: at };
        await db
          .update(licenses)
          .set({ ...state, updatedAt: f.license.updatedAt })
          .where(eq(licenses.id, licenseId));
      } else if (conflict === "another period") {
        await db.insert(licensePeriods).values({ sellerId, licenseId, startsAt: at, endsAt });
      } else if (conflict === "open checkout") {
        await db.insert(checkouts).values({
          sellerId,
          brandId: f.world.brandId,
          connectionId: f.world.connectionId,
          licenseId,
          planId,
          kind: "renewal",
          amount: 3000,
          currency: "USD",
        });
      } else {
        await db.insert(payments).values({
          sellerId,
          customerId,
          licenseId,
          connectionId: f.world.connectionId,
          externalPaymentId: "synthetic-concurrent-payment",
          kind: "renewal",
          amount: 3000,
          currency: "USD",
          paidAt: at,
        });
      }
      const before = await f.state();
      expect(await f.submit()).toMatchObject({
        status: 409,
        body: { error: { code: "conflict" } },
      });
      expect(await f.state()).toEqual(before);
    },
  );
});

describe("rule-18: EDD activation reconciliation", () => {
  const observedAt = "2026-05-17T00:00:00.000Z";
  const conflict = { status: 409, body: { error: { code: "conflict" } } };

  async function fixture() {
    const world = await seed();
    await world.write();
    const before = await stored(world.sellerId);
    const [[license]] = before;
    if (!license) throw new Error("Missing fixture license");
    const request = {
      source: world.connectionId,
      brand: world.brandId,
      store_slug: "edd-fixture",
      source_license: "10",
      product: world.productId,
      expected: null as { id: string; updated_at: string; deactivated_at: string | null } | null,
      observed: {
        site_url: "https://www.synthetic.example.com/Site/",
        active: true,
        at: observedAt,
      },
    };
    const path = (sourceSite = "3") =>
      `/v1/imports/edd/licenses/${license.id}/activations/${sourceSite}/reconcile`;
    return {
      world,
      license,
      before,
      request,
      path,
      submit: (input: unknown = request, sourceSite?: string) =>
        api(world.seller.admin, "POST", path(sourceSite), input),
      state: () => stored(world.sellerId),
    };
  }

  it.each([
    {
      active: true,
      url: "https://www.synthetic.example.com/Site/",
      normalized: "synthetic.example.com/Site",
      kind: "production",
    },
    {
      active: false,
      url: "localhost:8080/test/",
      normalized: "localhost:8080/test",
      kind: "local",
    },
  ])(
    "inserts and replays one exact source row with active=$active",
    async ({ active, url, normalized, kind }) => {
      const f = await fixture();
      const updated = snapshot().input;
      updated.activations.push({
        id: "3",
        license_id: "10",
        site_name: url,
        activated: active ? "1" : "0",
        is_local: "0",
      });
      expect(
        await f.world.write({ ...f.world.request, snapshot: JSON.stringify(updated) }),
      ).toMatchObject({
        licenses: [{ outcome: "replayed", licenseId: f.license.id }],
      });
      expect(await f.state()).toEqual(f.before);

      const request = { ...f.request, observed: { ...f.request.observed, site_url: url, active } };
      const results = await Promise.all([f.submit(request), f.submit(request)]);
      expect(results.map(({ status }) => status)).toEqual([200, 200]);
      expect(results.map(({ body }) => body.outcome).sort()).toEqual(["applied", "replayed"]);
      const after = await f.state();
      expect(after[2]).toHaveLength(f.before[2].length + 1);
      expect(after).toEqual([
        ...f.before.slice(0, 2),
        expect.arrayContaining([
          ...f.before[2],
          expect.objectContaining({
            kind: "edd-activation-observation",
            sellerId: f.world.sellerId,
            connectionId: f.world.connectionId,
            note: expect.stringMatching(/^[0-9a-f]{64}$/),
          }),
        ]),
        [
          ...f.before[3],
          {
            id: expect.stringMatching(/^act_/),
            sellerId: f.world.sellerId,
            licenseId: f.license.id,
            productId: f.world.productId,
            instanceId: "edd-3",
            kind,
            siteUrl: url,
            siteUrlNormalized: normalized,
            fingerprintHash: null,
            reportedEnvironment: null,
            firstSeenAt: observedAt,
            lastSeenAt: observedAt,
            createdAt: observedAt,
            updatedAt: observedAt,
            deactivatedAt: active ? null : observedAt,
          },
        ],
        ...f.before.slice(4),
      ]);
      expect(await f.submit(request)).toMatchObject({ status: 200, body: { outcome: "replayed" } });
      expect(await f.state()).toEqual(after);
    },
  );

  it.each([
    { sourceSite: "1", active: false },
    { sourceSite: "2", active: true },
  ])(
    "changes only the exact historical edd-$sourceSite row to active=$active",
    async ({ sourceSite, active }) => {
      const f = await fixture();
      const prior = f.before[3].find((row) => row.instanceId === `edd-${sourceSite}`);
      if (!prior) throw new Error("Missing fixture activation");
      const request = {
        ...f.request,
        expected: {
          id: prior.id,
          updated_at: prior.updatedAt,
          deactivated_at: prior.deactivatedAt,
        },
        observed: { ...f.request.observed, site_url: `http://${prior.siteUrlNormalized}`, active },
      };
      expect(await f.submit(request, sourceSite)).toMatchObject({
        status: 200,
        body: { outcome: "applied" },
      });
      const after = await f.state();
      expect(after[2]).toHaveLength(f.before[2].length + 1);
      expect(after).toEqual([
        ...f.before.slice(0, 2),
        expect.arrayContaining([
          ...f.before[2],
          expect.objectContaining({
            kind: "edd-activation-observation",
            sellerId: f.world.sellerId,
            connectionId: f.world.connectionId,
            note: expect.stringMatching(/^[0-9a-f]{64}$/),
          }),
        ]),
        f.before[3].map((row) =>
          row.id === prior.id
            ? {
                ...row,
                siteUrl: request.observed.site_url,
                lastSeenAt: observedAt,
                updatedAt: observedAt,
                deactivatedAt: active ? null : observedAt,
              }
            : row,
        ),
        ...f.before.slice(4),
      ]);
      expect(await f.submit(request, sourceSite)).toMatchObject({
        status: 200,
        body: { outcome: "replayed" },
      });
      expect(await f.state()).toEqual(after);
    },
  );

  it("refuses changed URL or prior evidence masquerading as a replay", async () => {
    const f = await fixture();
    expect(await f.submit()).toMatchObject({ status: 200, body: { outcome: "applied" } });
    const inserted = await f.state();
    const otherUrl = "http://synthetic.example.com/Site";
    expect(
      await f.submit({ ...f.request, observed: { ...f.request.observed, site_url: otherUrl } }),
    ).toMatchObject(conflict);
    expect(await f.state()).toEqual(inserted);

    const prior = f.before[3].find((row) => row.instanceId === "edd-2");
    if (!prior) throw new Error("Missing fixture activation");
    const request = {
      ...f.request,
      expected: { id: prior.id, updated_at: prior.updatedAt, deactivated_at: prior.deactivatedAt },
      observed: { ...f.request.observed, site_url: prior.siteUrl },
    };
    expect(await f.submit(request, "2")).toMatchObject({
      status: 200,
      body: { outcome: "applied" },
    });
    const changed = await f.state();
    expect(
      await f.submit(
        { ...request, expected: { ...request.expected, updated_at: "2026-05-16T00:00:00.000Z" } },
        "2",
      ),
    ).toMatchObject(conflict);
    expect(await f.state()).toEqual(changed);
    expect(await f.submit(request, "2")).toMatchObject({
      status: 200,
      body: { outcome: "replayed" },
    });
  });

  it("refuses stale evidence and an intervening write without touching any row", async () => {
    const f = await fixture();
    const [prior] = f.before[3];
    if (!prior) throw new Error("Missing fixture activation");
    const request = {
      ...f.request,
      expected: { id: prior.id, updated_at: prior.updatedAt, deactivated_at: prior.deactivatedAt },
      observed: { site_url: prior.siteUrl, active: false, at: observedAt },
    };
    expect(await f.submit({ ...f.request, observed: { ...f.request.observed, at } })).toMatchObject(
      conflict,
    );
    expect(
      await f.submit({ ...request, observed: { ...request.observed, at } }, "1"),
    ).toMatchObject(conflict);
    expect(await f.state()).toEqual(f.before);
    await db
      .update(activations)
      .set({ updatedAt: "2026-05-18T00:00:00.000Z" })
      .where(eq(activations.id, prior.id));
    const changed = await f.state();
    expect(await f.submit(request, "1")).toMatchObject(conflict);
    expect(await f.state()).toEqual(changed);
  });

  it("refuses a changed instance identity and another active row for the normalized URL", async () => {
    const f = await fixture();
    const [active, inactive] = f.before[3];
    if (!active || !inactive) throw new Error("Missing fixture activations");
    expect(await f.submit(f.request, "1")).toMatchObject(conflict);
    for (const desired of [true, false]) {
      const observed = {
        ...f.request.observed,
        site_url: `http://${active.siteUrlNormalized}`,
        active: desired,
      };
      expect(await f.submit({ ...f.request, observed })).toMatchObject(conflict);
    }
    expect(
      await f.submit(
        {
          ...f.request,
          expected: {
            id: inactive.id,
            updated_at: inactive.updatedAt,
            deactivated_at: inactive.deactivatedAt,
          },
        },
        "2",
      ),
    ).toMatchObject(conflict);
    expect(await f.state()).toEqual(f.before);
  });

  it("requires the exact registered source, license and product under an admin key", async () => {
    const f = await fixture();
    const foreign = await seedSeller();
    expect(await api(foreign.admin, "POST", f.path(), f.request)).toMatchObject(conflict);
    expect(await api(f.world.seller.read, "POST", f.path(), f.request)).toMatchObject({
      status: 403,
    });
    const otherSource = await f.world.otherStore();
    for (const difference of [
      { source: otherSource, store_slug: "other-edd-fixture" },
      { brand: "brd_other" },
      { store_slug: "other-slug" },
      { source_license: "11" },
      { product: "prd_other" },
    ]) {
      expect(await f.submit({ ...f.request, ...difference })).toMatchObject(conflict);
    }
    expect(await f.state()).toEqual(f.before);
    await db.insert(externalRefs).values({
      sellerId: f.world.sellerId,
      connectionId: f.world.connectionId,
      kind: "edd-license",
      externalId: "11",
      targetId: f.license.id,
    });
    const ambiguous = await f.state();
    expect(await f.submit()).toMatchObject(conflict);
    expect(await f.state()).toEqual(ambiguous);
  });

  it("commits only one of two distinct source IDs claimed for the same active site", async () => {
    const f = await fixture();
    const requests = ["3", "4"];
    const results = await Promise.all(requests.map((id) => f.submit(f.request, id)));
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = requests.find((_, i) => results[i]?.status === 200);
    const loser = requests.find((_, i) => results[i]?.status === 409);
    const after = await f.state();
    const added = after[3].slice(f.before[3].length);
    expect(added).toMatchObject([{ instanceId: `edd-${winner}`, deactivatedAt: null }]);
    expect(await f.submit(f.request, winner)).toMatchObject({
      status: 200,
      body: { outcome: "replayed" },
    });
    expect(await f.submit(f.request, loser)).toMatchObject(conflict);
    expect(await f.state()).toEqual(after);
  });

  it("rejects missing, unsafe and future observations at the REST boundary", async () => {
    const f = await fixture();
    for (const request of [
      {},
      {
        ...f.request,
        observed: { ...f.request.observed, site_url: "https://example.test/?private=value" },
      },
      { ...f.request, observed: { ...f.request.observed, at: "2099-01-01T00:00:00.000Z" } },
    ]) {
      expect(await f.submit(request)).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_input" } },
      });
    }
    expect(await f.state()).toEqual(f.before);
  });
});

describe("EDD import registry boundary", () => {
  it("lists jobs reserved by the CLI operation for dashboard owners and support", async () => {
    const world = await seed();
    const job = await reserveThroughRest(world);
    const expected = {
      jobs: [
        {
          id: job.id,
          status: "uploading",
          counts: {},
          startedAt: expect.any(String),
          finishedAt: null,
        },
      ],
    };
    for (const role of ["owner", "support"] as const) {
      const user = await seedDashboardUser(role);
      await env.DB.prepare("UPDATE seller_users SET seller_id = ? WHERE id = ?")
        .bind(world.sellerId, user.membershipId)
        .run();
      const cookie = await signIn({ ...user, sellerId: world.sellerId });
      const response = await dashboard("/app/ops/imports.edd.listJobs", {
        cookie,
        body: { source: world.connectionId },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expected);
    }
    expect(
      await callTool(world.seller.read, "imports_edd_listJobs", { source: world.connectionId }),
    ).toMatchObject({ isError: false, data: expected });
  });

  it("pages persisted jobs within the seller and source even after snapshot cleanup", async () => {
    const polar = await seedPolarWorld();
    const world = await seed(polar);
    const foreign = await seed();
    const otherSource = await world.otherStore();
    const newer = "2026-04-02T00:00:00.000Z";
    const expiredAt = "2026-04-03T00:00:00.000Z";
    const snapshotRun = {
      sellerId: world.sellerId,
      connectionId: world.connectionId,
      source: "edd",
      part: "snapshot",
      status: "expired",
      startedAt: newer,
      finishedAt: expiredAt,
      counts: { entitlements: 2 },
      report: { private: "synthetic-report" },
    };
    await db.insert(importRuns).values([
      { ...snapshotRun, id: "imp_historya" },
      { ...snapshotRun, id: "imp_historyz" },
      { ...snapshotRun, id: "imp_historyolder", startedAt: at },
      { ...snapshotRun, id: "imp_historyother", connectionId: otherSource },
      { ...snapshotRun, id: "imp_historyforeign", sellerId: foreign.sellerId },
      { ...snapshotRun, id: "imp_historyotherpart", part: "licenses" },
    ]);
    const path = eddHistoryPath(world.connectionId);
    const read = (query = "") => api(world.seller.read, "GET", path + query);
    const expiredJob = {
      status: "expired",
      counts: { entitlements: 2 },
      startedAt: newer,
      finishedAt: expiredAt,
    };
    expect(await read("?limit=1")).toMatchObject({
      status: 200,
      body: { jobs: [{ id: "imp_historyz", ...expiredJob }] },
    });
    const page = await read("?before=imp_historyz");
    expect(page.status).toBe(200);
    expect(page.body).toEqual({
      jobs: [
        { id: "imp_historya", ...expiredJob },
        { id: "imp_historyolder", ...expiredJob, startedAt: at },
      ],
    });
    for (const id of ["imp_historyother", "imp_historyforeign", "imp_historyotherpart"]) {
      expect(await read(`?before=${id}`)).toMatchObject({ status: 200, body: { jobs: [] } });
    }
    expect(await read("?limit=201")).toMatchObject({
      status: 400,
      body: { error: { code: "invalid_input" } },
    });
    expect(await api(foreign.seller.read, "GET", path)).toMatchObject({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect(await api(world.seller.read, "GET", eddHistoryPath(foreign.connectionId))).toMatchObject(
      { status: 404, body: { error: { code: "not_found" } } },
    );
    expect(await api(world.seller.read, "GET", eddHistoryPath(polar.connection))).toMatchObject({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    expect(await read("?before=imp_historyolder")).toMatchObject({
      status: 200,
      body: { jobs: [] },
    });
  });

  it("plans without writes and provisions only selected buyers on the job seller", async () => {
    const world = await seed();
    const foreign = await seedSeller();
    const [foreignBuyer, existingBuyer] = await db
      .insert(customers)
      .values([
        { sellerId: foreign.sellerId, email: "buyer@example.test", name: "Foreign Buyer" },
        {
          sellerId: world.sellerId,
          email: "subscriber@example.test",
          name: "Existing Buyer",
          country: "DE",
          createdAt: at,
          updatedAt: at,
        },
      ])
      .returning();
    const payload = saleSnapshot();
    const { input } = payload;
    const [first, second] = input.customers;
    if (!first || !second || !input.licenses[0])
      throw new Error("Missing fixture buyer or license");
    first.email = " Buyer@Example.TEST ";
    first.name = " \tRenée Example\u00a0 ";
    first.created_on = "2019-12-31";
    second.email = "SUBSCRIBER@example.test";
    second.created_on = null;
    input.licenses.push({
      ...input.licenses[0],
      id: "20",
      license_key: anotherKey,
      customer_id: "10",
      payment_id: null,
    });
    const job = await reserveThroughRest(world);
    const { admin } = world.seller;
    const body = encode(
      JSON.stringify({
        ...historyRequest(world, payload),
        customers: [],
        provisionCustomers: ["9", "10"],
      }),
    );
    expect((await putSnapshot(admin, job.path, body)).status).toBe(200);

    const buyerRows = () => db.select().from(customers).orderBy(customers.id);
    const before = await buyerRows();
    const ready = await db.select().from(importRuns).where(eq(importRuns.id, job.id));
    const plan = await api(admin, "GET", `${job.path}/plan`);
    expect(plan).toMatchObject({
      status: 200,
      body: { counts: { licenses: 2, historicalSales: 1 }, issues: {} },
    });
    expect(JSON.stringify(plan.body)).not.toMatch(
      /example\.test|Renée Example|Existing Buyer|cus_/i,
    );
    expect(await buyerRows()).toEqual(before);
    expect(await db.select().from(importRuns).where(eq(importRuns.id, job.id))).toEqual(ready);
    expect((await stored(world.sellerId)).every((rows) => rows.length === 0)).toBe(true);

    expect(await api(admin, "POST", `${job.path}/run`)).toMatchObject({
      status: 200,
      body: { phase: "entitlements", counts: { buyers: 2 } },
    });
    expect((await stored(world.sellerId))[0]).toEqual([]);
    expect(await api(admin, "POST", `${job.path}/run`)).toMatchObject({
      status: 200,
      body: { phase: "history" },
    });
    expect(await api(admin, "POST", `${job.path}/run`)).toMatchObject({
      status: 200,
      body: { status: "done" },
    });

    const rows = await buyerRows();
    expect(rows).toHaveLength(before.length + 1);
    expect(rows.find(({ id }) => id === existingBuyer?.id)).toEqual(existingBuyer);
    expect(rows.find(({ id }) => id === foreignBuyer?.id)).toEqual(foreignBuyer);
    const created = rows.find(
      ({ email, sellerId }) => email === "buyer@example.test" && sellerId === world.sellerId,
    );
    expect(created).toMatchObject({
      email: "buyer@example.test",
      name: "Renée Example",
      country: null,
      createdAt: ready[0]?.startedAt,
      updatedAt: ready[0]?.startedAt,
    });
    if (!created || !existingBuyer || !foreignBuyer) throw new Error("Missing buyer profiles");
    for (const [buyer, date] of [
      [created, "2019-12-31"],
      [existingBuyer, null],
    ] as const) {
      expect(await api(admin, "GET", `/v1/customers/${buyer.id}`)).toMatchObject({
        status: 200,
        body: { edd_created_on: date, created_at: buyer.createdAt },
      });
    }
    expect(await api(foreign.admin, "GET", `/v1/customers/${foreignBuyer.id}`)).toMatchObject({
      status: 200,
      body: { edd_created_on: null },
    });
    const [licenses, , , , payments] = await stored(world.sellerId);
    expect(
      licenses.map(({ customerId, externalLicenseId }) => [externalLicenseId, customerId]).sort(),
    ).toEqual([
      ["10", created?.id],
      ["20", existingBuyer?.id],
    ]);
    expect(payments).toMatchObject([{ customerId: created?.id }]);
    expect(
      await db.select().from(customerAccounts).where(eq(customerAccounts.sellerId, world.sellerId)),
    ).toEqual([]);
    expect(await db.select().from(emails).where(eq(emails.sellerId, world.sellerId))).toEqual([]);
    expect(await db.select().from(checkouts).where(eq(checkouts.sellerId, world.sellerId))).toEqual(
      [],
    );
  });

  it.each([false, "2023-02-29", "0000-00-00", "0000-01-01"])(
    "refuses a snapshot with an invalid registration date (%j)",
    async (date) => {
      const world = await seed();
      const { input } = snapshot();
      const job = await reserveThroughRest(world);
      const body = encode(
        JSON.stringify({
          provisionCustomers: ["9"],
          snapshot: JSON.stringify({
            ...input,
            customers: input.customers.map((row) => ({ ...row, created_on: date })),
          }),
        }),
      );
      expect((await putSnapshot(world.seller.admin, job.path, body)).status).toBe(200);
      for (const [method, route] of [
        ["GET", "plan"],
        ["POST", "run"],
      ] as const) {
        expect(await api(world.seller.admin, method, `${job.path}/${route}`)).toMatchObject({
          body: { error: { code: "invalid_input" } },
        });
      }
      expect((await stored(world.sellerId))[2]).toEqual([]);
      expect(
        await db
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.sellerId, world.sellerId)),
      ).toEqual([{ id: world.customerId }]);
    },
  );

  it("keeps dated explicit mappings read-only and rejects a foreign target", async () => {
    const world = await seed();
    const foreign = await seed();
    const { input } = snapshot();
    const [buyer] = input.customers;
    if (!buyer) throw new Error("Missing fixture buyer");
    buyer.created_on = "2019-12-31";
    const [before] = await db.select().from(customers).where(eq(customers.id, world.customerId));
    for (const customerId of [world.customerId, foreign.customerId]) {
      const job = await reserveThroughRest(world);
      const body = encode(
        JSON.stringify({
          customers: [{ sourceCustomerId: "9", customerId }],
          snapshot: JSON.stringify(input),
        }),
      );
      expect((await putSnapshot(world.seller.admin, job.path, body)).status).toBe(200);
      const receipt = await api(world.seller.admin, "POST", `${job.path}/run`);
      expect(receipt).toMatchObject(
        customerId === world.customerId
          ? { status: 200 }
          : { status: 422, body: { error: { code: "invalid_input" } } },
      );
    }
    expect(await db.select().from(customers).where(eq(customers.id, world.customerId))).toEqual([
      before,
    ]);
    expect((await stored(world.sellerId))[2]).toEqual([]);
  });

  it.each([
    { code: "missing_source_customer", selection: ["10", "999"] },
    { code: "invalid_email", selection: ["9"], firstEmail: " " },
    { code: "invalid_email", selection: ["9"], firstEmail: "broken@example" },
    { code: "duplicate_email", selection: ["9"], otherEmail: " BUYER@example.test " },
    { code: "duplicate_email", selection: ["10"], otherEmail: " BUYER@example.test " },
    { code: "duplicate_buyer_selection", selection: ["9", "9"] },
    { code: "buyer_mapping_overlap", selection: ["9"], mappedSource: "9" },
    {
      code: "buyer_mapping_overlap",
      selection: ["9"],
      mappedSource: "10",
      firstEmail: "mapped@example.test",
    },
  ])(
    "refuses $code before any buyer or entitlement write for $selection",
    async ({ code, selection, firstEmail, otherEmail, mappedSource }) => {
      const world = await seed();
      const { input } = snapshot();
      const [first, second] = input.customers;
      if (!first || !second) throw new Error("Missing fixture buyers");
      first.email = firstEmail ?? first.email;
      second.email = otherEmail ?? second.email;
      const job = await reserveThroughRest(world);
      const { admin } = world.seller;
      const request = {
        ...world.request,
        snapshot: JSON.stringify(input),
        customers: mappedSource
          ? [{ sourceCustomerId: mappedSource, customerId: world.customerId }]
          : [],
        provisionCustomers: selection,
      };
      expect((await putSnapshot(admin, job.path, encode(JSON.stringify(request)))).status).toBe(
        200,
      );
      const before = await db
        .select()
        .from(customers)
        .where(eq(customers.sellerId, world.sellerId));
      for (const [method, operation] of [
        ["GET", "plan"],
        ["POST", "run"],
      ] as const) {
        const result = await api(admin, method, `${job.path}/${operation}`);
        expect(result).toMatchObject({ status: 422, body: { error: { code } } });
        expect(JSON.stringify(result.body)).not.toMatch(/example\.test|cus_/i);
      }
      expect((await api(admin, "GET", job.path)).body.counts).toEqual({});
      expect(
        await db.select().from(customers).where(eq(customers.sellerId, world.sellerId)),
      ).toEqual(before);
      expect((await stored(world.sellerId)).every((rows) => rows.length === 0)).toBe(true);
    },
  );

  it.each(["plan", "run"] as const)(
    "rejects a later oversized entitlement through %s before writing any rows",
    async (action) => {
      const world = await seed();
      const job = await reserveThroughRest(world);
      const { input, license } = snapshot();
      input.licenses.push({ ...license, id: "20", license_key: anotherKey, cart_index: "1" });
      input.activations = Array.from({ length: 1021 }, (_, index) => ({
        id: String(index + 1),
        license_id: "20",
        site_name: `https://synthetic.example.test/${index}`,
        activated: "1",
        is_local: "0",
      }));
      const body = encode(JSON.stringify({ ...world.request, snapshot: JSON.stringify(input) }));
      expect((await putSnapshot(world.seller.admin, job.path, body)).status).toBe(200);

      const result = await api(
        world.seller.admin,
        action === "plan" ? "GET" : "POST",
        `${job.path}/${action}`,
      );
      expect(result).toMatchObject({ status: 422, body: { error: { code: "slice_item_limit" } } });
      expect((await stored(world.sellerId)).map((table) => table.length)).toEqual([
        0, 0, 0, 0, 0, 0,
      ]);
      expect((await api(world.seller.admin, "GET", job.path)).body).toMatchObject({
        status: "ready",
        counts: {},
      });
    },
  );

  it("refuses unauthenticated, read-key and foreign jobs and hides upload from direct MCP calls", async () => {
    const world = await seed();
    const foreign = await seedSeller();
    const job = await reserveThroughRest(world);
    for (const [key, status] of [
      [null, 401],
      [world.seller.read, 403],
      [foreign.admin, 404],
    ] as const) {
      expect((await api(key, "POST", eddJobsPath, { source: world.connectionId })).status).toBe(
        status,
      );
      expect((await api(key, "GET", job.path)).status).toBe(status);
      expect((await api(key, "GET", `${job.path}/plan`)).status).toBe(status);
      expect((await api(key, "POST", `${job.path}/run`)).status).toBe(status);
      expect((await putSnapshot(key, job.path)).status).toBe(status);
    }
    expect(
      (await mcp(null, "tools/call", { name: "imports_edd_status", arguments: { job: job.id } }))
        .status,
    ).toBe(401);
    for (const action of ["status", "plan", "run"]) {
      const name = `imports_edd_${action}`;
      expect(await callTool(world.seller.read, name, { job: job.id })).toMatchObject({
        isError: true,
        data: { error: { code: "forbidden" } },
      });
      expect(await callTool(foreign.admin, name, { job: job.id })).toMatchObject({
        isError: true,
        data: { error: { code: "not_found" } },
      });
    }
    expect(
      await callTool(world.seller.admin, "imports_edd_upload", {
        job: job.id,
        content_base64: btoa("{}"),
      }),
    ).toMatchObject({ isError: true, data: { error: { code: "unknown_tool" } } });
    expect(await env.FILES.head(job.object)).toBeNull();
    expect((await api(world.seller.admin, "GET", job.path)).body.status).toBe("uploading");
    expect((await stored(world.sellerId)).map((rows) => rows.length)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("rejects invalid byte framing and keeps malformed envelope fields private", async () => {
    const world = await seed();
    const job = await reserveThroughRest(world);
    const key = world.seller.admin;
    const ascii = encode("{}");
    for (const [bytes, headers, status, message] of [
      [ascii, { "Content-Length": "1" }, 400, "The body does not match its Content-Length"],
      [ascii, { "Content-Length": "3" }, 400, "The body does not match its Content-Length"],
      [ascii, { "Content-Length": "10485761" }, 413, "The EDD snapshot exceeds the upload limit"],
      [
        ascii,
        { "Content-Encoding": "gzip" },
        400,
        "Send the EDD snapshot without content encoding",
      ],
      [new Uint8Array([0xc3, 0x28]), {}, 400, "The EDD snapshot is not valid UTF-8"],
      [new Uint8Array(), {}, 400, "Send a nonempty EDD snapshot"],
    ] as const) {
      const response = await putSnapshot(key, job.path, bytes, headers);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { message } });
      expect(await env.FILES.head(job.object)).toBeNull();
    }
    expect((await api(key, "POST", `${job.path}/run`)).status).toBe(409);
    const malformed = encode('{"synthetic-private@example.test":"fixture"}');
    expect((await putSnapshot(key, job.path, malformed)).status).toBe(200);
    expect(await api(key, "GET", `${job.path}/plan`)).toMatchObject({
      status: 400,
      body: { error: { code: "invalid_input", message: "Invalid EDD snapshot envelope" } },
    });
    expect(await callTool(key, "imports_edd_run", { job: job.id })).toMatchObject({
      isError: true,
      data: { error: { code: "invalid_input", message: "The EDD import could not advance" } },
    });
    expect((await api(key, "GET", job.path)).body).toMatchObject({
      status: "ready",
      phase: "entitlements",
      counts: {},
    });
    expect((await stored(world.sellerId)).map((rows) => rows.length)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("resumes across SDK and MCP with one shared payment and unchanged paid windows and holds", async () => {
    const polar = await seedPolarWorld();
    const world = await seed(polar);
    const provider = fakeProviders();
    const job = await reserveThroughRest(world);
    const key = world.seller.admin;
    const other = await reserveThroughRest(world);
    const payload = saleSnapshot(true);
    const { connectionId: _, ...envelope } = historyRequest(world, payload, true);
    const upload = encode(JSON.stringify(envelope));
    expect((await putSnapshot(key, other.path, upload)).status).toBe(200);
    const client = createClient({
      baseUrl: origin,
      key,
      fetch: (url, init) => {
        expect(new URL(url).search).toBe("");
        return SELF.fetch(url, init);
      },
    });
    const params = { job: job.id, snapshot: "private-fixture", mappings: ["private-fixture"] };
    const first = await client.call("imports.edd.upload", params, {
      body: upload,
      length: upload.length,
    });
    expect(Object.keys(first).sort()).toEqual(["counts", "expiresAt", "id", "phase", "status"]);
    expect(first).toMatchObject({ status: "ready", phase: "entitlements", counts: {} });
    expect(
      await client.call(
        "imports.edd.upload",
        { job: job.id },
        { body: upload, length: upload.length },
      ),
    ).toEqual(first);
    const changed = encode(`${JSON.stringify(envelope)} `);
    const changedResult = await putSnapshot(key, job.path, changed);
    expect(changedResult.status).toBe(409);
    expect(await changedResult.json()).toMatchObject({ error: { code: "snapshot_changed" } });

    const plan = await client.call("imports.edd.plan", { job: job.id });
    expect(plan).toEqual({
      counts: { licenses: 2, activations: payload.input.activations.length, historicalSales: 1 },
      issues: expect.any(Object),
      billingIssues: expect.any(Object),
      historySkipped: { test_order: 2 },
    });
    expect(await callTool(key, "imports_edd_plan", { job: job.id })).toMatchObject({
      isError: false,
      data: plan,
    });
    expect(await client.call("imports.edd.status", { job: job.id })).toEqual(first);
    expect((await stored(world.sellerId)).map((rows) => rows.length)).toEqual([0, 0, 0, 0, 0, 0]);

    const interrupted = createClient({
      baseUrl: origin,
      key,
      fetch: async (url, init) => {
        const response = await SELF.fetch(url, init);
        expect(response.ok).toBe(true);
        await response.arrayBuffer();
        throw new Error("Synthetic response loss");
      },
    });
    await expect(interrupted.call("imports.edd.run", { job: job.id })).rejects.toThrow(
      "Synthetic response loss",
    );
    const partial = await client.call("imports.edd.status", { job: job.id });
    expect(partial).toMatchObject({
      status: "ready",
      phase: "history",
      counts: { entitlements: 2 },
    });
    expect((await stored(world.sellerId))[4]).toEqual([]);
    const [finished, concurrent] = await Promise.all([
      callTool(key, "imports_edd_run", {
        job: job.id,
        cursor: { phase: "entitlements", offset: 0 },
      }),
      client.call("imports.edd.run", { job: job.id }),
    ]);
    expect(finished).toMatchObject({
      isError: false,
      data: { status: "done", phase: null, counts: { entitlements: 2, history: 1 } },
    });
    expect(concurrent).toEqual(finished.data);
    expect(await client.call("imports.edd.run", { job: job.id })).toEqual(finished.data);
    expect(await env.FILES.head(job.object)).toBeNull();
    expect(await env.FILES.head(other.object)).not.toBeNull();
    expect(
      (await client.call("imports.edd.listJobs", { source: world.connectionId })).jobs,
    ).toContainEqual({
      id: job.id,
      status: "done",
      counts: { entitlements: 2, history: 1, "history:skipped:test_order": 2 },
      startedAt: expect.any(String),
      finishedAt: expect.any(String),
    });
    const [licenses, periods, refs, , payments] = await stored(world.sellerId);
    expect(licenses.map((row) => row.paidUntil)).toEqual([endsAt, endsAt]);
    expect(periods).toMatchObject([
      { paymentId: null, endsAt },
      { paymentId: null, endsAt },
    ]);
    expect(payments).toMatchObject([{ amount: 2000, licenseId: null }]);
    expect(refs.filter(({ kind }) => kind === "edd-order-license")).toHaveLength(2);
    const license = licenses[0]!;
    await db.insert(checkouts).values({
      sellerId: world.sellerId,
      brandId: world.brandId,
      connectionId: polar.connection,
      customerId: world.customerId,
      licenseId: license.id,
      planId: world.planId,
      kind: "renewal",
      externalCheckoutId: "pchk_edd_api_fixture",
      status: "open",
      amount: 4900,
      currency: "USD",
      url: "https://checkout.example.test/edd-api-fixture",
      expiresAt: endsAt,
    });
    const session = await api(key, "POST", `/v1/customers/${world.customerId}/sessions`);
    const account = await api(session.body.token, "GET", `/v1/account?brand=${world.brandId}`);
    expect(account.body.licenses).toMatchObject([
      { renewable: false, paid_until: endsAt },
      { renewable: false, paid_until: endsAt },
    ]);
    for (const [token, path] of [
      [key, `/v1/licenses/${license.id}/renewal-checkout`],
      [session.body.token, `/v1/account/licenses/${license.id}/renew`],
    ]) {
      expect(await api(token, "POST", path)).toMatchObject({
        status: 409,
        body: { error: { code: "not_renewable" } },
      });
    }
    expect(provider.calls).toEqual([]);
  });

  it("returns effective expiry without mutating on reads, then deletes only the expired job object", async () => {
    const world = await seed();
    const key = world.seller.admin;
    const job = await reserveThroughRest(world);
    const other = await reserveThroughRest(world);
    expect((await putSnapshot(key, job.path)).status).toBe(200);
    expect((await putSnapshot(key, other.path)).status).toBe(200);
    await db.update(importRuns).set({ startedAt: at }).where(eq(importRuns.id, job.id));
    expect((await api(key, "GET", job.path)).body).toMatchObject({
      status: "expired",
      phase: null,
    });
    expect((await api(key, "GET", `${job.path}/plan`)).status).toBe(404);
    expect(await env.FILES.head(job.object)).not.toBeNull();
    const readRow = await db.select().from(importRuns).where(eq(importRuns.id, job.id));
    expect(readRow[0]?.status).toBe("ready");
    expect((await api(key, "POST", `${job.path}/run`)).body).toMatchObject({
      status: "expired",
      phase: null,
      counts: {},
    });
    expect((await putSnapshot(key, job.path)).status).toBe(409);
    expect(await env.FILES.head(job.object)).toBeNull();
    expect(await env.FILES.head(other.object)).not.toBeNull();
    expect((await stored(world.sellerId)).map((rows) => rows.length)).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

it("preserves import progress over bounded upload, preflight, run and expiry sequences", async () => {
  const world = await seed();
  const key = world.seller.admin;
  const bytes = encode(JSON.stringify(historyRequest(world, saleSnapshot())));
  const result = await explore(async () => {
    const job = await reserveThroughRest(world);
    const receipts = [
      { status: "uploading", phase: null, counts: {} },
      { status: "ready", phase: "entitlements", counts: {} },
      { status: "ready", phase: "history", counts: { entitlements: 1 } },
      { status: "done", phase: null, counts: { entitlements: 1, history: 1 } },
    ] as const;
    let step = 0;
    let expired = false;
    let hasObject = false;
    let matches = true;
    let immutable = true;
    const compare = async () => {
      const actual = (await api(key, "GET", job.path)).body;
      const expected = receipts[step]!;
      matches &&= actual.status === (expired ? "expired" : expected.status);
      matches &&= actual.phase === (expired ? null : expected.phase);
      matches &&= (actual.counts.entitlements ?? 0) === (step >= 2 ? 1 : 0);
      matches &&= (actual.counts.history ?? 0) === (step === 3 ? 1 : 0);
      matches &&= Boolean(await env.FILES.head(job.object)) === hasObject;
    };
    return {
      steps: {
        "upload the same file": async () => {
          const response = await putSnapshot(key, job.path, bytes);
          if (expired || step === 3) {
            expect(response.status).toBe(409);
            hasObject = false;
          } else {
            expect(response.status).toBe(200);
            step = Math.max(step, 1);
            hasObject = true;
          }
          await compare();
        },
        "upload different bytes": async () => {
          if (!hasObject || expired) return;
          const response = await putSnapshot(key, job.path);
          immutable &&= response.status === 409;
          immutable &&=
            (await (await env.FILES.get(job.object))?.text()) === new TextDecoder().decode(bytes);
          await compare();
        },
        "read preflight": async () => {
          const plan = await api(key, "GET", `${job.path}/plan`);
          const hasReadySnapshot = step === 1 || step === 2;
          expect(plan.status).toBe(expired ? 404 : hasReadySnapshot ? 200 : 409);
          await compare();
        },
        "run from saved progress": async () => {
          const response = await api(key, "POST", `${job.path}/run`);
          expect(response.status).toBe(!expired && step === 0 ? 409 : 200);
          if (!expired && step > 0) step = Math.min(step + 1, 3);
          if (expired || step === 3) hasObject = false;
          await compare();
        },
        "reach the deadline": async () => {
          if (step === 3) return;
          expired = true;
          await db.update(importRuns).set({ startedAt: at }).where(eq(importRuns.id, job.id));
          await compare();
        },
      },
      checks: {
        "saved progress, expiry and exact cleanup agree": () => matches,
        "an uploaded file is immutable": () => immutable,
      },
      fingerprint: () => JSON.stringify([step, expired, hasObject]),
    };
  }, 4);
  expect(result).toEqual({ ok: true, states: 9, paths: 41 });
  const [licenses, periods, , , payments] = await stored(world.sellerId);
  expect([licenses.length, periods.length, payments.length]).toEqual([1, 1, 1]);
});
