import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { generateApiKey, hashApiKey, verifyDownload } from "@ownkey/core";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { dashboard, keyPath, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, callTool, mcp, origin, seedCatalog, seedSeller, upload } from "./helpers";

import { activations, seedLicense, seedWorld } from "./lemonsqueezy";

const connectionIp = "198.51.100.42";
const client = "203.0.113.25";
const license = "SYNTHETIC-PROXY-KEY";
const routes = {
  rest: { path: "/v1/products/prd_unknown/update", body: { key: license } },
  wp: { path: "/wp/v1/prd_unknown/update", body: { license } },
};

async function issueProxy(admin: string) {
  const response = await api(admin, "POST", "/v1/api-keys", { name: "Test proxy", scope: "proxy" });
  expect(response.status).toBe(200);
  expect(response.body.scope).toBe("proxy");
  return response.body as { id: string; key: string };
}

function limiters(denied?: "ip" | "key" | "proxy") {
  return {
    PUBLIC_IP_LIMIT: { limit: vi.fn(async (_: { key: string }) => ({ success: denied !== "ip" })) },
    PUBLIC_KEY_LIMIT: {
      limit: vi.fn(async (_: { key: string }) => ({ success: denied !== "key" })),
    },
    PUBLIC_PROXY_LIMIT: {
      limit: vi.fn(async (_: { key: string }) => ({ success: denied !== "proxy" })),
    },
  };
}

async function releaseFixture(suffix: string) {
  const seller = await seedSeller();
  const { product, plan } = await seedCatalog(seller, suffix);
  const release = await api(seller.admin, "POST", "/v1/releases", {
    product: product.id,
    version: "1.2.3",
  });
  const bytes = new TextEncoder().encode("synthetic archive");
  const asset = await upload(seller.admin, release.body.id, "plugin.zip", bytes);
  const variant = await upload(
    seller.admin,
    release.body.id,
    "plugin-personal.zip",
    bytes,
    [plan.id],
    "plugin.zip",
  );
  expect([release.status, asset.status, variant.status]).toEqual([200, 200, 200]);
  return {
    seller,
    product: product.id as string,
    plan: plan.id as string,
    asset: asset.body.id as string,
    variant: variant.body.id as string,
    latest: `/v1/products/${product.id}/releases/latest`,
    link: `/v1/assets/${variant.body.id}/download-link`,
    yank: `/v1/releases/${release.body.id}/yank`,
  };
}

async function sellerRequest(
  path: string,
  key: string | null,
  registered: string,
  {
    method = "GET",
    body,
    forwarded,
    background = false,
    limits = limiters(),
    db = env.DB,
    originHeader,
    eddKey,
  }: {
    method?: string;
    body?: string;
    forwarded?: string | undefined;
    background?: boolean;
    limits?: ReturnType<typeof limiters>;
    db?: D1Database;
    originHeader?: string;
    eddKey?: string;
  } = {},
) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(origin + path, {
      method,
      headers: {
        "CF-Connecting-IP": connectionIp,
        ...(key === null ? {} : { Authorization: `Bearer ${key}` }),
        ...(forwarded === undefined ? {} : { "X-Ownkey-Client-IP": forwarded }),
        ...(background ? { "X-Ownkey-Traffic": "background" } : {}),
        ...(originHeader === undefined ? {} : { Origin: originHeader }),
      },
      ...(body === undefined ? {} : { body }),
    }),
    {
      ...env,
      ...limits,
      DB: db,
      TRUSTED_PROXY_KEY_SHA256: await hashApiKey(registered),
      ...(eddKey ? { EDD_LEGACY_PROXY_KEY_SHA256: await hashApiKey(eddKey) } : {}),
    },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

