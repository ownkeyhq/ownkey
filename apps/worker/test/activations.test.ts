import { env, SELF } from "cloudflare:test";
import { activate as activateSite } from "@ownkey/core";
import { drizzle } from "drizzle-orm/d1";
import { beforeAll, describe, expect, it } from "vitest";
import { licenseForProduct } from "../../../packages/core/src/licenses/access";
import { api, type Json, origin } from "./helpers";
import { activations, seedLicense, seedWorld, type World } from "./lemonsqueezy";

let world: World;
beforeAll(async () => {
  world = await seedWorld();
});

const activate = (key: string, site_url: string, extra: Json = {}) =>
  api(null, "POST", `/v1/products/${world.product.id}/licenses/activate`, {
    key,
    site_url,
    ...extra,
  });
const deactivate = (key: string, target: Json) =>
  api(null, "POST", `/v1/products/${world.product.id}/licenses/deactivate`, { key, ...target });
const validate = (key: string, target: Json = {}) =>
  api(null, "POST", `/v1/products/${world.product.id}/licenses/validate`, { key, ...target });

async function wp(action: string, body: Json) {
  const res = await SELF.fetch(`${origin}/wp/v1/${world.product.id}/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

describe("Lemon instance IDs", () => {
  const firstId = "lemon-legacy-primary";
  const secondId = "lemon-legacy-extra";
  const site = "https://lemon-reactivation.example.com";

  async function legacySite(ids: string[]) {
    const license = await seedLicense(world, { key: crypto.randomUUID(), limit: 1 });
    await env.DB.prepare("UPDATE licenses SET source = 'lemonsqueezy' WHERE id = ?")
      .bind(license.id)
      .run();
    expect((await activate(license.key, site)).status).toBe(200);
    await env.DB.prepare("UPDATE activations SET instance_id = ? WHERE license_id = ?")
      .bind(firstId, license.id)
      .run();
    for (const id of ids) {
      await env.DB.prepare(`INSERT INTO lemon_instance_ids
        (id, seller_id, license_id, instance_id, activation_id)
        SELECT 'lai_' || ?, seller_id, license_id, ?, id FROM activations WHERE license_id = ?`)
        .bind(crypto.randomUUID(), id, license.id)
        .run();
    }
    return license;
  }

  it("keeps the original site ID usable during a partial backfill", async () => {
    const { key } = await legacySite([secondId]);
    expect((await wp("deactivate", { license: key, instance_id: secondId })).body).toEqual({
      success: true,
    });
    expect((await validate(key, { instance_id: secondId })).body.activation).toBeNull();
    expect((await validate(key, { instance_id: firstId })).body.activation).toMatchObject({
      instance_id: firstId,
    });
  });

  it("does not revive a retired Lemon ID when its site is reactivated", async () => {
    const { id, key } = await legacySite([firstId, secondId]);
    for (const instance_id of [firstId, secondId]) {
      expect((await wp("deactivate", { license: key, instance_id })).body).toEqual({
        success: true,
      });
    }
    expect((await validate(key, { site_url: site })).body.activation).toBeNull();

    const reactivated = await activate(key, site);
    expect(reactivated.status).toBe(200);
    expect(reactivated.body.created).toBe(true);
    const instance_id = reactivated.body.instance_id;
    expect([firstId, secondId]).not.toContain(instance_id);
    for (const retired of [firstId, secondId]) {
      expect((await wp("deactivate", { license: key, instance_id: retired })).body).toEqual({
        success: true,
      });
      expect((await validate(key, { instance_id: retired })).body.activation).toBeNull();
    }
    expect((await validate(key, { instance_id })).body.activation).toMatchObject({ instance_id });
    expect(await activations(id)).toHaveLength(1);
  });

  it("reuses the original Lemon ID after a site URL deactivation", async () => {
    const { key } = await legacySite([firstId]);
    expect((await deactivate(key, { site_url: site })).body).toEqual({ deactivated: true });
    expect((await activate(key, site)).body).toMatchObject({ instance_id: firstId, created: true });
    expect((await validate(key, { instance_id: firstId })).body.activation).toMatchObject({
      instance_id: firstId,
    });
  });

  it("returns the current site ID if the last Lemon ID is released during activation", async () => {
    const { key } = await legacySite([firstId, secondId]);
    expect((await deactivate(key, { instance_id: firstId })).body).toEqual({ deactivated: true });
    const license = await licenseForProduct(
      drizzle(env.DB),
      {
        id: world.product.id,
        sellerId: world.seller.sellerId,
        name: world.product.name,
      },
      key,
      new Date(),
    );
    if (!license) throw new Error("Missing test license");

    function barrier() {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { wait, release };
    }

    const siteRead = barrier();
    const resume = barrier();
    let paused = false;
    const database = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (query: string) => {
            const prepared = target.prepare(query);
            if (paused || !query.includes("last_seen_at FROM activations")) return prepared;
            paused = true;
            return {
              bind: (...values: unknown[]) => ({
                first: async () => {
                  const row = await prepared.bind(...values).first();
                  siteRead.release();
                  await resume.wait;
                  return row;
                },
              }),
            };
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const repeat = activateSite(database, license, world.product.id, site, null, new Date());
    await Promise.race([
      siteRead.wait,
      repeat.then(() => {
        throw new Error("The activation did not pause after reading the site");
      }),
    ]);
    let reopened: Json;
    try {
      expect((await deactivate(key, { instance_id: secondId })).body).toEqual({
        deactivated: true,
      });
      reopened = (await activate(key, site)).body;
    } finally {
      resume.release();
    }
    expect(await repeat).toMatchObject({
      ok: true,
      activation: { instanceId: reopened.instance_id },
    });
    expect(
      (await validate(key, { instance_id: reopened.instance_id })).body.activation,
    ).toMatchObject({ instance_id: reopened.instance_id });
  });
});

describe("rule-01: the same site again returns the same instance_id and takes no slot", () => {
  it("answers a repeat with the first instance_id, however the URL is written", async () => {
    const license = await seedLicense(world, { limit: 1 });
    const first = await activate(license.key, "https://www.shop.example.com/");
    expect(first.status).toBe(200);
    expect(first.body.created).toBe(true);
    const again = await activate(license.key, "http://shop.example.com");
    expect(again.body).toEqual({ ...first.body, created: false });
    expect(await activations(license.id)).toHaveLength(1);
  });

  it("keeps the stored site's kind when a repeat uses a www alias", async () => {
    const license = await seedLicense(world, { limit: 1, freeSites: 1 });
    const first = await activate(license.key, "https://playground.wordpress.net");
    expect(first.status).toBe(200);
    expect(first.body.kind).toBe("staging");
    expect((await activate(license.key, "https://example.com")).status).toBe(200);
    const alias = await activate(license.key, "https://www.playground.wordpress.net");
    expect(alias.body).toEqual({ ...first.body, created: false });
    expect((await activations(license.id)).filter((row) => row.kind === "production")).toHaveLength(
      1,
    );
  });

  it("reactivates a deactivated site's old row", async () => {
    const license = await seedLicense(world, { limit: 1 });
    const first = await activate(license.key, "https://a.example.com");
    const off = await deactivate(license.key, { instance_id: first.body.instance_id });
    expect(off.body).toEqual({ deactivated: true });
    const back = await activate(license.key, "https://a.example.com");
    expect(back.body.instance_id).toBe(first.body.instance_id);
    const rows = await activations(license.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].deactivated_at).toBeNull();
  });

  it("matches the key case-insensitively and without spaces", async () => {
    await seedLicense(world, { key: "5d3c8e2a-1b4f-4c6d-9e8f-0a1b2c3d4e6f" });
    const res = await activate(" 5D3C8E2A-1B4F-4C6D-9E8F-0A1B2C3D4E6F ", "https://b.example.com");
    expect(res.status).toBe(200);
  });
});

describe("rule-02: two concurrent requests for the last slot, exactly one succeeds", () => {
  it("lets exactly limit of N concurrent new sites in", async () => {
    const license = await seedLicense(world, { limit: 3 });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => activate(license.key, `https://site${i}.example.com`)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 409)).toHaveLength(9);
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe("activation_limit");
    const active = (await activations(license.id)).filter((a: Json) => a.deactivated_at === null);
    expect(active).toHaveLength(3);
  });

  it("gives concurrent repeats of one new site one row and one instance_id", async () => {
    const license = await seedLicense(world, { limit: 5 });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => activate(license.key, "https://same.example.com")),
    );
    expect(new Set(results.map((r) => r.body.instance_id)).size).toBe(1);
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await activations(license.id)).toHaveLength(1);
  });

  it("counts only active production sites, and skips the count for an unlimited license", async () => {
    const license = await seedLicense(world, { limit: 1 });
    const prod = await activate(license.key, "https://one.example.com");
    await deactivate(license.key, { instance_id: prod.body.instance_id });
    expect((await activate(license.key, "https://two.example.com")).status).toBe(200);
    expect((await activate(license.key, "http://localhost:8080")).status).toBe(200);
    expect((await activate(license.key, "https://three.example.com")).status).toBe(409);

    const unlimited = await seedLicense(world, { plan: world.agency, limit: null });
    const many = await Promise.all(
      Array.from({ length: 15 }, (_, i) => activate(unlimited.key, `https://u${i}.example.com`)),
    );
    expect(many.every((r) => r.status === 200)).toBe(true);
  });
});

