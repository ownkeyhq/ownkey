import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { customerSessionMs, issueSession } from "../../../packages/core/src/auth/sessions";
import { toBase64Url } from "../../../packages/core/src/encoding";
import { createDeviceClient, verifyOfflineLicense } from "../../../packages/sdk/src/devices";
import worker from "../src/index";
import { api, clientIp, origin, seedSeller } from "./helpers";
import { activations, seedLicense, seedWorld, type World } from "./lemonsqueezy";

let world: World;
beforeAll(async () => {
  world = await seedWorld();
});
const fingerprint = "installation-α";
const device = (action: string, fields: Record<string, string> = {}, product = world.product.id) =>
  api(null, "POST", `/v1/products/${product}/devices/${action}`, { fingerprint, ...fields });
const list = (licenseId: string, key = world.seller.read) =>
  api(key, "GET", `/v1/licenses/${licenseId}/devices`);

async function buyer(licenseId: string, kind: "customer" | "embed" = "customer") {
  const customer = await env.DB.prepare("SELECT customer_id FROM licenses WHERE id=?")
    .bind(licenseId)
    .first<string>("customer_id");
  if (!customer) throw new Error("Missing test buyer");
  return (
    await issueSession(env.DB, kind, world.seller.sellerId, customer, customerSessionMs, new Date())
  ).token;
}

it("rule-21: approves only the hosted buyer's own license and never revives a released grant", async () => {
  const license = await seedLicense(world);
  const other = await seedLicense(world);
  const token = await buyer(license.id);
  const brand = world.product.brand_id;
  await env.DB.prepare("UPDATE products SET key_visible=0 WHERE id=?").bind(world.product.id).run();
  const start = await device("start");
  expect(start.status).toBe(200);
  expect(start.headers.get("cache-control")).toBe("no-store");
  const { user_code, device_code, verification_uri } = start.body;
  expect(verification_uri).toBe(`${origin}/account/lazy-blocks?device=1`);
  expect((await SELF.fetch(verification_uri)).headers.get("content-security-policy")).toContain(
    "frame-ancestors 'none'",
  );
  expect((await device("poll", { device_code })).body.error.code).toBe("authorization_pending");
  expect((await device("poll", { device_code, fingerprint: "elsewhere" })).status).toBe(403);
  const inspect = "/v1/account/devices/inspect";
  const approve = "/v1/account/devices/approve";
  const approval = { brand, user_code, license_id: license.id };
  expect((await api(await buyer(license.id, "embed"), "POST", approve, approval)).status).toBe(403);
  expect((await api(await buyer(other.id), "POST", approve, approval)).status).toBe(404);
  expect((await api(token, "POST", inspect, { brand: "wrong", user_code })).status).toBe(403);
  const review = await api(token, "POST", inspect, {
    brand,
    user_code: user_code.toLowerCase().replace("-", " "),
  });
  expect(review.body).toEqual({
    product_name: world.product.name,
    licenses: [
      {
        license_id: license.id,
        plan_name: world.personal.name,
        paid_until: expect.any(String),
        trial: false,
      },
    ],
  });
  const approvals = await Promise.all([
    api(token, "POST", approve, approval),
    api(token, "POST", approve, approval),
  ]);
  expect(approvals.map((r) => r.status).sort()).toEqual([200, 403]);
  expect(await activations(license.id)).toHaveLength(0);
  const [first, retry] = await Promise.all([
    device("poll", { device_code }),
    device("poll", { device_code }),
  ]);
  expect(first.body).toEqual({ instance_id: expect.any(String), device_token: expect.any(String) });
  expect(retry.body).toEqual(first.body);
  const { device_token } = first.body;
  const check = await device("check", { device_token });
  expect(check.body).toMatchObject({
    instance_id: first.body.instance_id,
    features: [],
    offline_license: null,
    trial: false,
  });
  expect(check.text).not.toContain(license.key);
  expect((await device("check", { device_token, fingerprint: "another" })).status).toBe(403);
  expect((await device("check", { device_token }, "prd_elsewhere")).status).toBe(403);
  const stored = JSON.stringify(
    await env.DB.batch([
      env.DB.prepare("SELECT * FROM device_challenges"),
      env.DB.prepare("SELECT * FROM device_sessions"),
    ]),
  );
  for (const secret of [fingerprint, device_token, user_code, device_code])
    expect(stored).not.toContain(secret);
  const { devices } = (await list(license.id)).body;
  expect(devices).toHaveLength(1);
  const account = await api(token, "GET", `/app/account/${brand}/view`);
  const label = account.body.licenses[0].devices[0].label;
  expect(label).toMatch(/^Device [A-F0-9]{8}$/);
  expect(devices[0]).toEqual({
    id: expect.any(String),
    label,
    product_id: world.product.id,
    instance_id: first.body.instance_id,
    first_seen_at: expect.any(String),
    last_seen_at: expect.any(String),
  });
  const stranger = await seedSeller();
  expect((await list(license.id, stranger.admin)).body.devices).toEqual([]);
  const release = `/v1/devices/${devices[0].id}/release`;
  expect((await api(stranger.admin, "POST", release)).status).toBe(404);
  expect((await api(world.seller.read, "POST", release)).status).toBe(403);
  expect((await api(world.seller.admin, "POST", release)).body).toEqual({ deactivated: true });
  expect((await device("poll", { device_code })).status).toBe(403);
  expect((await list(license.id)).body.devices).toEqual([]);
  const fresh = await device("activate", { key: license.key });
  expect(fresh.body.instance_id).toBe(first.body.instance_id);
  expect((await device("poll", { device_code })).status).toBe(403);
  expect((await device("check", { device_token })).status).toBe(403);
  expect((await device("check", { device_token: fresh.body.device_token })).status).toBe(200);
});

