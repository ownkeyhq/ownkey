import { createExecutionContext, env, SELF } from "cloudflare:test";
import { generateApiKey, hashApiKey } from "@ownkey/core";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { app } from "../src/app";
import edge from "../src/edd-legacy-edge";
import edgeConfig from "../wrangler.edd-legacy.jsonc?raw";
import mainConfig from "../wrangler.jsonc?raw";
import { api, origin, seedCatalog, seedSeller, upload } from "./helpers";

const legacyOrigin = "https://shop.example";
const site = "https://licensed.example.org";
const key = "SYNTHETIC-EDD-KEY";
const license = "lic_bridge";
const item = "101";
const zip = "synthetic plugin ZIP";
const noPackage = { new_version: "2.0.0", sections: {}, package: "", download_link: "" };
let admin: string;
let shared: string;
let dedicated: string;
let unregistered: string;
let path: string;
let foreignPath: string;
let workerEnv: Parameters<typeof app.fetch>[1];
let edgeEnv: Parameters<typeof edge.fetch>[1];

function request(action: string, params: Record<string, string> = {}, url = legacyOrigin) {
  return new Request(url, {
    method: "POST",
    headers: {
      "CF-Connecting-IP": "203.0.113.10",
      "X-Ownkey-Client-IP": "203.0.113.20",
      Origin: legacyOrigin,
    },
    body: new URLSearchParams({
      edd_action: action,
      item_id: item,
      license: key,
      url: site,
      ...params,
    }),
  });
}

function rest(token: string | null, overrides = {}, route = path, bindings = workerEnv) {
  return app.fetch(
    new Request(`${origin}${route}`, {
      method: "POST",
      headers: {
        "X-Ownkey-Client-IP": "203.0.113.10",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ action: "get_version", key, site_url: site, ...overrides }),
    }),
    bindings,
    createExecutionContext(),
  );
}

function connectEdge() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const forwarded = new Request(input, init);
    expect(forwarded.url).toBe(`${origin}${path}`);
    expect(forwarded.headers.get("origin")).toBeNull();
    expect(forwarded.headers.get("x-ownkey-client-ip")).toBe("203.0.113.10");
    expect(forwarded.redirect).toBe("manual");
    return app.fetch(forwarded, workerEnv, createExecutionContext());
  });
}

beforeAll(async () => {
  const seller = await seedSeller();
  admin = seller.admin;
  const { product, plan } = await seedCatalog(seller, "-bridge");
  const foreign = await seedCatalog(await seedSeller(), "-bridge-foreign");
  path = `/v1/products/${product.id}/edd-legacy`;
  foreignPath = `/v1/products/${foreign.product.id}/edd-legacy`;
  shared = (await api(admin, "POST", "/v1/api-keys", { name: "Shared", scope: "proxy" })).body.key;
  dedicated = (await api(admin, "POST", "/v1/api-keys", { name: "Bridge", scope: "proxy" })).body
    .key;
  unregistered = (await api(admin, "POST", "/v1/api-keys", { name: "Other", scope: "proxy" })).body
    .key;
  workerEnv = {
    ...env,
    EDD_LEGACY_ENABLED: "true",
    TRUSTED_PROXY_KEY_SHA256: await hashApiKey(shared),
    EDD_LEGACY_PROXY_KEY_SHA256: await hashApiKey(dedicated),
  };
  edgeEnv = {
    EDD_LEGACY_ENABLED: "true",
    EDD_LEGACY_ORIGIN: legacyOrigin,
    EDD_LEGACY_API_ORIGIN: origin,
    EDD_LEGACY_PRODUCTS: JSON.stringify({ [item]: product.id }),
    EDD_LEGACY_PROXY_KEY: dedicated,
  };
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES ('cus_bridge', ?, 'bridge@example.com')",
    ).bind(seller.sellerId),
    env.DB.prepare(
      "INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source, activation_limit) VALUES (?, ?, ?, ?, ?, ?, 'cus_bridge', 'manual', 1)",
    ).bind(license, seller.sellerId, key, key, product.id, plan.id),
  ]);
  const release = await api(admin, "POST", "/v1/releases", {
    product: product.id,
    version: "2.0.0",
  });
  expect(release.status).toBe(200);
  expect(
    (await upload(admin, release.body.id, "plugin.zip", new TextEncoder().encode(zip))).status,
  ).toBe(200);
});

