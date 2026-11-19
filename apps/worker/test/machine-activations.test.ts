import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { api, type Json } from "./helpers";
import { activations, seedLicense, seedWorld, type World } from "./lemonsqueezy";

let world: World;
beforeAll(async () => {
  world = await seedWorld();
});

const path = (action: string, product = world.product.id) =>
  `/v1/products/${product}/licenses/${action}`;
const machinePath = (action: string, product = world.product.id) =>
  path(`machines/${action}`, product);
const machine = (action: string, key: string, input: Record<string, string>, product?: string) =>
  api(null, "POST", machinePath(action, product), { key, ...input });
const site = (action: string, key: string, input: Record<string, string>, product?: string) =>
  api(null, "POST", path(action, product), { key, ...input });

function machineRow(license: string, instance: string) {
  return env.DB.prepare("SELECT * FROM activations WHERE license_id = ? AND instance_id = ?")
    .bind(license, instance)
    .first<Json>();
}

describe("rule-01: a machine keeps its instance_id", () => {
  it("looks up and releases by either identifier, requires both to match, and reuses its row", async () => {
    const license = await seedLicense(world, { limit: 1 });
    const fingerprint = "Opaque Device Identifier";
    const first = await machine("activate", license.key, { fingerprint });
    expect(first.status).toBe(200);
    const { instance_id } = first.body;
    const activation = { instance_id, kind: "machine" };
    expect(first.body).toEqual({ ...activation, created: true });
    expect((await machine("activate", license.key, { fingerprint })).body).toEqual({
      ...activation,
      created: false,
    });
    for (const target of [{ instance_id }, { fingerprint }, { instance_id, fingerprint }]) {
      expect((await machine("validate", license.key, target)).body).toMatchObject({
        valid: true,
        status: "valid",
        activation,
      });
    }
    const mismatch = { instance_id, fingerprint: fingerprint.toLowerCase() };
    expect((await machine("validate", license.key, mismatch)).body.activation).toBeNull();
    expect((await machine("deactivate", license.key, mismatch)).body).toEqual({
      deactivated: false,
    });
    expect((await machine("deactivate", license.key, { instance_id })).body).toEqual({
      deactivated: true,
    });
    expect((await machine("deactivate", license.key, { fingerprint })).body).toEqual({
      deactivated: false,
    });
    expect((await machine("validate", license.key, { fingerprint })).body.activation).toBeNull();
    expect((await machine("activate", license.key, { fingerprint })).body).toEqual(first.body);
    expect(await activations(license.id)).toHaveLength(1);
    expect((await machine("deactivate", license.key, { fingerprint })).body).toEqual({
      deactivated: true,
    });
  });

  it("has separate identity and occupancy per license and granted product", async () => {
    const other = await api(world.seller.admin, "POST", "/v1/products", {
      brand: world.product.brand_id,
      slug: "machine-grant",
      name: "Second product",
      kind: "app",
    });
    expect(other.status).toBe(200);
    const bundle = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Machine bundle",
      kind: "bundle",
      activation_limit: 1,
      interval: "year",
    });
    expect(bundle.status).toBe(200);
    expect(
      (
        await api(world.seller.admin, "PUT", `/v1/plans/${bundle.body.id}/grants`, {
          products: [world.product.id, other.body.id],
        })
      ).status,
    ).toBe(200);
    const first = await seedLicense(world, { plan: bundle.body });
    const second = await seedLicense(world, { plan: bundle.body });
    const fingerprint = "same-fingerprint";
    const targets = [
      [first, world.product.id],
      [first, other.body.id],
      [second, world.product.id],
    ] as const;
    const rows = [];
    for (const [license, product] of targets) {
      const res = await machine("activate", license.key, { fingerprint }, product);
      expect(res.status).toBe(200);
      rows.push(await machineRow(license.id, res.body.instance_id));
    }
    expect(rows.map((row) => row.fingerprint_hash)).toEqual(
      Array(3).fill(expect.stringMatching(/^[a-f0-9]{64}$/)),
    );
    expect(new Set(rows.map((row) => row.fingerprint_hash)).size).toBe(3);
    expect(new Set(rows.map((row) => row.instance_id)).size).toBe(3);
    const instance_id = rows[0].instance_id;
    expect((await machine("validate", second.key, { instance_id })).body.activation).toBeNull();
    expect((await machine("deactivate", first.key, { instance_id }, other.body.id)).body).toEqual({
      deactivated: false,
    });
  });
});

