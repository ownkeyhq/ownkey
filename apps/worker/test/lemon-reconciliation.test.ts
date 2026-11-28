import { createExecutionContext, createScheduledController, env } from "cloudflare:test";
import { hashApiKey } from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "../src/app";
import worker from "../src/index";
import { api, createFixtureConnection, type Json, origin, seedSeller } from "./helpers";
import {
  activations,
  licenseKey,
  linkPolarSuccessor,
  seedLicense,
  seedWorld,
  subscription,
  type World,
} from "./lemonsqueezy";

const expiry = "2027-02-01T00:00:00.000Z";
const changed = "2027-01-01T00:00:00.000Z";
const today = "2026-11-26";
const previous = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);

function tick(date: string) {
  return worker.scheduled(
    createScheduledController({
      cron: "0 3 * * *",
      scheduledTime: Date.parse(`${date}T03:00:00Z`),
    }),
    env,
  );
}

async function fixture() {
  const world = await seedWorld();
  const license = await seedLicense(world, { paidUntil: expiry });
  await env.DB.prepare(
    "UPDATE licenses SET source = 'lemonsqueezy', external_license_id = '123', external_limit = 1 WHERE id = ?",
  )
    .bind(license.id)
    .run();
  const path = `/v1/connections/${world.connection}/lemon-reconciliation`;
  const key = {
    type: "license-keys",
    id: "123",
    attributes: licenseKey({ key: license.key, expiresAt: expiry }),
  };
  return { world, license, path, key };
}

async function mirrorClient(world: World) {
  const { body } = await api(world.seller.admin, "POST", "/v1/api-keys", {
    name: "plugins-api",
    scope: "proxy",
  });
  const bindings = { ...env, TRUSTED_PROXY_KEY_SHA256: await hashApiKey(body.key) };
  const product = world.product.id;
  return async (
    input: Json,
    options: { bearer?: string | null; productId?: string; browser?: boolean } = {},
  ) => {
    const { bearer = body.key, productId = product, browser } = options;
    const res = await app.fetch(
      new Request(`${origin}/v1/products/${productId}/licenses/lemon-activation-mirror`, {
        method: "POST",
        headers: {
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          ...(browser ? { Origin: "https://example.com" } : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
      }),
      bindings,
      createExecutionContext(),
    );
    return { status: res.status, body: (await res.json()) as Json };
  };
}

beforeEach(() => vi.setSystemTime(new Date(`${today}T05:00:00Z`)));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("counts consecutive clean days and records one difference for a changed expiry", async () => {
  const { world, license, path, key } = await fixture();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    Response.json({
      data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [],
    }),
  );
  const earlier = new Date(Date.parse(previous) - 86_400_000).toISOString().slice(0, 10);
  await tick(earlier);
  await tick(previous);
  const clean = await api(world.seller.read, "GET", path);
  expect(clean.body).toEqual({
    completed_on: previous,
    clean_days: 2,
    in_progress: false,
    mismatches: [],
    next_offset: null,
  });

  await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
    .bind(changed, license.id)
    .run();
  await tick(today);
  const report = await api(world.seller.read, "GET", path);
  expect(report.body).toEqual({
    completed_on: today,
    clean_days: 0,
    in_progress: false,
    next_offset: null,
    mismatches: [
      {
        resource: "license-keys",
        external_id: "123",
        field: "paid_until",
        ownkey: changed,
        lemon_squeezy: expiry,
      },
    ],
  });
  const outsider = await seedSeller("other-reconciliation");
  expect((await api(outsider.read, "GET", path)).status).toBe(404);
});

it("skips migrated keys, subscriptions and instances in both comparison directions", async () => {
  const { world, license, path, key } = await fixture();
  const ordinary = await seedLicense(world, { paidUntil: expiry });
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE licenses SET source = 'lemonsqueezy', external_license_id = '124' WHERE id = ?",
    ).bind(ordinary.id),
    ...[license, ordinary].map((entry, index) =>
      env.DB.prepare(
        `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
         VALUES (?, ?, ?, ?, ?, 'active')`,
      ).bind(
        `sub_lemon${index}`,
        world.seller.sellerId,
        entry.id,
        world.connection,
        String(900 + index),
      ),
    ),
  ]);
  await linkPolarSuccessor(world, license.id, "900");
  const site = "https://migrated.example.com/";
  expect(
    (
      await api(null, "POST", `/v1/products/${world.product.id}/licenses/activate`, {
        key: license.key,
        site_url: site,
      })
    ).status,
  ).toBe(200);
  const before = await activations(license.id);
  let listed = true;
  const detailPaths: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const route = new URL(String(input)).pathname;
    if (route === "/v1/license-keys") {
      return Response.json({
        data: listed
          ? [
              { ...key, attributes: { ...key.attributes, status: "expired" } },
              { ...key, id: "124", attributes: { ...key.attributes, status: "disabled" } },
            ]
          : [],
      });
    }
    if (route === "/v1/subscriptions") {
      return Response.json({
        data: listed
          ? ["900", "901"].map((id) => ({
              type: "subscriptions",
              id,
              attributes: {
                ...subscription(id, { status: "expired", renewsAt: null }),
                first_subscription_item: null,
              },
            }))
          : [],
      });
    }
    if (route === "/v1/license-key-instances") {
      return Response.json({
        data: [123, 124].map((id) => ({
          type: "license-key-instances",
          id: String(id + 200),
          attributes: { license_key_id: id, identifier: `external-${id}`, name: site },
        })),
      });
    }
    detailPaths.push(route);
    return new Response(null, { status: 404 });
  });

  await tick(previous);
  const first = await api(world.seller.read, "GET", path);
  expect(first.body.completed_on).toBe(previous);
  expect(first.body.mismatches).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ resource: "license-keys", external_id: "124", field: "status" }),
      expect.objectContaining({ resource: "subscriptions", external_id: "901", field: "status" }),
      expect.objectContaining({
        resource: "license-key-instances",
        external_id: "324",
        field: "active",
      }),
    ]),
  );
  expect(
    first.body.mismatches.every(({ external_id }: { external_id: string }) =>
      ["124", "901", "324"].includes(external_id),
    ),
  ).toBe(true);
  expect(detailPaths).toEqual([]);

  listed = false;
  await tick(today);
  const second = await api(world.seller.read, "GET", path);
  expect(second.body.completed_on).toBe(today);
  expect(second.body.mismatches).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        external_id: "124",
        field: "present",
        ownkey: true,
        lemon_squeezy: false,
      }),
      expect.objectContaining({
        external_id: "901",
        field: "present",
        ownkey: true,
        lemon_squeezy: false,
      }),
      expect.objectContaining({ external_id: "324", field: "active" }),
    ]),
  );
  expect(second.body.mismatches).toHaveLength(3);
  expect(detailPaths).toEqual(["/v1/license-keys/124", "/v1/subscriptions/901"]);
  expect(await activations(license.id)).toEqual(before);
  expect(
    await env.DB.prepare("SELECT instance_id FROM lemon_instance_ids WHERE license_id = ?")
      .bind(license.id)
      .all(),
  ).toMatchObject({ results: [] });
});