afterEach(() => vi.restoreAllMocks());

it("ships with both bridge entry points off and the legacy edge log sinks disabled", () => {
  const api = JSON.parse(mainConfig);
  for (const config of [api, api.env.staging, api.env.production]) {
    expect(config.vars?.EDD_LEGACY_ENABLED).not.toBe("true");
  }
  expect(JSON.parse(edgeConfig)).toMatchObject({
    routes: [],
    workers_dev: false,
    preview_urls: false,
    observability: { enabled: false },
    logpush: false,
    vars: { EDD_LEGACY_ENABLED: "false" },
  });
});

it("accepts shared and dedicated registrations only for their seller with the bridge enabled", async () => {
  for (const token of [shared, dedicated]) {
    const allowed = await rest(token);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual(noPackage);
    expect(
      (await rest(token, {}, path, { ...workerEnv, EDD_LEGACY_ENABLED: "false" })).status,
    ).toBe(404);
    const foreign = await rest(token, {}, foreignPath);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
  }
  expect(
    (await rest(dedicated, {}, path, { ...workerEnv, TRUSTED_PROXY_KEY_SHA256: "" })).status,
  ).toBe(200);
});

it("requires a registered, current proxy bearer even when the forwarded IP is present", async () => {
  const revoked = await api(admin, "POST", "/v1/api-keys", { name: "Revoked", scope: "proxy" });
  expect(revoked.status).toBe(200);
  expect((await api(admin, "POST", `/v1/api-keys/${revoked.body.id}/revoke`)).status).toBe(200);

  const unknown = generateApiKey("test");
  const wrongMode = dedicated.replace("ok_test_", "ok_live_");
  const dedicatedHash = await hashApiKey(dedicated);
  for (const [token, registration, status, code] of [
    [null, dedicatedHash, 401, "missing_key"],
    [unregistered, dedicatedHash, 403, "forbidden"],
    ["invalid", await hashApiKey("invalid"), 401, "invalid_key"],
    [dedicated, "disabled", 403, "forbidden"],
    [dedicated, `${dedicatedHash} `, 403, "forbidden"],
    [admin, await hashApiKey(admin), 403, "forbidden"],
    [unknown, await hashApiKey(unknown), 401, "invalid_key"],
    [revoked.body.key, await hashApiKey(revoked.body.key), 401, "invalid_key"],
    [wrongMode, await hashApiKey(wrongMode), 401, "wrong_key_mode"],
  ] as const) {
    const result = await rest(token, {}, path, {
      ...workerEnv,
      EDD_LEGACY_PROXY_KEY_SHA256: registration,
    });
    expect(result.status).toBe(status);
    expect(await result.json()).toMatchObject({ error: { code } });
  }
});

it("shares the public key limiter for whitespace and case variants", async () => {
  const limit = vi.fn(async (_: { key: string }) => ({ success: false }));
  const bindings = { ...workerEnv, PUBLIC_KEY_LIMIT: { limit } };
  expect((await rest(dedicated, { key: " synthetic-edd- key " }, path, bindings)).status).toBe(429);
  const publicUpdate = await app.fetch(
    new Request(`${origin}${path.replace("/edd-legacy", "/update")}`, {
      method: "POST",
      body: JSON.stringify({ key }),
    }),
    bindings,
    createExecutionContext(),
  );
  expect(publicUpdate.status).toBe(429);
  expect(limit.mock.calls).toHaveLength(2);
  expect(limit.mock.calls[0]).toEqual(limit.mock.calls[1]);
});