it("rule-21: honors a bundle grant from another brand only on the app's sign-in page", async () => {
  const { admin } = world.seller;
  const brand = (await api(admin, "POST", "/v1/brands", { slug: "reader", name: "Reader" })).body;
  const app = (
    await api(admin, "POST", "/v1/products", {
      brand: brand.id,
      slug: "reader",
      name: "Reader",
      key_prefix: "READ",
      key_visible: false,
    })
  ).body;
  const bundle = (
    await api(admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Suite",
      kind: "bundle",
      interval: null,
      activation_limit: 1,
    })
  ).body;
  const license = await seedLicense(world, { plan: bundle });
  const token = await buyer(license.id);
  const { user_code, device_code } = (await device("start", {}, app.id)).body;
  const approve = (page: string) =>
    api(token, "POST", "/v1/account/devices/approve", {
      brand: page,
      user_code,
      license_id: license.id,
    });
  expect((await approve(brand.id)).status).toBe(404);
  expect(
    (await api(admin, "PUT", `/v1/plans/${bundle.id}/grants`, { products: [app.id] })).status,
  ).toBe(200);
  expect((await approve(world.product.brand_id)).status).toBe(403);
  expect((await approve(brand.id)).status).toBe(200);
  expect((await device("poll", { device_code }, app.id)).status).toBe(200);
});

it("rule-21: a lapsed installation can free its seat but cannot get rights", async () => {
  const { id, key } = await seedLicense(world);
  const { device_token } = (await device("activate", { key })).body;
  await env.DB.prepare("UPDATE licenses SET paid_until='2001-01-01T00:00:00.000Z' WHERE id=?")
    .bind(id)
    .run();
  expect((await device("check", { device_token })).status).toBe(403);
  expect((await device("deactivate", { device_token, fingerprint: "other" })).status).toBe(403);
  expect((await device("deactivate", { device_token })).body).toEqual({ deactivated: true });
  expect((await list(id)).body.devices).toEqual([]);
});