describe("registered proxy seller operations", () => {
  it("selects the seller's plan archive and mints an unbound link with an omitted or null license", async () => {
    const fixture = await releaseFixture("-proxy");
    const { key } = await issueProxy(fixture.seller.admin);
    const latest = await sellerRequest(fixture.latest, key, key);
    expect(latest.status).toBe(200);
    expect(await latest.json()).toMatchObject({
      release: { version: "1.2.3" },
      asset: { id: fixture.asset },
    });
    const selected = await sellerRequest(`${fixture.latest}?plan=${fixture.plan}`, key, key);
    expect(selected.status).toBe(200);
    expect(await selected.json()).toMatchObject({ asset: { id: fixture.variant } });
    for (const input of [{ method: "POST" }, { method: "POST", body: '{"license_id":null}' }]) {
      const link = await sellerRequest(fixture.link, key, key, input);
      expect(link.status).toBe(200);
      expect(link.headers.get("Cache-Control")).toBe("no-store");
      const { url, expires_at } = await link.json<{ url: string; expires_at: string }>();
      expect(
        await verifyDownload(
          env.DOWNLOAD_HMAC_KEY,
          new URL(url).pathname.slice("/download/".length),
          Math.floor(Date.now() / 1000),
        ),
      ).toEqual({
        ok: true,
        claim: {
          assetId: fixture.variant,
          licenseId: null,
          expiresAt: Date.parse(expires_at) / 1000,
        },
      });
      const archive = await SELF.fetch(url);
      expect(archive.status).toBe(200);
      expect(await archive.text()).toBe("synthetic archive");
    }
    expect((await api(fixture.seller.admin, "POST", fixture.yank)).status).toBe(200);
    expect((await sellerRequest(fixture.link, key, key, { method: "POST" })).status).toBe(403);
  });

  it("keeps a registered EDD proxy out of release operations, admin routes and MCP", async () => {
    const fixture = await releaseFixture("-edd-proxy");
    const shared = (await issueProxy(fixture.seller.admin)).key;
    const dedicated = (await issueProxy(fixture.seller.admin)).key;
    const limits = limiters();
    const options = { eddKey: dedicated, forwarded: client, limits };
    for (const [method, path] of [
      ["GET", fixture.latest],
      ["POST", fixture.link],
      ["POST", fixture.yank],
      ["POST", "/mcp"],
    ] as const) {
      const denied = await sellerRequest(path, dedicated, shared, { ...options, method });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: "forbidden" } });
    }
    expect(limits.PUBLIC_PROXY_LIMIT.limit).not.toHaveBeenCalled();
    expect(limits.PUBLIC_IP_LIMIT.limit).not.toHaveBeenCalled();
    expect((await sellerRequest(fixture.latest, shared, shared, options)).status).toBe(200);
    expect(
      (await sellerRequest(fixture.link, shared, shared, { ...options, method: "POST" })).status,
    ).toBe(200);
  });

  it("refuses foreign products and assets, bound links, other operations and MCP", async () => {
    const fixture = await releaseFixture("-proxy-owner");
    const foreign = await releaseFixture("-proxy-foreign");
    const { key } = await issueProxy(fixture.seller.admin);
    expect((await sellerRequest(foreign.latest, key, key)).status).toBe(404);
    expect((await sellerRequest(foreign.link, key, key, { method: "POST" })).status).toBe(404);
    const bound = await sellerRequest(fixture.link, key, key, {
      method: "POST",
      body: '{"license_id":"lic_synthetic"}',
    });
    expect(bound.status).toBe(403);
    expect(await bound.json()).toMatchObject({
      error: { code: "forbidden", message: "A proxy can only request a link without a license" },
    });
    expect((await sellerRequest("/v1/releases", key, key)).status).toBe(403);
    expect((await sellerRequest(fixture.yank, key, key, { method: "POST" })).status).toBe(403);
    expect((await sellerRequest("/mcp", key, key, { method: "POST" })).status).toBe(403);
  });

  it("preserves auth failures and direct access when the proxy limiter denies", async () => {
    const fixture = await releaseFixture("-proxy-auth");
    const proxy = await issueProxy(fixture.seller.admin);
    const unregistered = await issueProxy(fixture.seller.admin);
    const wrongMode = proxy.key.replace("ok_test_", "ok_live_");
    for (const [key, registered, status, code] of [
      [null, proxy.key, 401, "missing_key"],
      ["invalid", proxy.key, 401, "invalid_key"],
      [wrongMode, wrongMode, 401, "wrong_key_mode"],
      [unregistered.key, proxy.key, 403, "forbidden"],
    ] as const) {
      const response = await sellerRequest(fixture.latest, key, registered);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
    }
    expect(
      (await api(fixture.seller.admin, "POST", `/v1/api-keys/${proxy.id}/revoke`)).status,
    ).toBe(200);
    const revoked = await sellerRequest(fixture.latest, proxy.key, proxy.key, {
      forwarded: client,
    });
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toMatchObject({ error: { code: "invalid_key" } });
    const limits = limiters("proxy");
    expect(
      (await sellerRequest(fixture.latest, fixture.seller.read, proxy.key, { limits })).status,
    ).toBe(200);
    for (const [key, status] of [
      [fixture.seller.admin, 200],
      [fixture.seller.read, 403],
    ] as const) {
      expect(
        (await sellerRequest(fixture.link, key, proxy.key, { method: "POST", limits })).status,
      ).toBe(status);
    }
    expect(limits.PUBLIC_PROXY_LIMIT.limit).not.toHaveBeenCalled();
    expect(limits.PUBLIC_IP_LIMIT.limit).not.toHaveBeenCalled();
  });

  it("admits a registered bearer before D1 and shares the forwarded IP bucket with public requests", async () => {
    const { key } = await issueProxy((await seedSeller()).admin);
    const path = "/v1/products/prd_unknown/releases/latest";
    const prepare = vi.fn(() => {
      throw new Error("A refused request must not reach the database");
    });
    const db = new Proxy(env.DB, {
      get: (target, property) => (property === "prepare" ? prepare : Reflect.get(target, property)),
    });
    const limits = limiters("proxy");
    expect((await sellerRequest(path, key, key, { limits, db })).status).toBe(429);
    expect((await sellerRequest(path, key, key, { limits, db, originHeader: origin })).status).toBe(
      403,
    );
    expect(limits.PUBLIC_PROXY_LIMIT.limit).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();

    const ipLimits = limiters("ip");
    await update("rest", ipLimits, { ip: client });
    expect(
      (await sellerRequest(path, key, key, { limits: ipLimits, forwarded: "::ffff:203.0.113.25" }))
        .status,
    ).toBe(429);
    expect(ipLimits.PUBLIC_IP_LIMIT.limit.mock.calls).toHaveLength(2);
    expect(ipLimits.PUBLIC_IP_LIMIT.limit.mock.calls[0]).toEqual(
      ipLimits.PUBLIC_IP_LIMIT.limit.mock.calls[1],
    );
    expect(ipLimits.PUBLIC_KEY_LIMIT.limit).toHaveBeenCalledOnce();
    await update("rest", ipLimits);
    for (const forwarded of [undefined, "invalid"]) {
      expect((await sellerRequest(path, key, key, { limits: ipLimits, forwarded })).status).toBe(
        429,
      );
    }
    expect(ipLimits.PUBLIC_IP_LIMIT.limit.mock.calls.slice(2)).toEqual(
      Array(3).fill(ipLimits.PUBLIC_IP_LIMIT.limit.mock.calls[2]),
    );
    expect(ipLimits.PUBLIC_PROXY_LIMIT.limit).toHaveBeenCalledTimes(3);
  });
});