it("limits the forwarded client IP and then the dedicated proxy before D1", async () => {
  const proxyLimit = vi.fn(async (_: { key: string }) => ({ success: false }));
  const ipLimit = vi.fn(async (_: { key: string }) => ({ success: false }));
  const bindings = { ...workerEnv, PUBLIC_IP_LIMIT: { limit: ipLimit } };
  const prepare = vi.fn(() => {
    throw new Error("Rate-limited requests must not reach D1");
  });
  const db = new Proxy(env.DB, {
    get: (target, property) => (property === "prepare" ? prepare : Reflect.get(target, property)),
  });
  const limited = { ...bindings, DB: db, PUBLIC_PROXY_LIMIT: { limit: proxyLimit } };
  expect((await rest(dedicated, {}, path, limited)).status).toBe(429);
  expect(ipLimit).toHaveBeenCalledOnce();
  expect(proxyLimit).not.toHaveBeenCalled();
  const admitted = { ...limited, PUBLIC_IP_LIMIT: env.PUBLIC_IP_LIMIT };
  expect((await rest(dedicated, {}, path, admitted)).status).toBe(429);
  expect(proxyLimit).toHaveBeenCalledOnce();
  expect(prepare).not.toHaveBeenCalled();

  const publicUpdate = new Request(`${origin}${path.replace("/edd-legacy", "/update")}`, {
    method: "POST",
    headers: { "CF-Connecting-IP": "203.0.113.10" },
    body: JSON.stringify({ key }),
  });
  expect((await app.fetch(publicUpdate, bindings, createExecutionContext())).status).toBe(429);
  expect(ipLimit.mock.calls).toHaveLength(2);
  expect(ipLimit.mock.calls[0]).toEqual(ipLimit.mock.calls[1]);
});

it("issues an EDD package after activation and revalidates the exact row on redemption", async () => {
  connectEdge();
  const call = (action: string, params = {}) => edge.fetch(request(action, params), edgeEnv);
  expect(await (await call("check_license", { license: "unknown" })).json()).toEqual({
    success: false,
    license: "invalid",
  });
  expect(await (await call("check_license")).json()).toEqual({
    success: true,
    license: "site_inactive",
    expires: "lifetime",
  });
  const update = await call("get_version");
  expect(update.status).toBe(200);
  expect(await update.json()).toEqual(noPackage);
  expect(await (await call("get_version", { license: "" })).json()).toEqual(noPackage);
  const activated = await call("activate_license");
  expect(activated.status).toBe(200);
  expect(await activated.json()).toEqual({ success: true, license: "valid" });
  const checked = await call("check_license", { url: "http://LICENSED.example.org/" });
  expect(checked.status).toBe(200);
  expect(await checked.json()).toEqual({ success: true, license: "valid", expires: "lifetime" });
  const capped = await call("activate_license", { url: "https://second.example.org" });
  expect(capped.status).toBe(200);
  expect(await capped.json()).toEqual({
    success: false,
    license: "invalid",
    error: "no_activations_left",
  });
  const updated = await call("get_version", { url: "http://LICENSED.example.org/" });
  expect(updated.status).toBe(200);
  expect(updated.headers.get("cache-control")).toBe("private, no-store");
  const data = await updated.json<typeof noPackage>();
  expect(data).toEqual({ ...noPackage, package: data.package, download_link: data.package });
  expect(
    await (await call("get_version", { url: "https://unlicensed.example.org" })).json(),
  ).toEqual(noPackage);
  expect(
    await (await call("get_version", { url: "https://user@licensed.example.org" })).json(),
  ).toEqual(noPackage);
  expect(data.package).toMatch(new RegExp(`^${origin}/download/edd/v1\\.`));
  const download = await SELF.fetch(data.package);
  expect(download.status).toBe(200);
  expect(new TextDecoder().decode(await download.arrayBuffer())).toBe(zip);
  const deactivated = await call("deactivate_license");
  expect(deactivated.status).toBe(200);
  expect(await deactivated.json()).toEqual({ success: true, license: "deactivated" });
  expect((await call("deactivate_license")).status).toBe(404);
  expect(await (await call("get_version")).json()).toEqual(noPackage);
  expect(await (await call("check_license")).json()).toMatchObject({ license: "site_inactive" });
  expect((await SELF.fetch(data.package)).status).toBe(403);
});