describe("rule-02: machine and site activations share the last slot", () => {
  it("gives one winner to concurrent sites and machines, including a reactivation", async () => {
    const license = await seedLicense(world, { limit: 1 });
    const fingerprint = "returning";
    const prior = await machine("activate", license.key, { fingerprint });
    expect(prior.status).toBe(200);
    expect((await machine("deactivate", license.key, { fingerprint })).body.deactivated).toBe(true);

    const contenders = await Promise.all([
      site("activate", license.key, { site_url: "https://last-slot.example.com" }),
      machine("activate", license.key, { fingerprint }),
      machine("activate", license.key, { fingerprint: "new" }),
    ] as const);
    expect(contenders.map((res) => res.status).sort()).toEqual([200, 409, 409]);
    const active = (await activations(license.id)).filter((row) => row.deactivated_at === null);
    expect(active).toHaveLength(1);
    expect(active[0].instance_id).toBe(
      contenders.find((res) => res.status === 200)?.body.instance_id,
    );
    if (contenders[1].status === 200) expect(contenders[1].body).toEqual(prior.body);
  });

  it("concurrent repeats create one active row and share its instance ID", async () => {
    const license = await seedLicense(world, { limit: 1 });
    const requests = await Promise.all(
      Array.from({ length: 8 }, () => machine("activate", license.key, { fingerprint: "repeat" })),
    );
    expect(requests.map(({ status }) => status)).toEqual(Array(8).fill(200));
    expect(requests.filter(({ body }) => body.created)).toHaveLength(1);
    expect(new Set(requests.map(({ body }) => body.instance_id)).size).toBe(1);
    expect(await activations(license.id)).toHaveLength(1);
  });

  it("keeps local and staging capacity separate when exemption is on", async () => {
    for (const siteExemption of [true, false]) {
      const license = await seedLicense(world, { limit: 1, freeSites: 2, siteExemption });
      expect((await machine("activate", license.key, { fingerprint: "with-sites" })).status).toBe(
        200,
      );
      for (const url of ["localhost", "https://staging.example.com"]) {
        expect((await site("activate", license.key, { site_url: url })).status).toBe(
          siteExemption ? 200 : 409,
        );
      }
      expect((await site("activate", license.key, { site_url: "second.test" })).status).toBe(409);
      expect(
        (await site("activate", license.key, { site_url: "https://paid.example.com" })).status,
      ).toBe(409);
    }
  });
});