describe("rule-03: local and staging sites take no slot, up to the free-site cap", () => {
  it("keeps the production slot free and stops at the cap with the limit error", async () => {
    const license = await seedLicense(world, { limit: 1, freeSites: 3 });
    for (const url of ["http://localhost", "https://staging.example.com", "https://site.test"]) {
      const res = await activate(license.key, url);
      expect(res.status, url).toBe(200);
      expect(res.body.kind).not.toBe("production");
    }
    const over = await activate(license.key, "https://dev.example.com");
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe("activation_limit");
    const prod = await activate(license.key, "https://example.com");
    expect(prod.status).toBe(200);
    expect(prod.body.kind).toBe("production");
  });

  it("caps free sites per license, across the products a bundle grants", async () => {
    const other = (
      await api(world.seller.admin, "POST", "/v1/products", {
        brand: world.product.brand_id,
        slug: "bundle-other",
        name: "Other",
      })
    ).body;
    const bundle = (
      await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name: "Bundle",
        kind: "bundle",
        activation_limit: 1,
        interval: "year",
      })
    ).body;
    await api(world.seller.admin, "PUT", `/v1/plans/${bundle.id}/grants`, {
      products: [world.product.id, other.id],
    });
    const license = await seedLicense(world, { plan: bundle, limit: 1, freeSites: 1 });
    expect((await activate(license.key, "http://localhost")).status).toBe(200);
    const res = await api(null, "POST", `/v1/products/${other.id}/licenses/activate`, {
      key: license.key,
      site_url: "https://staging.example.com",
    });
    expect(res.status).toBe(409);
  });

  it("counts every site against the limit when support turned the exemption off", async () => {
    const license = await seedLicense(world, { limit: 1, siteExemption: false });
    expect((await activate(license.key, "http://localhost")).status).toBe(200);
    expect((await activate(license.key, "https://example.org")).status).toBe(409);
  });

  it("stores the environment the client reports, and never makes a site free by it", async () => {
    const license = await seedLicense(world, { limit: 1 });
    await activate(license.key, "https://prod.example.com", { environment: "staging" });
    const res = await activate(license.key, "https://prod2.example.com", { environment: "local" });
    expect(res.status).toBe(409);
    const row = await env.DB.prepare(
      "SELECT kind, reported_environment FROM activations WHERE license_id = ?",
    )
      .bind(license.id)
      .first<Json>();
    expect(row).toEqual({ kind: "production", reported_environment: "staging" });
  });
});