it("returns boolean activation refusals and version metadata for an expired license", async () => {
  connectEdge();
  const expires = "2000-01-01T00:00:00.000Z";
  const missing = await edge.fetch(request("activate_license", { license: "unknown" }), edgeEnv);
  expect(missing.status).toBe(200);
  expect(await missing.json()).toEqual({ success: false, license: "invalid", error: "missing" });
  expect((await edge.fetch(request("activate_license"), edgeEnv)).status).toBe(200);
  await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
    .bind(expires, license)
    .run();
  try {
    const activation = await edge.fetch(request("activate_license"), edgeEnv);
    expect(activation.status).toBe(200);
    expect(await activation.json()).toEqual({
      success: false,
      license: "invalid",
      error: "expired",
      expires,
    });
    expect(await (await edge.fetch(request("get_version"), edgeEnv)).json()).toEqual(noPackage);
    const checked = await edge.fetch(request("check_license"), edgeEnv);
    expect(checked.status).toBe(200);
    expect(await checked.json()).toEqual({ success: true, license: "expired", expires });
  } finally {
    await env.DB.prepare("UPDATE licenses SET paid_until = NULL WHERE id = ?").bind(license).run();
    expect((await edge.fetch(request("deactivate_license"), edgeEnv)).status).toBe(200);
  }
});

it("passes the original legacy GET, unknown items and disabled requests through", async () => {
  const get = new Request(`${legacyOrigin}/?edd_action=package_download&token=synthetic`);
  const unknown = request("get_version", { item_id: "102" });
  const disabled = request("activate_license");
  const checkout = request("purchase", { "cart[]": "synthetic" });
  const longCheckout = request("purchase", { note: "x".repeat(20_000) });
  const plainCheckout = request("purchase", {}, "http://shop.example");
  const expected = [get, unknown, disabled, checkout, longCheckout, plainCheckout];
  const fetchOrigin = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const actual = new Request(input, init);
    expect(actual.url).toBe(expected.shift()?.url);
    expect(actual.headers.get("authorization")).toBeNull();
    return new Response(await actual.arrayBuffer(), { status: 202 });
  });
  expect((await edge.fetch(get, edgeEnv)).status).toBe(202);
  const body = new TextDecoder().decode(await unknown.clone().arrayBuffer());
  expect(await (await edge.fetch(unknown, edgeEnv)).text()).toBe(body);
  expect((await edge.fetch(disabled, { ...edgeEnv, EDD_LEGACY_ENABLED: "false" })).status).toBe(
    202,
  );
  const checkoutBody = new TextDecoder().decode(await checkout.clone().arrayBuffer());
  expect(await (await edge.fetch(checkout, edgeEnv)).text()).toBe(checkoutBody);
  const longCheckoutBody = new TextDecoder().decode(await longCheckout.clone().arrayBuffer());
  expect(await (await edge.fetch(longCheckout, edgeEnv)).text()).toBe(longCheckoutBody);
  expect((await edge.fetch(plainCheckout, edgeEnv)).status).toBe(202);
  expect(fetchOrigin).toHaveBeenCalledTimes(6);
});

it("rejects ambiguous forms, excessive bodies and insecure matching origins", async () => {
  const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
  const prefix = "edd_action=get_version&item_id=101";
  for (const [body, status] of [
    [`${prefix}&item%5Fid=102`, 400],
    ["edd.action=get_version&item_id=101", 400],
    [`${prefix}&license%5B%5D=key`, 400],
    [`${prefix}&license=%ff`, 400],
    [`${prefix}&license=${"x".repeat(16_384)}`, 413],
  ] as const) {
    const response = await edge.fetch(
      new Request(legacyOrigin, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      }),
      edgeEnv,
    );
    expect(response.status).toBe(status);
  }
  expect(
    (await edge.fetch(request("get_version", {}, "http://shop.example"), edgeEnv)).status,
  ).toBe(400);
  expect(
    (await edge.fetch(request("get_version", {}, `${legacyOrigin}/?item_id=102`), edgeEnv)).status,
  ).toBe(400);
  expect(upstream).not.toHaveBeenCalled();
});

it("rejects API redirects and download links on a different origin", async () => {
  const redirect = Response.redirect("https://elsewhere.example/", 307);
  const offsite = "https://elsewhere.example/download/edd/v1.synthetic";
  const fetchApi = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(redirect)
    .mockResolvedValueOnce(
      Response.json({ ...noPackage, package: offsite, download_link: offsite }),
    );
  for (let i = 0; i < 2; i += 1) {
    const response = await edge.fetch(request("get_version"), edgeEnv);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ success: false, license: "failed" });
  }
  expect(fetchApi).toHaveBeenCalledTimes(2);
});