describe("registered proxy background quota", () => {
  it.each(["ip", "key", "proxy"] as const)(
    "keeps archive delivery and foreground validation available after background %s exhaustion",
    async (bucket) => {
      const fixture = await releaseFixture(`-background-${bucket}`);
      const { key } = await issueProxy(fixture.seller.admin);
      const limits = limiters();
      const counts = new Map<string, number>();
      const limit = async ({ key }: { key: string }) => {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return { success: count <= 2 };
      };
      const binding = {
        ip: limits.PUBLIC_IP_LIMIT,
        key: limits.PUBLIC_KEY_LIMIT,
        proxy: limits.PUBLIC_PROXY_LIMIT,
      }[bucket];
      binding.limit.mockImplementation(limit);

      const options = { forwarded: client, limits };
      const background = { ...options, background: true, method: "POST" };
      const validate = `/v1/products/${fixture.product}/licenses/validate`;
      const shadowUpdate = () =>
        sellerRequest(`/wp/v1/${fixture.product}/update`, key, key, {
          ...background,
          body: JSON.stringify({ license }),
        });
      const validation = { method: "POST", body: JSON.stringify({ key: license }) };
      expect((await shadowUpdate()).status).toBe(200);
      expect(
        (await sellerRequest(validate, key, key, { ...validation, ...background })).status,
      ).toBe(200);
      const denied = await shadowUpdate();
      expect(denied.status).toBe(429);
      expect(await denied.json()).toMatchObject({ success: false });
      const deniedValidate = await sellerRequest(validate, key, key, {
        ...validation,
        ...background,
      });
      expect(deniedValidate.status).toBe(429);
      expect(await deniedValidate.json()).toMatchObject({ error: { code: "rate_limited" } });

      if (bucket !== "key") {
        const mirror = await sellerRequest(
          `/v1/products/${fixture.product}/licenses/lemon-activation-mirror`,
          key,
          key,
          {
            ...options,
            method: "POST",
            body: JSON.stringify({ action: "deactivate", key: license, instance_id: "synthetic" }),
          },
        );
        expect(mirror.status).toBe(429);
        expect(await mirror.json()).toMatchObject({ error: { code: "rate_limited" } });
      }

      expect((await sellerRequest(fixture.latest, key, key, options)).status).toBe(200);
      const link = await sellerRequest(fixture.link, key, key, { ...options, method: "POST" });
      expect(link.status).toBe(200);
      const { url } = await link.json<{ url: string }>();
      expect(await (await SELF.fetch(url)).text()).toBe("synthetic archive");

      if (bucket === "key") {
        expect(
          (await sellerRequest(validate, key, key, { ...options, ...validation })).status,
        ).toBe(200);
      } else {
        expect(
          (await sellerRequest(fixture.latest, key, key, { ...options, background: true })).status,
        ).toBe(429);
      }
    },
  );

  it("keeps marked public requests on the ordinary quota without a registered proxy bearer", async () => {
    const seller = await seedSeller();
    const registered = await issueProxy(seller.admin);
    const unregistered = await issueProxy(seller.admin);
    const revoked = await issueProxy(seller.admin);
    expect((await api(seller.admin, "POST", `/v1/api-keys/${revoked.id}/revoke`)).status).toBe(200);
    const limits = limiters();
    const counts = new Set<string>();
    limits.PUBLIC_IP_LIMIT.limit.mockImplementation(async ({ key }) => {
      const success = !counts.has(key);
      counts.add(key);
      return { success };
    });
    const path = "/v1/products/prd_unknown/licenses/validate";
    const options = { method: "POST", body: JSON.stringify({ key: license }), limits };
    expect((await sellerRequest(path, null, registered.key, options)).status).toBe(200);
    for (const [bearer, trusted] of [
      [null, registered.key],
      [unregistered.key, registered.key],
      [seller.admin, seller.admin],
      [revoked.key, revoked.key],
    ] as const) {
      const response = await sellerRequest(path, bearer, trusted, {
        ...options,
        background: true,
        forwarded: client,
      });
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: "rate_limited" } });
    }
  });
});

