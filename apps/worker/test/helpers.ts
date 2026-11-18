import { env, SELF } from "cloudflare:test";
import { generateApiKey, hashApiKey } from "@ownkey/core";

export const origin = "https://api-staging.ownkey.dev";

// biome-ignore lint/suspicious/noExplicitAny: tests read response bodies field by field
export type Json = any;

let seq = 0;

let ips = 0;
export function clientIp(): string {
  ips += 1;
  return `198.51.${(ips >> 8) & 255}.${ips & 255}`;
}

export interface Seller {
  sellerId: string;
  admin: string;
  read: string;
}

export async function seedSeller(name = "nK"): Promise<Seller> {
  seq += 1;
  const sellerId = `sel_test${seq}`;
  const admin = generateApiKey("test");
  const read = generateApiKey("test");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sellers (id, name) VALUES (?, ?)").bind(sellerId, name),
    env.DB.prepare(
      "INSERT INTO api_keys (id, seller_id, name, prefix, hash, scope) VALUES (?, ?, 'admin', ?, ?, 'admin')",
    ).bind(`apk_admin${seq}`, sellerId, admin.slice(0, 12), await hashApiKey(admin)),
    env.DB.prepare(
      "INSERT INTO api_keys (id, seller_id, name, prefix, hash, scope) VALUES (?, ?, 'read', ?, ?, 'read')",
    ).bind(`apk_read${seq}`, sellerId, read.slice(0, 12), await hashApiKey(read)),
  ]);
  return { sellerId, admin, read };
}

export async function api(
  key: string | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Json; text: string; headers: Headers }> {
  const init: RequestInit = {
    method,
    headers: {
      "CF-Connecting-IP": clientIp(),
      ...(key === null ? {} : { Authorization: `Bearer ${key}` }),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  };
  const res = await SELF.fetch(`${origin}${path}`, init);
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed, text, headers: res.headers };
}

export async function mcp(
  key: string | null,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Json; text: string }> {
  const res = await SELF.fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      ...(key === null ? {} : { Authorization: `Bearer ${key}` }),
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed, text };
}

export async function callTool(key: string, name: string, args: Record<string, unknown> = {}) {
  const res = await mcp(key, "tools/call", { name, arguments: args });
  const result = res.body?.result;
  const content = result?.content?.[0]?.text;
  return {
    isError: result?.isError === true,
    data: content ? JSON.parse(content) : null,
    raw: res,
  };
}

export async function seedCatalog(seller: Seller, suffix = "") {
  const brand = await api(seller.admin, "POST", "/v1/brands", {
    slug: `lazy-blocks${suffix}`,
    name: "Lazy Blocks",
    domain: "lazyblocks.com",
  });
  const product = await api(seller.admin, "POST", "/v1/products", {
    brand: brand.body.id,
    slug: `lazy-blocks-pro${suffix}`,
    name: "Lazy Blocks Pro",
    kind: "plugin",
    key_prefix: "LZB",
    wp_slug: "lazy-blocks-pro",
  });
  const plan = await api(seller.admin, "POST", "/v1/plans", {
    product: product.body.id,
    name: "Personal",
    activation_limit: 1,
    interval: "year",
    price_amount: 4900,
    renewal_amount: 4900,
    currency: "USD",
  });
  return { brand: brand.body, product: product.body, plan: plan.body };
}

export async function upload(
  key: string,
  releaseId: string,
  filename: string,
  body: Uint8Array,
  planIds: string[] = [],
  replaces?: string,
) {
  const query = new URLSearchParams({ filename });
  for (const planId of planIds) query.append("plan_ids", planId);
  if (replaces) query.set("replaces", replaces);
  const res = await SELF.fetch(`${origin}/v1/releases/${releaseId}/assets?${query}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/octet-stream" },
    body,
  });
  return { status: res.status, body: (await res.json()) as Json };
}
