import { env, SELF } from "cloudflare:test";
import {
  activations,
  checkouts,
  connections,
  customers,
  externalRefs,
  licensePeriods,
  licenses,
  payments,
  planGrants,
  subscriptions,
} from "@ownkey/core/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settle } from "../../../packages/core/src/licenses/ledger";
import { eddSourceFields } from "../../../packages/core/src/providers/edd/connection";
import { parseEddExport } from "../../../packages/core/src/providers/edd/source";
import { writeEddImportForSeller } from "../../../packages/core/src/providers/edd/write";
import fixture from "../../../packages/core/test/fixtures/edd/source-v1.json";
import { api, type Seller, seedCatalog, seedSeller, upload } from "./helpers";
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

describe("EDD historical sales writer", () => {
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

  it("leaves both orders for review when a transaction ID appears on two live sales", async () => {
    const world = await seed();
    const payload = saleSnapshot();
    payload.input.orders[2]!.mode = "live";
    payload.input.transactions[1]!.transaction_id = payload.input.transactions[0]!.transaction_id;
    expect(await world.write(historyRequest(world, payload))).toMatchObject({
      historicalPayments: [
        { orderIndex: 1, outcome: "skipped", code: "reused_transaction_id" },
        testOrders[1],
        { orderIndex: 3, outcome: "skipped", code: "reused_transaction_id" },
      ],
    });
    expect((await stored(world.sellerId))[4]).toEqual([]);
  });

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

  it("leaves the paid window, access and both renewal holds intact through later ledger settlement and import replay", async () => {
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
    for (const [token, path] of [
      [world.seller.admin, `/v1/licenses/${license.id}/renewal-checkout`],
      [String(session.body.token), `/v1/account/licenses/${license.id}/renew`],
    ] as const) {
      expect(await api(token, "POST", path)).toMatchObject({
        status: 409,
        body: { error: { code: "not_renewable" } },
      });
    }
    expect(providers.calls).toEqual([]);
    expect(
      await db
        .select()
        .from(checkouts)
        .where(and(eq(checkouts.sellerId, world.sellerId), eq(checkouts.licenseId, license.id))),
    ).toEqual([]);
  });
});