type Limits = ReturnType<typeof limiters>;

async function update(
  route: keyof typeof routes,
  limits: Partial<Limits>,
  {
    key,
    forwarded,
    ip = connectionIp,
    trustedKey,
    eddKey,
    db = env.DB,
    withoutLicense = false,
  }: {
    key?: string | undefined;
    forwarded?: string | undefined;
    ip?: string;
    trustedKey?: string;
    eddKey?: string;
    db?: D1Database;
    withoutLicense?: boolean;
  } = {},
) {
  const { path, body } = routes[route];
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(origin + path, {
      method: "POST",
      headers: {
        "CF-Connecting-IP": ip,
        ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }),
        ...(forwarded === undefined ? {} : { "X-Ownkey-Client-IP": forwarded }),
      },
      body: withoutLicense ? "{}" : JSON.stringify(body),
    }),
    {
      ...env,
      ...limits,
      DB: db,
      ...(trustedKey ? { TRUSTED_PROXY_KEY_SHA256: await hashApiKey(trustedKey) } : {}),
      ...(eddKey ? { EDD_LEGACY_PROXY_KEY_SHA256: await hashApiKey(eddKey) } : {}),
    },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

describe("registered WordPress Lemon compatibility", () => {
  it("reports another product only to the registered proxy for the same seller", async () => {
    const world = await seedWorld();
    const { id, key } = await seedLicense(world, { key: "3F2504E0-4F89-41D3-9A0C-0305E82C3301" });
    await env.DB.prepare("UPDATE licenses SET source = 'lemonsqueezy' WHERE id = ?").bind(id).run();
    const { product: other } = await seedCatalog(world.seller, "-wrong-product");
    const outsider = await seedSeller();
    const { product: outside } = await seedCatalog(outsider, "-outside-product");
    const proxy = (await issueProxy(world.seller.admin)).key;
    const outsideProxy = (await issueProxy(outsider.admin)).key;
    const unknown = "C56A4180-65AA-42EC-A945-5FD21DEC0538";
    const url = "https://legacy.example.com/";
    const wp = async (
      product: string,
      action: string,
      license: string,
      bearer: string | null,
      registered = proxy,
      options: { forwarded?: string; originHeader?: string } = {},
    ) => {
      const res = await sellerRequest(`/wp/v1/${product}/${action}`, bearer, registered, {
        ...options,
        method: "POST",
        body: JSON.stringify({ license, url, instance_id: "legacy-instance-test" }),
      });
      return { status: res.status, body: await res.json() };
    };
    expect((await wp(world.product.id, "activate", key, proxy)).status).toBe(200);
    await env.DB.prepare(
      "UPDATE activations SET instance_id = 'legacy-instance-test' WHERE license_id = ?",
    )
      .bind(id)
      .run();
    expect(await wp(world.product.id, "activate", key, proxy)).toEqual({
      status: 200,
      body: { success: true, instance_id: "legacy-instance-test" },
    });

    for (const action of ["activate", "update"]) {
      const mismatch = {
        status: 400,
        body: { success: false, error: "This license key is for a different product." },
      };
      const unknownReply = {
        status: 400,
        body: {
          success: false,
          error: action === "activate" ? "license_key not found." : "Invalid license_key",
        },
      };
      expect(await wp(other.id, action, key.toLowerCase(), proxy)).toEqual(mismatch);
      expect(await wp(other.id, action, key, proxy, proxy, { forwarded: client })).toEqual(
        mismatch,
      );
      expect(await wp(other.id, action, unknown, proxy)).toEqual(unknownReply);
      expect(await wp(other.id, action, key, null)).toEqual(unknownReply);
      expect(await wp(other.id, action, key, outsideProxy)).toEqual(unknownReply);
      expect(
        await wp(other.id, action, key, proxy, proxy, { originHeader: "https://example.com" }),
      ).toEqual(unknownReply);
      expect(await wp(other.id, action, key, outsideProxy, outsideProxy)).toEqual(unknownReply);
      expect(await wp(outside.id, action, key, outsideProxy, outsideProxy)).toEqual(unknownReply);
      expect(await wp(outside.id, action, key, proxy)).toEqual(unknownReply);
    }

    const validate = `/v1/products/${other.id}/licenses/validate`;
    const known = await api(null, "POST", validate, { key });
    const missing = await api(null, "POST", validate, { key: unknown });
    expect({ status: known.status, body: known.body }).toEqual({
      status: missing.status,
      body: missing.body,
    });
    expect(known.status).toBe(200);
    expect(known.body.status).toBe("not_found");
    const rows = await activations(id);
    expect(await wp(other.id, "deactivate", key, proxy)).toEqual({
      status: 400,
      body: { success: false, error: "license_key not found." },
    });
    expect(await activations(id)).toEqual(rows);
  });

  it("reuses a supplied Lemon alias for its site and reports an actual release to the proxy", async () => {
    const world = await seedWorld();
    const { id, key } = await seedLicense(world, {
      key: "A56A4180-65AA-42EC-A945-5FD21DEC0538",
      limit: null,
    });
    await env.DB.prepare("UPDATE licenses SET source = 'lemonsqueezy' WHERE id = ?").bind(id).run();
    const proxy = (await issueProxy(world.seller.admin)).key;
    const site = "https://compat.example.com/legacy/";
    const otherSite = "https://other.example.com/";
    const action = async (
      action: string,
      instance_id: string,
      url: string,
      bearer: string | null = proxy,
    ) => {
      const res = await sellerRequest(`/wp/v1/${world.product.id}/${action}`, bearer, proxy, {
        method: "POST",
        body: JSON.stringify({ license: key, instance_id, url }),
      });
      expect(res.status).toBe(200);
      return res.json();
    };
    const alias = "other-lemon-instance";
    const original = await action("activate", "", site);
    await env.DB.prepare(
      `INSERT INTO lemon_instance_ids (id, seller_id, license_id, instance_id, activation_id)
       SELECT 'lai_fixture_alias', seller_id, license_id, ?, id FROM activations WHERE license_id = ?`,
    )
      .bind(alias, id)
      .run();

    expect(await action("activate", alias, "http://www.compat.example.com/legacy")).toEqual({
      success: true,
      instance_id: alias,
    });
    expect(await action("activate", alias, site, null)).toEqual(original);
    const other = await action("activate", alias, otherSite);
    expect(other).toEqual({ success: true, instance_id: expect.any(String) });
    expect(other).not.toEqual({ success: true, instance_id: alias });
    expect(await action("deactivate", alias, "")).toEqual({ success: true, deactivated: true });
    expect(await action("deactivate", alias, "")).toEqual({ success: true, deactivated: false });
    expect(await action("deactivate", "unknown-instance", "")).toEqual({
      success: true,
      deactivated: false,
    });
    expect(await action("deactivate", alias, "", null)).toEqual({ success: true });
    expect(await action("activate", alias, site)).toEqual(original);
  });
});

