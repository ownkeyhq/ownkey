import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { generateApiKey } from "@ownkey/core";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { dashboard, keyPath, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, callTool, mcp, origin, seedSeller } from "./helpers";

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

type Limits = ReturnType<typeof limiters>;

async function update(
  route: keyof typeof routes,
  limits: Limits,
  {
    key,
    forwarded,
    ip = connectionIp,
  }: { key?: string | undefined; forwarded?: string | undefined; ip?: string } = {},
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
      body: JSON.stringify(body),
    }),
    { ...env, ...limits },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

describe("public forwarding", () => {
  it.each(["rest", "wp"] as const)("trusts only a current proxy key in %s", async (route) => {
    const seller = await seedSeller();
    const proxy = await issueProxy(seller.admin);
    const revoked = await issueProxy(seller.admin);
    expect((await api(seller.admin, "POST", `/v1/api-keys/${revoked.id}/revoke`)).status).toBe(200);

    const direct = limiters();
    const directResponse = await update(route, direct);
    const directBody = await directResponse.json();
    expect(directResponse.status).toBe(200);

    const fallback = limiters();
    for (const key of [
      undefined,
      seller.read,
      seller.admin,
      revoked.key,
      generateApiKey("test"),
      proxy.key.replace("ok_test_", "ok_live_"),
    ]) {
      const response = await update(route, fallback, { key, forwarded: client });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(directBody);
    }
    expect(fallback.PUBLIC_IP_LIMIT.limit.mock.calls).toEqual(
      Array(6).fill(direct.PUBLIC_IP_LIMIT.limit.mock.calls[0]),
    );
    expect(fallback.PUBLIC_PROXY_LIMIT.limit).not.toHaveBeenCalled();

    const forwarded = limiters();
    const clientDirect = limiters();
    expect((await update(route, clientDirect, { ip: client })).status).toBe(200);
    expect((await update(route, forwarded, { key: proxy.key, forwarded: client })).status).toBe(
      200,
    );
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
    await update("rest", limits, { key: proxy.key, forwarded: "2001:0DB8:0:0:0:0:0:42" });
    await update("wp", limits, { key: proxy.key, forwarded: "2001:db8::42" });
    await update("rest", limits, { ip: "2001:db8::42" });
    await update("rest", limits, { key: proxy.key, forwarded: "::ffff:203.0.113.25" });
    await update("wp", limits, { key: other.key, forwarded: client });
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
      expect((await update("rest", limits, { key, forwarded })).status).toBe(200);
    }
    const ips = limits.PUBLIC_IP_LIMIT.limit.mock.calls;
    expect(ips).toEqual(Array(inputs.length + 1).fill(ips[0]));
    expect(limits.PUBLIC_PROXY_LIMIT.limit).not.toHaveBeenCalled();
  });

  it.each(["ip", "key", "proxy"] as const)(
    "returns 429 when the %s bucket denies",
    async (bucket) => {
      const { key } = await issueProxy((await seedSeller()).admin);
      for (const route of ["rest", "wp"] as const) {
        const limits = limiters(bucket);
        const response = await update(route, limits, { key, forwarded: client });
        expect(response.status).toBe(429);
        expect(await response.json()).toMatchObject(
          route === "rest" ? { error: { code: "rate_limited" } } : { success: false },
        );
        for (const binding of Object.values(limits)) expect(binding.limit).toHaveBeenCalledOnce();
      }
    },
  );

  it("admits 400 forwarded addresses and limits 400 requests from one address", async () => {
    const { key } = await issueProxy((await seedSeller()).admin);
    const path = routes.rest.path;
    const send = (forwarded: string) =>
      api(
        key,
        "POST",
        path,
        {},
        {
          "CF-Connecting-IP": connectionIp,
          "X-Ownkey-Client-IP": forwarded,
        },
      );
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
