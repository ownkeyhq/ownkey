import { env } from "cloudflare:test";
import { hashApiKey, newId, registry } from "@ownkey/core";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  customerSessionMs,
  embedTokenMs,
  issueSession,
} from "../../../packages/core/src/auth/sessions";
import { dashboard, keyInput, keyPath, keyRows, seedDashboardUser, signIn } from "./dashboard-keys";
import {
  api,
  callTool,
  createFixtureConnection,
  type Json,
  mcp,
  type Seller,
  seedSeller,
} from "./helpers";

const lsKey = `lsq_${"S3CRET".repeat(8)}`;
const webhookSecret = "whsec-ownkey-test-secret";

let seller: Seller;
let connectionId: string;
beforeAll(async () => {
  seller = await seedSeller();
  const brand = await api(seller.admin, "POST", "/v1/brands", {
    slug: "ghost-kit",
    name: "Ghost Kit",
  });
  const created = await createFixtureConnection(seller.admin, {
    brand: brand.body.id,
    provider: "lemonsqueezy",
    mode: "live",
    api_key: lsKey,
    store_id: "11111",
    webhook_secret: webhookSecret,
  });
  expect(created.status).toBe(200);
  connectionId = created.body.id;
});

describe("rule-15: the seller dashboard shows a secret key only at creation", () => {
  it("returns the dashboard key once with no-store, and keeps the full value out of storage, list and logs", async () => {
    const user = await seedDashboardUser();
    const cookie = await signIn(user);
    const logs: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi
        .spyOn(console, method)
        .mockImplementation((...args) => logs.push(args.map(String).join(" "))),
    );
    try {
      const created = await dashboard(`${keyPath}create`, { cookie, body: keyInput });
      expect(created.status).toBe(200);
      expect(created.headers.get("cache-control")).toBe("no-store");
      expect(created.headers.has("set-cookie")).toBe(false);
      const { key, ...metadata } = (await created.json()) as Json;
      expect(key).toMatch(/^ok_test_[0-9a-hjkmnp-tv-z]{32}$/);
      expect(metadata).toMatchObject({
        name: keyInput.name,
        prefix: key.slice(0, 12),
        scope: keyInput.scope,
        created_at: expect.any(String),
        last_used_at: null,
      });

      const listed = await dashboard(`${keyPath}list`, { cookie });
      expect(listed.status).toBe(200);
      expect(listed.headers.get("cache-control")).toBe("no-store");
      expect(await listed.json()).toEqual({ api_keys: [metadata] });
      const rows = await keyRows(user.sellerId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.hash).toBe(await hashApiKey(key));
      expect(JSON.stringify(rows)).not.toContain(key);
      expect(JSON.stringify(metadata)).not.toContain(key);
      expect(logs.join("\n")).toContain(`${keyPath}create`);
      expect(logs.join("\n")).not.toContain(key);
      expect(logs.join("\n")).not.toContain(cookie);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("refuses key access from the customer account, embed, wrong host and foreign origins without writing a key", async () => {
    const user = await seedDashboardUser();
    const cookie = await signIn(user);
    const customer = newId("cus");
    await env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)")
      .bind(customer, user.sellerId, "customer@example.test")
      .run();
    const { token: account } = await issueSession(
      env.DB,
      "customer",
      user.sellerId,
      customer,
      customerSessionMs,
      new Date(),
    );
    const { token: iframe } = await issueSession(
      env.DB,
      "embed",
      user.sellerId,
      customer,
      embedTokenMs,
      new Date(),
    );

    for (const [options, status] of [
      [{}, 401],
      [{ headers: { Authorization: `Bearer ${seller.admin}` } }, 401],
      [{ cookie, host: env.API_ORIGIN }, 404],
      [{ cookie, headers: { Origin: env.API_ORIGIN } }, 404],
      [{ cookie, headers: { Origin: "https://customer.example.test" } }, 404],
      [{ cookie, headers: { Origin: "" } }, 404],
      [{ cookie: `ownkey_session=${account}` }, 401],
      [{ cookie: `ownkey_session=${iframe}` }, 401],
    ] as const) {
      for (const [operation, body] of [
        ["create", keyInput],
        ["list", {}],
      ] as const) {
        const response = await dashboard(keyPath + operation, { ...options, body });
        expect(response.status).toBe(status);
        expect(response.headers.get("access-control-allow-origin")).toBeNull();
        expect(await response.text()).not.toMatch(/ok_(?:test|live)_/);
      }
    }
    for (const token of [account, iframe]) {
      for (const [method, body] of [
        ["GET", undefined],
        ["POST", keyInput],
      ] as const) {
        const result = await api(token, method, "/v1/api-keys", body, { Origin: env.API_ORIGIN });
        expect(result.status).toBe(403);
        expect(result.body.error.code).toBe("browser_request");
        expect(result.text).not.toMatch(/ok_(?:test|live)_/);
      }
    }
    expect(await keyRows(user.sellerId)).toEqual([]);
  });

  it("refuses a request that carries an Origin header, with the key or without", async () => {
    for (const path of ["/v1/brands", "/v1/api-keys"]) {
      const res = await api(seller.admin, "GET", path, undefined, {
        Origin: "https://evil.example",
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("browser_request");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
    const tools = await mcp(seller.admin, "tools/list", {}, { Origin: "https://evil.example" });
    expect(tools.status).toBe(403);
  });

  it("answers a CORS preflight with no CORS grant", async () => {
    const res = await api(null, "OPTIONS", "/v1/brands", undefined, {
      Origin: "https://evil.example",
      "Access-Control-Request-Method": "GET",
    });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("shows a secret key once, at creation, and never in a list", async () => {
    const created = await api(seller.admin, "POST", "/v1/api-keys", {
      name: "once",
      scope: "admin",
    });
    const list = await api(seller.admin, "GET", "/v1/api-keys");
    expect(list.text).not.toContain(created.body.key);
    expect(list.text).not.toContain(seller.admin);
    expect(list.body.api_keys.map((k: { prefix: string }) => k.prefix)).toContain(
      created.body.key.slice(0, 12),
    );
    const tool = await callTool(seller.admin, "apiKeys_list");
    expect(JSON.stringify(tool.data)).not.toContain(created.body.key);
  });

  it("never returns connection credentials from any read operation", async () => {
    const reads = [...registry.values()].filter(
      (op) => op.scope === "read" || op.name.startsWith("connections."),
    );
    const outputs: string[] = [];
    outputs.push((await api(seller.admin, "GET", "/v1/connections")).text);
    outputs.push(
      (await api(seller.admin, "PUT", `/v1/connections/${connectionId}/state`, { state: "legacy" }))
        .text,
    );
    for (const op of reads) {
      if (op.http.method !== "GET" || op.http.path.includes("{")) continue;
      outputs.push((await api(seller.read, "GET", op.http.path)).text);
      outputs.push(
        JSON.stringify((await callTool(seller.admin, op.name.replaceAll(".", "_"))).data),
      );
    }
    const all = outputs.join("\n");
    expect(all).toContain(connectionId);
    expect(all).not.toContain(lsKey);
    expect(all).not.toContain(webhookSecret);
    expect(all).toContain('"has_webhook_secret":true');
  });

  it("stores the credentials encrypted, not as written", async () => {
    const { env } = await import("cloudflare:test");
    const row = await env.DB.prepare(
      "SELECT credentials, webhook_secret FROM connections WHERE id = ?",
    )
      .bind(connectionId)
      .first<{ credentials: string; webhook_secret: string }>();
    expect(row?.credentials).toMatch(/^v1\./);
    expect(row?.credentials).not.toContain(lsKey);
    expect(row?.webhook_secret).not.toContain(webhookSecret);
  });
});
