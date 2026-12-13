import { createExecutionContext, env, SELF } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { api, clientIp, type Json, type Seller, seedSeller } from "./helpers";

let seller: Seller;
let brandId: string;

beforeEach(async () => {
  seller = await seedSeller();
  const brand = await api(seller.admin, "POST", "/v1/brands", {
    slug: "webhook-url",
    name: "Webhook URL fixture",
  });
  brandId = brand.body.id;
});

async function insertConnection(provider: string, state: string) {
  const id = newId("con");
  await env.DB.prepare(
    "INSERT INTO connections (id, seller_id, brand_id, provider, mode, state, credentials) VALUES (?, ?, ?, ?, 'sandbox', ?, 'unused')",
  )
    .bind(id, seller.sellerId, brandId, provider, state)
    .run();
  return id;
}

async function listed() {
  const res = await api(seller.read, "GET", "/v1/connections");
  expect(res.status).toBe(200);
  return new Map<string, string | null>(
    res.body.connections.map((c: Json) => [c.id, c.webhook_url]),
  );
}

describe("connection webhook_url", () => {
  it("gives the exact route each open connection receives events on", async () => {
    const polar = await insertConnection("polar", "active");
    const lemon = await insertConnection("lemonsqueezy", "legacy");
    const paddle = await insertConnection("paddle_classic", "active");

    const urls = await listed();
    expect(urls.get(polar)).toBe(`https://api-staging.ownkey.dev/webhooks/polar/${polar}`);
    expect(urls.get(lemon)).toBe(`https://api-staging.ownkey.dev/webhooks/lemonsqueezy/${lemon}`);
    expect(urls.get(paddle)).toBe(
      `https://api-staging.ownkey.dev/webhooks/paddle-classic/${paddle}`,
    );

    for (const url of urls.values()) {
      const res = await SELF.fetch(url as string, {
        method: "POST",
        headers: { "CF-Connecting-IP": clientIp() },
        body: "{}",
      });
      expect(res.status, url as string).not.toBe(404);
    }
  });

  it("is null for a closed connection, which the route refuses", async () => {
    const closed = await insertConnection("polar", "closed");

    expect((await listed()).get(closed)).toBeNull();
    const res = await SELF.fetch(`https://api-staging.ownkey.dev/webhooks/polar/${closed}`, {
      method: "POST",
      headers: { "CF-Connecting-IP": clientIp() },
      body: "{}",
    });
    expect(res.status).toBe(404);
  });

  it("follows the deployment's API origin", async () => {
    const polar = await insertConnection("polar", "active");
    const selfHosted = "https://licenses.example.test";

    const res = await worker.fetch(
      new Request(`${selfHosted}/v1/connections`, {
        headers: { Authorization: `Bearer ${seller.read}`, "CF-Connecting-IP": clientIp() },
      }),
      { ...env, API_ORIGIN: selfHosted },
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    const { connections } = (await res.json()) as Json;
    expect(connections[0].webhook_url).toBe(`${selfHosted}/webhooks/polar/${polar}`);
  });
});
