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
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  const [license] = input.licenses;
  if (!license) throw new Error("Missing fixture license");
  license.expiration = String(Date.parse(endsAt) / 1000);
  return { input, license };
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