describe("public forwarding", () => {
  it.each(["rest", "wp"] as const)("trusts only a current proxy key in %s", async (route) => {
    const seller = await seedSeller();
    const otherSeller = await seedSeller();
    const proxy = await issueProxy(seller.admin);
    const dedicated = await issueProxy(seller.admin);
    const revoked = await issueProxy(seller.admin);
    expect((await api(seller.admin, "POST", `/v1/api-keys/${revoked.id}/revoke`)).status).toBe(200);

    const direct = limiters();
    const directResponse = await update(route, direct);
    const directBody = await directResponse.json();
    expect(directResponse.status).toBe(200);

    const fallback = limiters();
    const untrusted = [
      undefined,
      seller.read,
      seller.admin,
      dedicated.key,
      revoked.key,
      (await issueProxy(otherSeller.admin)).key,
      generateApiKey("test"),
      proxy.key.replace("ok_test_", "ok_live_"),
    ];
    for (const key of untrusted) {
      const response = await update(route, fallback, {
        key,
        forwarded: client,
        trustedKey: proxy.key,
        eddKey: dedicated.key,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(directBody);
    }
    expect(fallback.PUBLIC_IP_LIMIT.limit.mock.calls).toEqual(
      Array(untrusted.length).fill(direct.PUBLIC_IP_LIMIT.limit.mock.calls[0]),
    );
    expect(fallback.PUBLIC_KEY_LIMIT.limit.mock.calls).toEqual(
      Array(untrusted.length).fill(direct.PUBLIC_KEY_LIMIT.limit.mock.calls[0]),
    );
    expect(fallback.PUBLIC_PROXY_LIMIT.limit).not.toHaveBeenCalled();

    for (const key of [revoked.key, proxy.key.replace("ok_test_", "ok_live_")]) {
      const registered = limiters();
      const response = await update(route, registered, { key, forwarded: client, trustedKey: key });
      expect(await response.json()).toEqual(directBody);
      expect(registered.PUBLIC_IP_LIMIT.limit.mock.calls).toEqual(
        direct.PUBLIC_IP_LIMIT.limit.mock.calls,
      );
    }

    const forwarded = limiters();
    const clientDirect = limiters();
    expect((await update(route, clientDirect, { ip: client })).status).toBe(200);
    const accepted = await update(route, forwarded, {
      key: proxy.key,
      trustedKey: proxy.key,
      eddKey: dedicated.key,
      forwarded: client,
    });
    expect(accepted.status).toBe(200);
    expect(forwarded.PUBLIC_IP_LIMIT.limit.mock.calls).toEqual(
      clientDirect.PUBLIC_IP_LIMIT.limit.mock.calls,
    );
    expect(forwarded.PUBLIC_IP_LIMIT.limit.mock.calls).not.toEqual(
      direct.PUBLIC_IP_LIMIT.limit.mock.calls,
    );
    expect(forwarded.PUBLIC_KEY_LIMIT.limit.mock.calls).toEqual(
      direct.PUBLIC_KEY_LIMIT.limit.mock.calls,
    );
    expect(forwarded.PUBLIC_PROXY_LIMIT.limit).toHaveBeenCalledOnce();
  });

  it("uses one bucket across mounts, equivalent addresses and direct requests", async () => {
    const seller = await seedSeller();
    const proxy = await issueProxy(seller.admin);
    const other = await issueProxy(seller.admin);
    const limits = limiters();
    await update("rest", limits, {
      key: proxy.key,
      trustedKey: proxy.key,
      forwarded: "2001:0DB8:0:0:0:0:0:42",
    });
    await update("wp", limits, {
      key: proxy.key,
      trustedKey: proxy.key,
      forwarded: "2001:db8::42",
    });
    await update("rest", limits, { ip: "2001:db8::42" });
    await update("rest", limits, {
      key: proxy.key,
      trustedKey: proxy.key,
      forwarded: "::ffff:203.0.113.25",
    });
    await update("wp", limits, { key: other.key, trustedKey: other.key, forwarded: client });
    const ips = limits.PUBLIC_IP_LIMIT.limit.mock.calls;
    expect(ips.slice(0, 3)).toEqual(Array(3).fill(ips[0]));
    expect(ips[3]).toEqual(ips[4]);
    const proxies = limits.PUBLIC_PROXY_LIMIT.limit.mock.calls;
    expect(proxies.slice(0, 3)).toEqual(Array(3).fill(proxies[0]));
    expect(proxies[3]).not.toEqual(proxies[0]);
  });

  it("uses the connection IP when the proxy omits an address or sends an invalid one", async () => {
    const { key } = await issueProxy((await seedSeller()).admin);
    const limits = limiters();
    await update("rest", limits);
    const inputs = [
      undefined,
      "",
      "dead.beef",
      "203.0.113.25, 203.0.113.26",
      "203.0.113.025",
      "203.0.113",
      "203.0.113.256",
      "203.0.113.25:443",
      "[2001:db8::42]",
      "fe80::1%eth0",
      "2001:db8:::1",
    ];
    for (const forwarded of inputs) {
      expect((await update("rest", limits, { key, trustedKey: key, forwarded })).status).toBe(200);
    }
    const ips = limits.PUBLIC_IP_LIMIT.limit.mock.calls;
    expect(ips).toEqual(Array(inputs.length + 1).fill(ips[0]));
    expect(limits.PUBLIC_PROXY_LIMIT.limit).not.toHaveBeenCalled();
  });

  it.each(["ip", "key"] as const)("returns 429 when the %s bucket denies", async (bucket) => {
    const { key } = await issueProxy((await seedSeller()).admin);
    for (const route of ["rest", "wp"] as const) {
      const limits = limiters(bucket);
      const response = await update(route, limits, { key, trustedKey: key, forwarded: client });
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject(
        route === "rest" ? { error: { code: "rate_limited" } } : { success: false },
      );
      for (const binding of Object.values(limits)) expect(binding.limit).toHaveBeenCalledOnce();
    }
  });

  it.each(["rest", "wp"] as const)("checks both admission paths before D1 in %s", async (route) => {
    const { key } = await issueProxy((await seedSeller()).admin);
    const prepare = vi.fn(() => {
      throw new Error("A refused request must not reach the database");
    });
    const db = new Proxy(env.DB, {
      get: (target, property) => (property === "prepare" ? prepare : Reflect.get(target, property)),
    });
    const direct = limiters("ip");
    const unregistered = await update(route, direct, {
      key: generateApiKey("test"),
      trustedKey: key,
      forwarded: client,
      db,
    });
    expect(unregistered.status).toBe(429);
    expect(direct.PUBLIC_IP_LIMIT.limit).toHaveBeenCalledOnce();
    expect(direct.PUBLIC_PROXY_LIMIT.limit).not.toHaveBeenCalled();
    const proxy = limiters("proxy");
    const exhausted = await update(route, proxy, { key, trustedKey: key, forwarded: client, db });
    expect(exhausted.status).toBe(429);
    expect(proxy.PUBLIC_PROXY_LIMIT.limit).toHaveBeenCalledOnce();
    expect(proxy.PUBLIC_IP_LIMIT.limit).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it("admits 400 forwarded addresses and limits 400 requests from one address", async () => {
    const { key } = await issueProxy((await seedSeller()).admin);
    const send = (forwarded: string) =>
      update("rest", {}, { key, trustedKey: key, forwarded, withoutLicense: true });
    const distinct = await Promise.all(
      Array.from({ length: 400 }, (_, i) => send(`2001:db8:1::${(i + 1).toString(16)}`)),
    );
    expect(distinct.map(({ status }) => status)).toEqual(Array(400).fill(200));
    const repeated = await Promise.all(Array.from({ length: 400 }, () => send("2001:db8:2::1")));
    expect(repeated.map(({ status }) => status).sort()).toEqual([
      ...Array(120).fill(200),
      ...Array(280).fill(429),
    ]);
  });

  it("allows an admin to issue proxy keys through the dashboard and CLI REST path", async () => {
    const seller = await seedSeller();
    const proxy = await issueProxy(seller.admin);
    const cookie = await signIn(await seedDashboardUser());
    const issued = await dashboard(`${keyPath}create`, {
      cookie,
      body: { name: "Dashboard proxy", scope: "proxy" },
    });
    expect(issued.status).toBe(200);
    expect(await issued.json()).toMatchObject({
      scope: "proxy",
      key: expect.stringMatching(/^ok_test_/),
    });

    const listed = await api(seller.admin, "GET", "/v1/api-keys");
    expect(listed.body.api_keys).toContainEqual(
      expect.objectContaining({ id: proxy.id, scope: "proxy" }),
    );
    expect(listed.text).not.toContain(proxy.key);
    expect((await api(proxy.key, "GET", "/v1/licenses/lic_unknown")).status).toBe(403);
    expect(
      (await api(proxy.key, "POST", "/v1/api-keys", { name: "Denied", scope: "admin" })).status,
    ).toBe(403);
    expect((await api(proxy.key, "POST", "/v1/assets/ast_unknown/download-link", {})).status).toBe(
      403,
    );
    expect((await mcp(proxy.key, "tools/list")).status).toBe(403);

    const refused = await callTool(seller.admin, "apiKeys_create", {
      name: "Denied",
      scope: "proxy",
    });
    expect(refused.data).toMatchObject({ error: { code: "invalid_input" } });
    const allowed = await callTool(seller.admin, "apiKeys_create", {
      name: "Allowed",
      scope: "read",
    });
    expect(allowed.data).toMatchObject({ scope: "read", key: expect.stringMatching(/^ok_test_/) });
  });
});