it("rule-21: expires private and displayed codes together without spending a seat", async () => {
  const license = await seedLicense(world);
  const { user_code, device_code } = (await device("start")).body;
  await env.DB.prepare("UPDATE device_challenges SET expires_at='2000-01-01T00:00:00.000Z'").run();
  expect(
    (
      await api(await buyer(license.id), "POST", "/v1/account/devices/approve", {
        user_code,
        brand: world.product.brand_id,
        license_id: license.id,
      })
    ).status,
  ).toBe(403);
  expect((await device("poll", { device_code })).status).toBe(403);
  expect(await activations(license.id)).toHaveLength(0);
});

it("rule-02: concurrent apps share one seat; buyer and key removal also revoke its token", async () => {
  const { key, id } = await seedLicense(world, { limit: 1 });
  const results = await Promise.all([
    device("activate", { key }),
    device("activate", { key, fingerprint: "two" }),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const activation = (await list(id)).body.devices[0];
  const winner = results.findIndex((r) => r.status === 200);
  const data = { fingerprint: winner === 0 ? fingerprint : "two" };
  const initial = results[winner]?.body.device_token;
  expect(
    (await api(await buyer(id), "POST", `/v1/account/devices/${activation.id}/deactivate`)).status,
  ).toBe(200);
  const next = await device("activate", { key, ...data });
  expect((await device("check", { ...data, device_token: initial })).status).toBe(403);
  expect(
    (
      await api(null, "POST", `/v1/products/${world.product.id}/licenses/machines/deactivate`, {
        key,
        ...data,
      })
    ).body.deactivated,
  ).toBe(true);
  const last = await device("activate", { key, ...data });
  expect((await device("check", { ...data, device_token: next.body.device_token })).status).toBe(
    403,
  );
  expect(
    (await device("deactivate", { ...data, device_token: last.body.device_token })).body
      .deactivated,
  ).toBe(true);
  expect((await list(id)).body.devices).toEqual([]);
});

it("rule-22: the app verifies a Worker lease offline, bounded by trial expiry and the current plan", async () => {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const bindings = {
    ...env,
    OFFLINE_SIGNING_KEY: toBase64Url(
      (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    ),
  };
  const productId = world.product.id;
  const client = createDeviceClient({
    baseUrl: origin,
    productId,
    fingerprint,
    fetch: async (url, init) => {
      const ctx = createExecutionContext();
      const request = new Request(url, init as RequestInit);
      request.headers.set("CF-Connecting-IP", clientIp());
      const response = await worker.fetch(request, bindings, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    },
  });
  const policy = `/v1/plans/${world.personal.id}/desktop`;
  const features = ["pdf.export", "sync"];
  await api(world.seller.admin, "PUT", policy, { features, offline_days: 7 });
  const trial = await api(world.seller.admin, "POST", "/v1/licenses/trials", {
    plan_id: world.personal.id,
    email: "app@example.test",
    days: 2,
  });
  expect(trial.status).toBe(200);
  const session = await client.activate(trial.body.key);
  const access = await client.check(session.device_token);
  expect(access).toMatchObject({ features, trial: true, paid_until: trial.body.paid_until });
  const lease = access.offline_license;
  if (!lease) throw new Error("Missing signed license");
  const pinned = {
    publicKey: toBase64Url((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
    productId,
    fingerprint,
    instanceId: session.instance_id,
  };
  const claims = await verifyOfflineLicense(lease, pinned);
  expect(claims.exp).toBe(Math.floor(Date.parse(trial.body.paid_until) / 1000));
  expect(claims.features).toEqual(features);
  await expect(verifyOfflineLicense(lease, { ...pinned, now: claims.exp })).rejects.toMatchObject({
    code: "invalid_offline_license",
  });
  await api(world.seller.admin, "PUT", policy, { features: ["sync"], offline_days: 1 });
  const revised = await client.check(session.device_token);
  const shorter = await verifyOfflineLicense(revised.offline_license ?? "", pinned);
  expect(shorter.features).toEqual(["sync"]);
  expect(shorter.exp - shorter.iat).toBe(86400);
  await client.deactivate(session.device_token);
  await expect(client.check(session.device_token)).rejects.toMatchObject({ status: 403 });
});