it("skips instance aliases from another store for a migrated license", async () => {
  const { world, license, key } = await fixture();
  const brand = await env.DB.prepare("SELECT brand_id FROM connections WHERE id = ?")
    .bind(world.connection)
    .first<string>("brand_id");
  if (!brand) throw new Error("missing Lemon fixture brand");
  const other = await createFixtureConnection(world.seller.admin, {
    brand,
    provider: "lemonsqueezy",
    mode: "live",
    store_id: "5678",
    api_key: "lsq_fixture_key_other_store",
  });
  expect(other.status).toBe(200);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
       VALUES ('sub_migrated_lemon', ?, ?, ?, '900', 'active')`,
    ).bind(world.seller.sellerId, license.id, world.connection),
    env.DB.prepare("UPDATE connections SET state = 'closed' WHERE id = ?").bind(world.connection),
  ]);
  await linkPolarSuccessor(world, license.id, "900");
  const site = "https://migrated.example.com/";
  expect(
    (
      await api(null, "POST", `/v1/products/${world.product.id}/licenses/activate`, {
        key: license.key,
        site_url: site,
      })
    ).status,
  ).toBe(200);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const route = new URL(String(input)).pathname;
    return Response.json({
      data:
        route === "/v1/license-key-instances"
          ? [
              {
                type: "license-key-instances",
                id: "323",
                attributes: { license_key_id: 123, identifier: "migrated-instance", name: site },
              },
            ]
          : route === "/v1/license-keys"
            ? [
                {
                  ...key,
                  attributes: { ...key.attributes, status: "disabled" },
                },
              ]
            : [],
    });
  });
  await tick(today);
  expect(
    (await api(world.seller.read, "GET", `/v1/connections/${other.body.id}/lemon-reconciliation`))
      .body,
  ).toMatchObject({ completed_on: today, clean_days: 1, mismatches: [] });
  expect(
    await env.DB.prepare("SELECT instance_id FROM lemon_instance_ids WHERE license_id = ?")
      .bind(license.id)
      .all(),
  ).toMatchObject({ results: [] });
});

it("drops a missing-key difference if Polar links while Lemon confirms the key is missing", async () => {
  const { world, license, path } = await fixture();
  await env.DB.prepare(
    `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
     VALUES ('sub_reconcile_race', ?, ?, ?, '900', 'active')`,
  )
    .bind(world.seller.sellerId, license.id, world.connection)
    .run();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (new URL(String(input)).pathname === "/v1/license-keys/123") {
      await linkPolarSuccessor(world, license.id, "900");
      return new Response(null, { status: 404 });
    }
    return Response.json({ data: [] });
  });
  await tick(today);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: today,
    clean_days: 1,
    mismatches: [],
  });
  expect(
    await env.DB.prepare(
      "SELECT license_id FROM subscriptions WHERE migrated_from_id = 'sub_reconcile_race'",
    ).first("license_id"),
  ).toBe(license.id);
});

it("completes a scan with requests accepted by the Workers runtime", async () => {
  const { world, path, key } = await fixture();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    return Response.json({
      data: new URL(request.url).pathname === "/v1/license-keys" ? [key] : [],
    });
  });

  await tick(today);

  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: today,
    clean_days: 1,
    in_progress: false,
  });
});

it.each(["active", "inactive", "expired", "disabled"])(
  "explains the refunded key status and paid date when Lemon reports %s",
  async (status) => {
    const { world, license, path, key } = await fixture();
    const paymentId = `pay_${license.id}`;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO payments (id,seller_id,license_id,connection_id,external_payment_id,kind,amount,currency,paid_at) VALUES (?,?,?,?,'100','new',4900,'USD',?)",
      ).bind(paymentId, world.seller.sellerId, license.id, world.connection, previous),
      env.DB.prepare(
        "INSERT INTO refunds (id,seller_id,payment_id,connection_id,external_refund_id,kind,amount,currency,refunded_at) VALUES (?,?,?,?,'100','refund',4900,'USD',?)",
      ).bind(`ref_${license.id}`, world.seller.sellerId, paymentId, world.connection, previous),
      env.DB.prepare(
        "UPDATE licenses SET disabled_at = ?, disabled_reason = 'refund', paid_until = ? WHERE id = ?",
      ).bind(previous, changed, license.id),
    ]);
    key.attributes = { ...key.attributes, status, activation_limit: 2 };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      Response.json({
        data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [],
      }),
    );

    await tick(today);

    expect((await api(world.seller.read, "GET", path)).body.mismatches).toEqual([
      {
        resource: "license-keys",
        external_id: "123",
        field: "activation_limit",
        ownkey: 1,
        lemon_squeezy: 2,
      },
    ]);
  },
);

it("reports a refund disable when there is no matching refund in the ledger", async () => {
  const { world, license, path, key } = await fixture();
  await env.DB.prepare(
    "UPDATE licenses SET disabled_at = ?, disabled_reason = 'refund' WHERE id = ?",
  )
    .bind(previous, license.id)
    .run();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    Response.json({
      data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [],
    }),
  );

  await tick(today);

  expect((await api(world.seller.read, "GET", path)).body.mismatches).toEqual([
    {
      resource: "license-keys",
      external_id: "123",
      field: "status",
      ownkey: "disabled",
      lemon_squeezy: "valid",
    },
  ]);
});

it("counts an explained mismatch as clean and reports either value changing", async () => {
  const { world, license, path, key } = await fixture();
  await env.DB.batch([
    env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?").bind(changed, license.id),
    env.DB.prepare(
      "INSERT INTO lemon_reconciliation_explanations (id, seller_id, connection_id, resource, external_id, field, ownkey, lemon_squeezy) VALUES (?, ?, ?, 'license-keys', '123', 'paid_until', ?, ?)",
    ).bind(
      `lre_${license.id}`,
      world.seller.sellerId,
      world.connection,
      JSON.stringify(changed),
      JSON.stringify(expiry),
    ),
  ]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    Response.json({
      data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [],
    }),
  );

  await tick(previous);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    clean_days: 1,
    mismatches: [],
  });

  const newDate = "2027-03-01T00:00:00.000Z";
  await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
    .bind(newDate, license.id)
    .run();
  await tick(today);
  const expected = { resource: "license-keys", external_id: "123", field: "paid_until" };
  expect((await api(world.seller.read, "GET", path)).body.mismatches).toEqual([
    { ...expected, ownkey: newDate, lemon_squeezy: expiry },
  ]);

  await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
    .bind(changed, license.id)
    .run();
  key.attributes = { ...key.attributes, expires_at: newDate };
  await tick("2026-11-27");
  expect((await api(world.seller.read, "GET", path)).body.mismatches).toEqual([
    { ...expected, ownkey: changed, lemon_squeezy: newDate },
  ]);
});

it("explains provider expiry and a null source date as separate values", async () => {
  const { world, license, path, key } = await fixture();
  await env.DB.batch([
    env.DB.prepare("UPDATE plans SET interval = NULL WHERE id = ?").bind(world.personal.id),
    env.DB.prepare(`
      INSERT INTO lemon_reconciliation_explanations
        (id, seller_id, connection_id, resource, external_id, field, ownkey, lemon_squeezy)
      VALUES (?, ?, ?, 'license-keys', '123', 'status', '"valid"', '"expired"'),
        (?, ?, ?, 'license-keys', '123', 'paid_until', ?, 'null')
    `).bind(
      `lre_status_${license.id}`,
      world.seller.sellerId,
      world.connection,
      `lre_date_${license.id}`,
      world.seller.sellerId,
      world.connection,
      JSON.stringify(expiry),
    ),
  ]);
  key.attributes = { ...key.attributes, status: "expired", expires_at: null };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    Response.json({
      data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [],
    }),
  );

  await tick(today);

  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    clean_days: 1,
    mismatches: [],
  });
});

it("resumes at a rate-limited page and reports an activation created in Lemon Squeezy", async () => {
  const { world, license, path, key } = await fixture();
  const next = "https://api.lemonsqueezy.com/v1/license-keys?page%5Bnumber%5D=2";
  const requests: string[] = [];
  let limited = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    requests.push(url.href);
    if (url.href === next && limited)
      return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
    if (url.pathname === "/v1/license-keys" && url.href !== next)
      return Response.json({ data: [key], links: { next } });
    if (url.pathname === "/v1/license-key-instances")
      return Response.json({
        data: [
          {
            id: "345",
            type: "license-key-instances",
            attributes: { license_key_id: 123, identifier: "synthetic-instance" },
          },
        ],
      });
    return Response.json({ data: [] });
  });
  await Promise.all([tick(previous), tick(previous)]);
  const count = requests.length;
  expect(requests.map((request) => new URL(request).pathname)).toEqual([
    "/v1/license-key-instances",
    "/v1/license-keys",
    "/v1/license-keys",
  ]);
  expect(requests.at(-1)).toBe(next);
  await tick(previous);
  expect(requests).toHaveLength(count);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: null,
    clean_days: 0,
    in_progress: true,
  });

  limited = false;
  await tick(today);
  expect(requests.slice(count, count + 2)).toEqual([requests[1], next]);
  expect((await api(world.seller.read, "GET", `${path}?offset=0`)).body).toMatchObject({
    completed_on: today,
    clean_days: 0,
    in_progress: false,
    mismatches: [
      {
        resource: "license-key-instances",
        external_id: "345",
        field: "active",
        ownkey: false,
        lemon_squeezy: true,
      },
    ],
  });
  expect(
    await env.DB.prepare("SELECT count(*) as n FROM activations WHERE license_id = ?")
      .bind(license.id)
      .first("n"),
  ).toBe(0);
});

it("mirrors concurrent Lemon IDs on one site and reconciles the live aliases", async () => {
  const { world, license, path, key } = await fixture();
  const mirror = await mirrorClient(world);
  const site = "https://www.example.com:8080/blog/";
  const first = {
    action: "activate",
    key: license.key,
    instance_id: "mirror-first",
    site_url: site,
  };
  const second = { ...first, instance_id: "mirror-second", site_url: "example.com:8080/blog" };
  const success = { status: 200, body: { active: true } };
  expect(await Promise.all([mirror(first), mirror(second), mirror(first)])).toEqual([
    success,
    success,
    success,
  ]);
  const [activation] = await activations(license.id);
  expect(activation?.site_url_normalized).toBe("example.com:8080/blog");
  expect(await activations(license.id)).toHaveLength(1);

  const release = (instance_id: string) =>
    mirror({ action: "deactivate", key: license.key, instance_id });
  const inactive = { status: 200, body: { active: false } };
  expect(await release(first.instance_id)).toEqual(inactive);
  expect(await release(first.instance_id)).toEqual(inactive);
  expect(await mirror(first)).toEqual(inactive);
  expect(await mirror(second)).toEqual(success);

  const verify = async (instance_id: string) =>
    api(null, "POST", `/v1/products/${world.product.id}/licenses/validate`, {
      key: license.key,
      instance_id,
    });
  expect((await verify(first.instance_id)).body.activation).toBeNull();
  expect((await verify(second.instance_id)).body.activation).toMatchObject({
    instance_id: second.instance_id,
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const route = new URL(String(input)).pathname;
    if (route === "/v1/license-key-instances") {
      return Response.json({
        data: [
          {
            type: "license-key-instances",
            id: "301",
            attributes: { license_key_id: 123, identifier: second.instance_id, name: site },
          },
        ],
      });
    }
    return Response.json({
      data:
        route === "/v1/license-keys"
          ? [{ ...key, attributes: { ...key.attributes, instances_count: 1 } }]
          : [],
    });
  });
  await tick(previous);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: previous,
    mismatches: [],
  });

  expect(await release(second.instance_id)).toEqual(inactive);
  expect((await activations(license.id))[0]?.deactivated_at).toEqual(expect.any(String));
  const third = { ...first, instance_id: "mirror-third" };
  expect(await mirror(third)).toEqual(success);
  expect(await mirror(first)).toEqual(inactive);
  expect(await mirror(second)).toEqual(inactive);
  expect(await activations(license.id)).toEqual([
    expect.objectContaining({ instance_id: activation?.instance_id, deactivated_at: null }),
  ]);
});

it("restores an unrecorded legacy ID on the inactive row after Lemon confirms it is active", async () => {
  const { world, license } = await fixture();
  const mirror = await mirrorClient(world);
  const site_url = "https://example.com/legacy/";
  const root = `/v1/products/${world.product.id}/licenses`;
  expect((await api(null, "POST", `${root}/activate`, { key: license.key, site_url })).status).toBe(
    200,
  );
  const instance_id = "legacy-mirror-id";
  await env.DB.prepare("UPDATE activations SET instance_id = ? WHERE license_id = ?")
    .bind(instance_id, license.id)
    .run();
  expect(
    (await api(null, "POST", `${root}/deactivate`, { key: license.key, site_url })).body,
  ).toEqual({ deactivated: true });
  const activation = { action: "activate", key: license.key, instance_id, site_url };
  expect(await mirror(activation)).toEqual({ status: 200, body: { active: true } });
  expect(await activations(license.id)).toEqual([
    expect.objectContaining({ instance_id, deactivated_at: null }),
  ]);
  expect(await mirror({ action: "deactivate", key: license.key, instance_id })).toEqual({
    status: 200,
    body: { active: false },
  });
  expect(await mirror(activation)).toEqual({ status: 200, body: { active: false } });
});

it("keeps a local deactivation on replay and restores unreleased aliases with a fresh Lemon ID", async () => {
  const { world, license } = await fixture();
  const mirror = await mirrorClient(world);
  const site_url = "https://example.com/mirrored/";
  const root = `/v1/products/${world.product.id}/licenses`;
  const activate = (instance_id: string) =>
    mirror({ action: "activate", key: license.key, instance_id, site_url });
  const deactivateLocal = async () => {
    expect(
      (await api(null, "POST", `${root}/deactivate`, { key: license.key, site_url })).body,
    ).toEqual({ deactivated: true });
  };
  const active = { status: 200, body: { active: true } };
  expect(await activate("mirror-original")).toEqual(active);
  expect(await activate("mirror-alias")).toEqual(active);
  await deactivateLocal();
  expect(await activate("mirror-alias")).toEqual({ status: 200, body: { active: false } });
  expect(await activate("mirror-another")).toEqual(active);
  for (const instance_id of ["mirror-original", "mirror-alias", "mirror-another"]) {
    const local = await api(null, "POST", `${root}/validate`, { key: license.key, instance_id });
    expect(local.body.activation).toMatchObject({ instance_id });
  }
  expect(await activations(license.id)).toHaveLength(1);
});

it("keeps an explicitly deactivated Ownkey ID inactive while mirroring a fresh Lemon ID", async () => {
  const { world, license } = await fixture();
  const mirror = await mirrorClient(world);
  const site_url = "https://example.com/mirrored/";
  const root = `/v1/products/${world.product.id}/licenses`;
  const own = await api(null, "POST", `${root}/activate`, { key: license.key, site_url });
  const native = own.body.instance_id;
  expect(native).toEqual(expect.any(String));
  const activate = (instance_id: string) =>
    mirror({ action: "activate", key: license.key, instance_id, site_url });
  const validate = async (instance_id: string) =>
    (await api(null, "POST", `${root}/validate`, { key: license.key, instance_id })).body
      .activation;

  expect(await activate("earlier-lemon-id")).toEqual({ status: 200, body: { active: true } });
  expect(await activate("released-lemon-id")).toEqual({ status: 200, body: { active: true } });
  expect(
    await mirror({ action: "deactivate", key: license.key, instance_id: "released-lemon-id" }),
  ).toEqual({ status: 200, body: { active: false } });
  expect(
    (await api(null, "POST", `${root}/deactivate`, { key: license.key, instance_id: native })).body,
  ).toEqual({ deactivated: true });
  expect(await activate("earlier-lemon-id")).toEqual({ status: 200, body: { active: false } });
  expect(await validate(native)).toBeNull();

  expect(await activate("fresh-lemon-id")).toEqual({ status: 200, body: { active: true } });
  expect(await validate("earlier-lemon-id")).toMatchObject({ instance_id: "earlier-lemon-id" });
  expect(await validate("released-lemon-id")).toBeNull();
  expect(await validate(native)).toBeNull();
  expect((await activations(license.id)).filter((row) => row.deactivated_at === null)).toEqual([
    expect.objectContaining({ instance_id: "fresh-lemon-id" }),
  ]);
});

it("counts live Lemon IDs without counting the preserved Ownkey ID of a mirrored site", async () => {
  const { world, license, path, key } = await fixture();
  const mirror = await mirrorClient(world);
  const site_url = "https://example.com/blog";
  const root = `/v1/products/${world.product.id}/licenses`;
  const internal = await api(null, "POST", `${root}/activate`, { key: license.key, site_url });
  expect(internal.status).toBe(200);
  const instance_id = "mirror-external";
  expect(
    (await mirror({ action: "activate", key: license.key, instance_id, site_url })).body,
  ).toEqual({ active: true });
  expect((await mirror({ action: "deactivate", key: license.key, instance_id })).body).toEqual({
    active: false,
  });
  const native = await api(null, "POST", `${root}/validate`, {
    key: license.key,
    instance_id: internal.body.instance_id,
  });
  expect(native.body.activation).toMatchObject({
    instance_id: internal.body.instance_id,
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    Response.json({ data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [] }),
  );
  await tick(previous);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: previous,
    mismatches: [],
  });
});

it("admits only the registered proxy and scopes the mirror to its seller and Lemon license", async () => {
  const { world, license } = await fixture();
  const mirror = await mirrorClient(world);
  const foreign = await seedWorld();
  const manual = await seedLicense(world);
  const unregistered = await api(world.seller.admin, "POST", "/v1/api-keys", {
    name: "Unregistered",
    scope: "proxy",
  });
  const payload = {
    action: "activate",
    key: license.key,
    instance_id: "mirror-authorized",
    site_url: "https://example.com",
  };
  expect((await mirror(payload, { bearer: null })).status).toBe(401);
  expect((await mirror(payload, { bearer: world.seller.admin })).status).toBe(403);
  expect((await mirror(payload, { bearer: unregistered.body.key })).status).toBe(403);
  expect((await mirror(payload, { browser: true })).status).toBe(403);
  expect((await mirror(payload, { productId: foreign.product.id })).status).toBe(404);
  expect((await mirror({ ...payload, key: manual.key })).status).toBe(404);
  expect((await mirror({ ...payload, site_url: undefined })).status).toBe(400);
  expect((await mirror({ ...payload, site_url: "https://user:pass@example.com" })).status).toBe(
    400,
  );
  expect(await activations(license.id)).toEqual([]);
  expect((await mirror({ ...payload, site_url: "ftp:/example.com" })).status).toBe(400);
  expect(await activations(manual.id)).toEqual([]);
});

it("reports a missing deactivation and rejects a replay on a different site", async () => {
  const { world, license } = await fixture();
  const mirror = await mirrorClient(world);
  const payload = { key: license.key, instance_id: "mirror-delayed" };
  const deactivate = { ...payload, action: "deactivate" };
  expect(await mirror(deactivate)).toMatchObject({
    status: 404,
    body: { error: { code: "instance_not_found" } },
  });
  const activate = { ...payload, action: "activate", site_url: "http://example.com" };
  expect((await mirror(activate)).body).toEqual({ active: true });
  expect(await mirror({ ...activate, site_url: "http://example.org" })).toMatchObject({
    status: 409,
    body: { error: { code: "instance_conflict" } },
  });
  expect((await mirror(deactivate)).body).toEqual({ active: false });
  expect(await activations(license.id)).toEqual([
    expect.objectContaining({
      site_url_normalized: "example.com",
      deactivated_at: expect.any(String),
    }),
  ]);
});

it("backfills IDs for a matching site and keeps reporting an unmatched site and changed limit", async () => {
  const { world, license, path, key } = await fixture();
  const url = "https://www.example.com/blog/";
  const local = await api(null, "POST", `/v1/products/${world.product.id}/licenses/activate`, {
    key: license.key,
    site_url: url,
  });
  expect(local.status).toBe(200);
  const [primary] = (
    await env.DB.prepare(
      "UPDATE activations SET instance_id = 'lemon-first-id' WHERE license_id = ? RETURNING *",
    )
      .bind(license.id)
      .all<{ id: string }>()
  ).results;
  await env.DB.prepare(`INSERT INTO activations (
    id, seller_id, license_id, product_id, instance_id, site_url, site_url_normalized, kind,
    first_seen_at, last_seen_at, deactivated_at
  ) SELECT 'act_legacyduplicate', seller_id, license_id, product_id, 'lemon-second-id', site_url,
    site_url_normalized, kind, first_seen_at, last_seen_at, last_seen_at FROM activations WHERE id = ?`)
    .bind(primary?.id)
    .run();
  const readActivations = () =>
    env.DB.prepare("SELECT * FROM activations WHERE license_id = ? ORDER BY id")
      .bind(license.id)
      .all();
  const before = await readActivations();
  const instance = (id: string, identifier: string, name: string) => ({
    id,
    type: "license-key-instances",
    attributes: { license_key_id: 123, identifier, name },
  });
  const first = instance("301", "lemon-first-id", url);
  const second = instance("302", "lemon-second-id", "http://example.com/blog");
  const missing = instance("303", "lemon-missing-id", "https://other.example.com");
  let withMismatch = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const route = new URL(String(input)).pathname;
    if (route === "/v1/license-key-instances") {
      return Response.json({ data: withMismatch ? [first, second, missing] : [first, second] });
    }
    return Response.json({
      data:
        route === "/v1/license-keys"
          ? [
              {
                ...key,
                attributes: {
                  ...key.attributes,
                  instances_count: withMismatch ? 3 : 2,
                  activation_limit: withMismatch ? 3 : 1,
                },
              },
            ]
          : [],
    });
  });

  await tick(previous);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: previous,
    clean_days: 1,
    mismatches: [],
  });

  withMismatch = true;
  await tick(today);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: today,
    clean_days: 0,
    mismatches: expect.arrayContaining([
      {
        resource: "license-keys",
        external_id: "123",
        field: "activation_limit",
        ownkey: 1,
        lemon_squeezy: 3,
      },
      {
        resource: "license-keys",
        external_id: "123",
        field: "active_instances",
        ownkey: 2,
        lemon_squeezy: 3,
      },
      {
        resource: "license-key-instances",
        external_id: "303",
        field: "active",
        ownkey: false,
        lemon_squeezy: true,
      },
    ]),
  });
  expect((await readActivations()).results).toEqual(before.results);
  expect(
    (
      await env.DB.prepare(`SELECT instance_id, activation_id FROM lemon_instance_ids
      WHERE license_id = ? ORDER BY instance_id`)
        .bind(license.id)
        .all()
    ).results,
  ).toEqual([
    { instance_id: "lemon-first-id", activation_id: primary?.id },
    { instance_id: "lemon-second-id", activation_id: primary?.id },
  ]);

  const mirror = await mirrorClient(world);
  expect(
    await mirror({ action: "deactivate", key: license.key, instance_id: "lemon-first-id" }),
  ).toEqual({ status: 200, body: { active: false } });
  const surviving = await api(null, "POST", `/v1/products/${world.product.id}/licenses/validate`, {
    key: license.key,
    instance_id: "lemon-second-id",
  });
  expect(surviving.body.activation).toMatchObject({ instance_id: "lemon-second-id" });
});

it("compares the stored subscription period end when Lemon renews_at differs", async () => {
  const { world, path, key } = await fixture();
  await env.DB.prepare(`
    INSERT INTO subscriptions (id, seller_id, connection_id, external_subscription_id,
      status, cancel_at_period_end, current_period_end, amount, currency)
    VALUES ('sub_lemonfixture', ?, ?, '900', 'canceled', 1, ?, 4900, 'USD')
  `)
    .bind(world.seller.sellerId, world.connection, expiry)
    .run();
  const source = subscription("900", { status: "cancelled", endsAt: expiry, renewsAt: changed });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/prices/42")
      return Response.json({ data: { attributes: { unit_price: 4900 } } });
    if (path.startsWith("/v1/stores/"))
      return Response.json({
        data: { id: path.split("/").at(-1), attributes: { name: "Synthetic", currency: "USD" } },
      });
    return Response.json({
      data:
        path === "/v1/subscriptions"
          ? [{ id: "900", type: "subscriptions", attributes: source }]
          : path === "/v1/license-keys"
            ? [key]
            : [],
    });
  });
  await tick(previous);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: previous,
    clean_days: 1,
    mismatches: [],
  });
  source.ends_at = changed;
  await tick(today);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: today,
    clean_days: 0,
    mismatches: [
      {
        resource: "subscriptions",
        external_id: "900",
        field: "current_period_end",
        ownkey: expiry,
        lemon_squeezy: changed,
      },
    ],
  });
});

it("reports Ownkey records missing from the provider lists", async () => {
  const { world, path } = await fixture();
  await env.DB.prepare(`
    INSERT INTO subscriptions (id, seller_id, connection_id, external_subscription_id, status)
    VALUES ('sub_lemonmissing', ?, ?, '900', 'active')
  `)
    .bind(world.seller.sellerId, world.connection)
    .run();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    /\/\d+$/.test(new URL(String(input)).pathname)
      ? new Response(null, { status: 404 })
      : Response.json({ data: [] }),
  );
  await tick(today);
  const report = await api(world.seller.read, "GET", path);
  expect(report.body).toMatchObject({
    completed_on: today,
    clean_days: 0,
    mismatches: [
      {
        resource: "license-keys",
        external_id: "123",
        field: "present",
        ownkey: true,
        lemon_squeezy: false,
      },
      {
        resource: "subscriptions",
        external_id: "900",
        field: "present",
        ownkey: true,
        lemon_squeezy: false,
      },
    ],
  });
});

it("reports the expired provider status even without a source expiry date", async () => {
  const { world, license, path, key } = await fixture();
  await env.DB.prepare("UPDATE licenses SET paid_until = NULL WHERE id = ?").bind(license.id).run();
  key.attributes = { ...key.attributes, disabled: 0, status: "expired", expires_at: null };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    Response.json({
      data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [],
    }),
  );
  await tick(today);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: today,
    clean_days: 0,
    mismatches: [
      {
        resource: "license-keys",
        external_id: "123",
        field: "status",
        ownkey: "valid",
        lemon_squeezy: "expired",
      },
    ],
  });
});

it.each([
  { interval: "year", mismatches: [] },
  {
    interval: null,
    mismatches: [
      {
        resource: "license-keys",
        external_id: "123",
        field: "paid_until",
        ownkey: expiry,
        lemon_squeezy: null,
      },
    ],
  },
])(
  "compares an undated Lemon key on a plan with interval $interval",
  async ({ interval, mismatches }) => {
    const { world, path, key } = await fixture();
    await env.DB.prepare("UPDATE plans SET interval = ? WHERE id = ?")
      .bind(interval, world.personal.id)
      .run();
    key.attributes = { ...key.attributes, expires_at: null };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      Response.json({
        data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [],
      }),
    );

    await tick(today);

    expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
      completed_on: today,
      clean_days: mismatches.length === 0 ? 1 : 0,
      mismatches,
    });
  },
);

it("starts a shifted activation resource from its first page after a rate limit", async () => {
  const { world, path, key } = await fixture();
  const next = "https://api.lemonsqueezy.com/v1/license-key-instances?page%5Bnumber%5D=2";
  let shifted = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/license-keys") return Response.json({ data: [key] });
    if (url.pathname === "/v1/subscriptions") return Response.json({ data: [] });
    if (url.href === next)
      return shifted
        ? Response.json({ data: [] })
        : new Response(null, { status: 429, headers: { "Retry-After": "0" } });
    return Response.json({
      data: [
        {
          type: "license-key-instances",
          id: shifted ? "456" : "345",
          attributes: { license_key_id: shifted ? 123 : 999, identifier: "synthetic-instance" },
        },
      ],
      links: { next: shifted ? null : next },
    });
  });
  await tick(previous);
  shifted = true;
  await tick(today);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: today,
    clean_days: 0,
    mismatches: [
      {
        resource: "license-key-instances",
        external_id: "456",
        field: "active",
        ownkey: false,
        lemon_squeezy: true,
      },
    ],
  });
});

it("skips closed Lemon Squeezy connections even when their closing date is in the future", async () => {
  const { world, path } = await fixture();
  await env.DB.prepare("UPDATE connections SET state = 'closed', closes_at = ? WHERE id = ?")
    .bind(expiry, world.connection)
    .run();
  const remote = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("A closed connection must not use the provider API");
  });
  await tick(today);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: null,
    in_progress: false,
  });
  expect(remote).not.toHaveBeenCalled();
});

it("keeps incomplete coverage out of the streak across all two-day retry outcomes", async () => {
  const { world, path, key } = await fixture();
  let calls = 0;
  let blocked = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    calls++;
    if (blocked) return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
    return Response.json({
      data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [],
    });
  });
  for (const firstDayLimited of [false, true]) {
    for (const secondDayLimited of [false, true]) {
      await env.DB.prepare("DELETE FROM lemon_reconciliation_runs WHERE connection_id = ?")
        .bind(world.connection)
        .run();

      blocked = firstDayLimited;
      await tick(previous);
      const first = await api(world.seller.read, "GET", path);
      expect(first.body).toMatchObject({
        completed_on: firstDayLimited ? null : previous,
        in_progress: firstDayLimited,
        clean_days: firstDayLimited ? 0 : 1,
      });
      const callsBeforeRepeat = calls;
      blocked = !blocked;
      await tick(previous);
      expect(calls).toBe(callsBeforeRepeat);

      blocked = secondDayLimited;
      await tick(today);
      const second = await api(world.seller.read, "GET", path);
      expect(second.body).toMatchObject({
        completed_on: secondDayLimited ? first.body.completed_on : today,
        in_progress: secondDayLimited,
        clean_days: firstDayLimited || secondDayLimited ? 0 : 2,
      });
      const callsBeforeSecondRepeat = calls;
      blocked = !blocked;
      await tick(today);
      expect(calls).toBe(callsBeforeSecondRepeat);
    }
  }
});

it("checks a key by ID before reporting that a page omitted it", async () => {
  const { world, path, key } = await fixture();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    new URL(String(input)).pathname === "/v1/license-keys/123"
      ? Response.json({ data: key })
      : Response.json({ data: [] }),
  );
  await tick(today);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: today,
    clean_days: 0,
    mismatches: [
      {
        resource: "license-keys",
        external_id: "123",
        field: "listed",
        ownkey: true,
        lemon_squeezy: false,
      },
    ],
  });
});

it("detects a changed Ownkey activation limit when the imported limit is unchanged", async () => {
  const { world, license, path, key } = await fixture();
  await env.DB.prepare("UPDATE licenses SET activation_limit = 4 WHERE id = ?")
    .bind(license.id)
    .run();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    Response.json({
      data: new URL(String(input)).pathname === "/v1/license-keys" ? [key] : [],
    }),
  );
  await tick(today);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: today,
    clean_days: 0,
    mismatches: [
      {
        resource: "license-keys",
        external_id: "123",
        field: "activation_limit",
        ownkey: 4,
        lemon_squeezy: 1,
      },
    ],
  });
});

it("keeps confirmed absences when a later lookup is rate limited", async () => {
  const { world, path } = await fixture();
  const second = await seedLicense(world, { paidUntil: expiry });
  await env.DB.prepare(
    "UPDATE licenses SET source = 'lemonsqueezy', external_license_id = '456' WHERE id = ?",
  )
    .bind(second.id)
    .run();
  let blocked = true;
  const checked: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const remotePath = new URL(String(input)).pathname;
    const id = remotePath.split("/")[3];
    if (!id) return Response.json({ data: [] });
    checked.push(id);
    if (id === "456" && blocked)
      return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
    return new Response(null, { status: 404 });
  });
  await tick(previous);
  blocked = false;
  await tick(today);

  expect(checked).toEqual(["123", "456", "456"]);
  expect((await api(world.seller.read, "GET", path)).body).toMatchObject({
    completed_on: today,
    mismatches: [
      { external_id: "123", field: "present", ownkey: true, lemon_squeezy: false },
      { external_id: "456", field: "present", ownkey: true, lemon_squeezy: false },
    ],
  });
});