describe("rule-11: update and license checks do not write on every request", () => {
  it("moves last_seen_at at most once a day and never on /update", async () => {
    const license = await seedLicense(world, { limit: 2 });
    const first = await activate(license.key, "https://seen.example.com");
    const [row] = await activations(license.id);
    const seen = row.last_seen_at;
    const changes = async () =>
      (await env.DB.prepare("SELECT total_changes() AS n").first<{ n: number }>())?.n;
    const before = await changes();
    await activate(license.key, "https://seen.example.com");
    await validate(license.key, { instance_id: first.body.instance_id });
    await wp("update", { license: license.key, url: "https://seen.example.com" });
    expect((await activations(license.id))[0].last_seen_at).toBe(seen);
    expect(await changes()).toBe(before);

    const dayAgo = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
    await env.DB.prepare("UPDATE activations SET last_seen_at = ? WHERE license_id = ?")
      .bind(dayAgo, license.id)
      .run();
    await wp("update", { license: license.key, url: "https://seen.example.com" });
    expect((await activations(license.id))[0].last_seen_at).toBe(dayAgo);
    await validate(license.key, { instance_id: first.body.instance_id });
    const moved = (await activations(license.id))[0].last_seen_at;
    expect(moved > dayAgo).toBe(true);
    await validate(license.key, { instance_id: first.body.instance_id });
    expect((await activations(license.id))[0].last_seen_at).toBe(moved);
  });
});

