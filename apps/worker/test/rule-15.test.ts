import { registry } from "@ownkey/core";
import { beforeAll, describe, expect, it } from "vitest";
import { api, callTool, mcp, type Seller, seedSeller } from "./helpers";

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
  const created = await api(seller.admin, "POST", "/v1/connections", {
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

describe("rule-15: a seller's secret key never reaches a browser", () => {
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