describe("machine licensing boundaries", () => {
  it("shares disabled, expired and lifetime-download access with site activation", async () => {
    const fingerprint = "license-state";
    const disabled = await seedLicense(world, { disabled: true });
    const expiredAt = "2020-01-01T00:00:00.000Z";
    const expired = await seedLicense(world, { paidUntil: expiredAt });
    for (const [license, status] of [
      [disabled, "disabled"],
      [expired, "expired"],
    ]) {
      const denied = await machine("activate", license.key, { fingerprint });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe(`license_${status}`);
      const validated = await machine("validate", license.key, { fingerprint });
      expect(validated.body).toMatchObject({ valid: false, status, activation: null });
    }
    const lifetimePlan = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Lifetime downloads",
      downloads: "lifetime",
      activation_limit: 1,
      interval: null,
    });
    expect(lifetimePlan.status).toBe(200);
    const lifetime = await seedLicense(world, { plan: lifetimePlan.body, paidUntil: expiredAt });
    const activated = await machine("activate", lifetime.key, { fingerprint });
    expect(activated.status).toBe(200);
    expect((await machine("validate", lifetime.key, { fingerprint })).body).toMatchObject({
      valid: false,
      status: "expired",
      activation: { instance_id: activated.body.instance_id, kind: "machine" },
    });
  });

  it("preserves old site and signed-in views and never touches another activation kind", async () => {
    const license = await seedLicense(world, { limit: 2 });
    const site_url = "https://www.mixed.example.com/";
    const liveSite = await site("activate", license.key, { site_url });
    expect(liveSite.status).toBe(200);
    const candidate = await machine("activate", license.key, { fingerprint: site_url });
    expect(candidate.status).toBe(200);
    const { instance_id } = candidate.body;
    const before = await machineRow(license.id, instance_id);
    const attempts = { instance_id, site_url: before.site_url_normalized };
    for (const target of [attempts, { site_url: attempts.site_url }]) {
      expect((await site("validate", license.key, target)).body.activation).toBeNull();
      expect((await site("deactivate", license.key, target)).body).toEqual({ deactivated: false });
    }
    const legacy = await site("activate", license.key, { site_url: "http://mixed.example.com" });
    expect(legacy.body).toEqual({ ...liveSite.body, created: false });
    const siteTarget = { instance_id: liveSite.body.instance_id };
    const originalSite = await machineRow(license.id, siteTarget.instance_id);
    expect((await machine("validate", license.key, siteTarget)).body.activation).toBeNull();
    expect((await machine("deactivate", license.key, siteTarget)).body).toEqual({
      deactivated: false,
    });
    expect(await machineRow(license.id, siteTarget.instance_id)).toEqual(originalSite);
    const listed = await api(world.seller.read, "GET", `/v1/licenses/${license.id}/activations`);
    expect(listed.body.activations.map((row: Json) => row.instance_id)).toEqual([
      siteTarget.instance_id,
    ]);
    expect(
      (await api(world.seller.admin, "POST", `/v1/activations/${before.id}/deactivate`)).status,
    ).toBe(404);

    const customer = await env.DB.prepare("SELECT customer_id FROM licenses WHERE id = ?")
      .bind(license.id)
      .first<string>("customer_id");
    const session = await api(world.seller.admin, "POST", `/v1/customers/${customer}/sessions`);
    expect(session.status).toBe(200);
    const account = await api(
      session.body.token,
      "GET",
      `/v1/account?brand=${world.product.brand_id}`,
    );
    expect(account.status).toBe(200);
    expect(account.body.licenses[0].sites).toEqual([
      {
        id: originalSite.id,
        kind: "production",
        product_id: world.product.id,
        site_url,
        first_seen_at: originalSite.first_seen_at,
        last_seen_at: originalSite.last_seen_at,
      },
    ]);
    expect(
      (await api(session.body.token, "POST", `/v1/account/activations/${before.id}/deactivate`))
        .status,
    ).toBe(404);
    expect(await machineRow(license.id, instance_id)).toEqual(before);
  });

  it("accepts field maxima, rejects missing or oversized targets, and keeps key admission opaque", async () => {
    const key = "K".repeat(200);
    const license = await seedLicense(world, { key, limit: 1 });
    const fingerprint = "é".repeat(500);
    expect((await machine("activate", key.toLowerCase(), { fingerprint })).status).toBe(200);
    const instance_id = "I".repeat(100);
    expect((await machine("validate", key, { instance_id })).body.activation).toBeNull();
    const unknown = {
      valid: false,
      status: "not_found",
      paid_until: null,
      activation_limit: null,
      activation: null,
    };
    expect((await machine("validate", key, { fingerprint }, "x".repeat(80))).body).toEqual(unknown);
    const other = await seedWorld();
    const providerLicense = await seedLicense(other, { key: "SYNTHETIC-PROVIDER-KEY" });
    await env.DB.prepare("UPDATE licenses SET source = 'lemonsqueezy' WHERE id = ?")
      .bind(providerLicense.id)
      .run();
    for (const [wrongKey, product] of [
      ["unknown", world.product.id],
      [providerLicense.key, world.product.id],
      [key, other.product.id],
    ]) {
      expect((await machine("validate", wrongKey, { fingerprint }, product)).body).toEqual(unknown);
      for (const action of ["activate", "deactivate"]) {
        const res = await machine(action, wrongKey, { fingerprint }, product);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe("license_not_found");
      }
    }
    for (const [action, badKey, target, product] of [
      ["activate", key, { fingerprint: "a".repeat(501) }, world.product.id],
      ["activate", `${key}K`, { fingerprint }, world.product.id],
      ["activate", key, { fingerprint }, "x".repeat(81)],
      ["validate", key, { instance_id: "i".repeat(101) }, world.product.id],
      ["validate", key, {}, world.product.id],
      ["deactivate", key, {}, world.product.id],
    ] as const) {
      const res = await machine(action, badKey, target, product);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("invalid_input");
    }
    expect(await activations(license.id)).toHaveLength(1);
  });

  it("shares the normalized key rate limit with site operations", async () => {
    const key = "SYNTHETIC-SHARED-RATE-LIMIT";
    const requests = await Promise.all(Array.from({ length: 60 }, () => site("validate", key, {})));
    expect(requests.map(({ status }) => status)).toEqual(Array(60).fill(200));
    const res = await machine("validate", ` ${key.toLowerCase()} `, { fingerprint: "rate-limit" });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("rate_limited");
  });

  it("rolls back a failed D1 write and retries without losing the slot", async () => {
    const license = await seedLicense(world, { limit: 1 });
    const fingerprint = "retry-after-write-failure";
    await env.DB.prepare(
      "CREATE TRIGGER machine_write_failure AFTER INSERT ON activations WHEN NEW.kind = 'machine' BEGIN SELECT RAISE(FAIL, 'synthetic write failure'); END",
    ).run();
    try {
      const failed = await machine("activate", license.key, { fingerprint });
      expect(failed.status).toBe(500);
      expect(failed.body.error.code).toBe("internal");
      expect(await activations(license.id)).toEqual([]);
    } finally {
      await env.DB.prepare("DROP TRIGGER machine_write_failure").run();
    }
    const retry = await machine("activate", license.key, { fingerprint });
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ instance_id: expect.any(String), kind: "machine", created: true });
    expect((await machine("activate", license.key, { fingerprint })).body).toEqual({
      ...retry.body,
      created: false,
    });
    expect(await activations(license.id)).toHaveLength(1);
  });
});