describe("public license operations", () => {
  it("answers an unknown, a malformed and a not-granted key the same", async () => {
    const other = await seedWorld();
    const foreign = await seedLicense(other);
    const answers = await Promise.all(
      ["no-such-key", "%%%", foreign.key].map((key) => validate(key)),
    );
    for (const a of answers) {
      expect(a).toMatchObject({
        status: 200,
        body: {
          valid: false,
          status: "not_found",
          paid_until: null,
          activation_limit: null,
          activation: null,
        },
      });
    }
    const activated = await Promise.all(
      ["no-such-key", foreign.key].map((key) => activate(key, "https://x.example.com")),
    );
    for (const a of activated) {
      expect(a.status).toBe(404);
      expect(a.body.error.code).toBe("license_not_found");
    }
  });

  it("refuses to activate a disabled or an expired license, and reports them in validate", async () => {
    const disabled = await seedLicense(world, { disabled: true });
    const expired = await seedLicense(world, { paidUntil: "2020-01-01T00:00:00.000Z" });
    expect((await activate(disabled.key, "https://x.example.com")).body.error.code).toBe(
      "license_disabled",
    );
    expect((await activate(expired.key, "https://x.example.com")).body.error.code).toBe(
      "license_expired",
    );
    expect((await validate(disabled.key)).body).toMatchObject({ valid: false, status: "disabled" });
    expect((await validate(expired.key)).body).toMatchObject({ valid: false, status: "expired" });
  });

  it("deactivates by site_url when the client has no instance_id", async () => {
    const license = await seedLicense(world, { limit: 1 });
    await activate(license.key, "https://www.byurl.example.com/");
    expect((await deactivate(license.key, { site_url: "byurl.example.com" })).body).toEqual({
      deactivated: true,
    });
    expect((await deactivate(license.key, { site_url: "byurl.example.com" })).body).toEqual({
      deactivated: false,
    });
    expect((await deactivate(license.key, {})).status).toBe(400);
  });

  it("gives the supplied instance_id precedence over site_url", async () => {
    const license = await seedLicense(world, { limit: 1 });
    const site_url = "https://instance.example.com";
    const first = await activate(license.key, site_url);
    expect(first.status).toBe(200);
    const missing = { instance_id: "missing", site_url };
    expect((await validate(license.key, missing)).body.activation).toBeNull();
    expect((await deactivate(license.key, missing)).body).toEqual({ deactivated: false });

    const instance_id = first.body.instance_id;
    const target = { instance_id, site_url: "https://other.example.com" };
    expect((await validate(license.key, target)).body.activation).toEqual({
      instance_id,
      site_url,
      kind: "production",
    });
    expect((await deactivate(license.key, target)).body).toEqual({ deactivated: true });
    expect((await validate(license.key, { instance_id })).body.activation).toBeNull();
  });

  it("is in /openapi.json without security, and answers without a key", async () => {
    const doc = (await api(null, "GET", "/openapi.json")).body;
    const op = doc.paths["/v1/products/{product_id}/licenses/activate"].post;
    expect(op.security).toEqual([]);
    expect(op["x-scope"]).toBe("public");
  });
});

describe("rate limits on the public license endpoints", () => {
  it("answers 429 past the per-address limit and past the per-key limit", async () => {
    const license = await seedLicense(world, { limit: null });
    const ip = "203.0.113.7";
    const fromOneAddress = await Promise.all(
      Array.from({ length: 125 }, (_, i) =>
        api(
          null,
          "POST",
          `/v1/products/${world.product.id}/licenses/validate`,
          { key: `nope-${i}` },
          {
            "CF-Connecting-IP": ip,
          },
        ),
      ),
    );
    expect(fromOneAddress.filter((r) => r.status === 429).length).toBeGreaterThan(0);
    expect(fromOneAddress.find((r) => r.status === 429)?.body.error.code).toBe("rate_limited");
    const oneKey = await Promise.all(Array.from({ length: 65 }, () => validate(license.key)));
    expect(oneKey.filter((r) => r.status === 429).length).toBeGreaterThan(0);
    const wpLimited = await wp("update", { license: license.key });
    expect(wpLimited).toEqual({
      status: 429,
      body: { success: false, error: "Too many requests; try again in a minute" },
    });
  });
});
