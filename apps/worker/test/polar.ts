import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  SELF,
} from "cloudflare:test";
import { type MailMessage, signStandardWebhook } from "@ownkey/core";
import { vi } from "vitest";
import worker from "../src/index";
import {
  api,
  createFixtureConnection,
  type Json,
  origin,
  type Seller,
  seedSeller,
} from "./helpers";

import { webhookSecret as lemonWebhookSecret } from "./lemonsqueezy";

export const polarSecret = "polar_whs_test_0123456789abcdef";
export const polarToken = "polar_oat_test_0123456789abcdefghij";
export const brandSite = "https://lazyblocks.example";
export const sharedEmailFrom = "shared@mailer.example";

export interface PolarWorld {
  seller: Seller;
  brand: Json;
  product: Json;
  plan: Json;
  connection: string;
  lsConnection: string;
}

let worlds = 0;

export async function seedPolarWorld(): Promise<PolarWorld> {
  worlds += 1;
  const seller = await seedSeller(`polar${worlds}`);
  const brand = (
    await api(seller.admin, "POST", "/v1/brands", {
      slug: `lazy-blocks-p${worlds}`,
      name: "Lazy Blocks",
      domain: "storefront.example",
      embed_origins: [brandSite],
      from_name: "Custom sender name",
      from_email: "support@lazyblocks.example",
    })
  ).body;
  const product = (
    await api(seller.admin, "POST", "/v1/products", {
      brand: brand.id,
      slug: `lazy-blocks-pro-p${worlds}`,
      name: "Lazy Blocks Pro",
      key_prefix: "LZB",
    })
  ).body;
  const plan = (
    await api(seller.admin, "POST", "/v1/plans", {
      product: product.id,
      name: "Personal",
      activation_limit: 1,
      interval: "year",
      price_amount: 4900,
      renewal_amount: 4900,
      currency: "USD",
    })
  ).body;
  const created = await createFixtureConnection(seller.admin, {
    brand: brand.id,
    provider: "polar",
    mode: "sandbox",
    api_key: polarToken,
    store_id: `00000000-0000-4000-8000-${String(worlds).padStart(12, "0")}`,
    webhook_secret: polarSecret,
  });
  if (created.status !== 200) throw new Error(`polar connection: ${created.text}`);
  const connection = created.body.id as string;
  const ls = await createFixtureConnection(seller.admin, {
    brand: brand.id,
    provider: "lemonsqueezy",
    mode: "live",
    api_key: "lsq_fixture_api_key_0123456789",
    store_id: String(90000 + worlds),
    webhook_secret: lemonWebhookSecret,
  });
  await api(seller.admin, "POST", `/v1/plans/${plan.id}/provider-prices`, {
    connection_id: connection,
    kind: "new",
    amount: 4900,
    currency: "USD",
    interval: "year",
    interval_count: 1,
    external_product_id: `prod-personal-${worlds}`,
    external_price_id: `price-personal-${worlds}`,
  });
  await api(seller.admin, "PUT", `/v1/brands/${brand.id}/checkout-connection`, {
    connection_id: connection,
  });
  return { seller, brand, product, plan, connection, lsConnection: ls.body.id };
}

export interface PolarCall {
  method: string;
  path: string;
  body: Json;
}

// The Polar, Lemon Squeezy and Paddle Classic vendor APIs as far as Ownkey calls them. Subscription patches answer
// with the stored snapshot changed and modified_at moved on.
export function fakeProviders() {
  const calls: PolarCall[] = [];
  const subs = new Map<string, Json>();
  const checkoutDetails = new Map<string, Json>();
  const orderDetails = new Map<string, Json>();
  const orderList: Json[] = [];
  const customerProfiles = new Map<string, Json>();
  const disputePages = new Map<string, Json[][]>();
  const cancelFailures = new Map<string, number>();
  const classic: Record<string, (fields: Record<string, string>) => Response> = {
    "/api/2.0/subscription/users_cancel": () => Response.json({ success: true }),
    "/api/2.0/subscription/users": () => Response.json({ success: true, response: [] }),
  };
  let checkouts = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";
    if (url.host === "vendors.paddle.com") {
      const fields = Object.fromEntries(new URLSearchParams(String(init?.body)));
      calls.push({ method, path: `${url.host}${url.pathname}`, body: fields });
      return classic[url.pathname]?.(fields) ?? new Response("{}", { status: 404 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path: `${url.host}${url.pathname}`, body });
    if (url.host === "api.lemonsqueezy.com") return new Response("{}", { status: 200 });
    if (url.host !== "sandbox-api.polar.sh" && url.host !== "api.polar.sh") {
      throw new Error(`unexpected fetch ${url.host}`);
    }
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${polarToken}`) {
      return new Response("{}", { status: 401 });
    }
    if (method === "POST" && url.pathname === "/v1/checkouts/") {
      checkouts += 1;
      return Response.json({
        id: `pchk_${checkouts}`,
        url: `https://sandbox.polar.sh/checkout/polar_c_${checkouts}`,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      });
    }
    if (method === "GET" && url.pathname === "/v1/orders/") {
      const products = url.searchParams.getAll("product_id");
      const limit = Number(url.searchParams.get("limit") ?? 10);
      const start = (Number(url.searchParams.get("page") ?? 1) - 1) * limit;
      const found = orderList
        .filter(({ product_id }) => products.includes(product_id))
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      return Response.json({
        items: found.slice(start, start + limit),
        pagination: { total_count: found.length, max_page: Math.ceil(found.length / limit) },
      });
    }
    const order = /^\/v1\/orders\/([^/]+)$/.exec(url.pathname)?.[1];
    if (method === "GET" && order && orderDetails.has(order)) {
      return Response.json(orderDetails.get(order));
    }
    const checkout = /^\/v1\/checkouts\/([^/]+)$/.exec(url.pathname)?.[1];
    if (method === "GET" && checkout && checkoutDetails.has(checkout)) {
      return Response.json(checkoutDetails.get(checkout));
    }
    const customer = /^\/v1\/customers\/([^/]+)$/.exec(url.pathname)?.[1];
    if (method === "GET" && customer && customerProfiles.has(customer)) {
      return Response.json(customerProfiles.get(customer));
    }
    const sub = /^\/v1\/subscriptions\/([^/]+)$/.exec(url.pathname)?.[1];
    if (method === "DELETE" && sub) {
      const failure = cancelFailures.get(sub);
      if (failure) return new Response("{}", { status: failure });
      const current = subs.get(sub) ?? subscription(sub, {});
      if (current.status === "canceled") return new Response("{}", { status: 403 });
      const canceled = { ...current, status: "canceled" };
      subs.set(sub, canceled);
      return Response.json(canceled);
    }
    if (method === "GET" && sub && subs.has(sub)) return Response.json(subs.get(sub));
    if (method === "GET" && url.pathname === "/v1/disputes/") {
      const pages = disputePages.get(url.searchParams.get("organization_id") ?? "") ?? [];
      const page = Number(url.searchParams.get("page") ?? 1);
      return Response.json({
        items: pages[page - 1] ?? [],
        pagination: { max_page: pages.length },
      });
    }
    const dispute = /^\/v1\/disputes\/([^/]+)$/.exec(url.pathname)?.[1];
    if (method === "GET" && dispute) {
      for (const pages of disputePages.values()) {
        const found = pages.flat().find(({ id }) => id === dispute);
        if (found) return Response.json(found);
      }
    }
    if (method === "PATCH" && sub) {
      const current = subs.get(sub) ?? subscription(sub, {});
      const next = {
        ...current,
        ...(body.current_billing_period_end
          ? { current_period_end: body.current_billing_period_end }
          : {}),
        ...(body.cancel_at_period_end ? { cancel_at_period_end: true } : {}),
        modified_at: new Date(
          Date.parse(current.modified_at ?? current.created_at) + 1000,
        ).toISOString(),
      };
      subs.set(sub, next);
      return Response.json(next);
    }
    if (method === "POST" && url.pathname === "/v1/customer-sessions/") {
      return Response.json({ customer_portal_url: "https://sandbox.polar.sh/portal/session_1" });
    }
    if (method === "GET" && url.pathname.startsWith("/v1/organizations/")) {
      return Response.json({ id: url.pathname.split("/")[3], name: "Lazy Blocks", website: null });
    }
    return new Response("{}", { status: 404 });
  });
  return {
    calls,
    subs,
    checkoutDetails,
    orderDetails,
    orderList,
    customerProfiles,
    disputePages,
    cancelFailures,
    classic,
    spy,
  };
}

export interface SubOptions {
  status?: string;
  periodEnd?: string;
  modifiedAt?: string;
  cancel?: boolean;
  metadata?: Json;
  amount?: number;
  product?: string;
}

export function subscription(id: string, o: SubOptions): Json {
  return {
    id,
    status: o.status ?? "active",
    amount: o.amount ?? 4900,
    currency: "usd",
    recurring_interval: "year",
    recurring_interval_count: 1,
    current_period_start: "2026-11-18T10:00:00Z",
    current_period_end: o.periodEnd ?? "2027-11-18T10:00:00Z",
    cancel_at_period_end: o.cancel ?? false,
    ended_at: o.status === "canceled" ? (o.modifiedAt ?? "2027-11-18T10:00:00Z") : null,
    created_at: "2026-11-18T10:00:00Z",
    modified_at: o.modifiedAt ?? "2026-11-18T10:00:01Z",
    customer_id: "pcus_1",
    product_id: o.product ?? "prod-personal-1",
    checkout_id: null,
    metadata: o.metadata ?? {},
  };
}

export interface OrderOptions {
  reason?: string;
  subscription?: Json | null;
  metadata?: Json;
  email?: string;
  externalId?: string | null;
  customerId?: string;
  createdAt?: string;
  net?: number;
  refunded?: number;
  product?: string;
}

export function order(id: string, o: OrderOptions = {}): Json {
  const sub = o.subscription === undefined ? null : o.subscription;
  const refunded = o.refunded ?? 0;
  const net = o.net ?? 4118;
  return {
    id,
    created_at: o.createdAt ?? "2026-11-18T10:00:00Z",
    modified_at: o.createdAt ?? "2026-11-18T10:00:00Z",
    status: refunded >= net ? "refunded" : refunded > 0 ? "partially_refunded" : "paid",
    paid: true,
    subtotal_amount: 4900,
    net_amount: net,
    tax_amount: 4900 - net,
    total_amount: 4900,
    refunded_amount: refunded,
    refunded_tax_amount: 0,
    currency: "usd",
    billing_reason: o.reason ?? (sub ? "subscription_create" : "purchase"),
    product_id: o.product ?? "prod-personal-1",
    subscription_id: sub?.id ?? null,
    checkout_id: null,
    metadata: o.metadata ?? {},
    customer: {
      id: o.customerId ?? "pcus_1",
      email: o.email ?? "Buyer@Example.com",
      name: "A Buyer",
      external_id: o.externalId ?? null,
      billing_address: { country: "DE" },
    },
    subscription: sub,
  };
}

let eventSeq = 0;

export function event(type: string, data: Json, extra: Json = {}) {
  eventSeq += 1;
  return {
    id: `msg_${eventSeq}_${Math.random().toString(36).slice(2, 10)}`,
    raw: JSON.stringify({ type, timestamp: new Date().toISOString(), data, ...extra }),
  };
}

export async function postPolar(
  connection: string,
  e: { id: string; raw: string },
  headers: Partial<Record<"webhook-id" | "webhook-timestamp" | "webhook-signature", string>> = {},
  secret = polarSecret,
): Promise<{ status: number; body: Json }> {
  const timestamp = Math.floor(Date.now() / 1000);
  const res = await SELF.fetch(`${origin}/webhooks/polar/${connection}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "webhook-id": e.id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": await signStandardWebhook(secret, e.id, timestamp, e.raw),
      ...headers,
    },
    body: e.raw,
  });
  const text = await res.text();
  let body: Json = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

export async function consumeEvents(eventIds: string[], bindings: Env = env) {
  const batch = createMessageBatch(
    `ownkey-events-${bindings.ENVIRONMENT}`,
    eventIds.map((eventId, i) => ({
      id: `msg-${i}`,
      timestamp: new Date(),
      attempts: 1,
      body: { eventId },
    })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, bindings, ctx);
  return getQueueResult(batch, ctx);
}

// Posts the event and runs the events consumer on it, as the queue would.
export async function deliverPolar(
  connection: string,
  e: { id: string; raw: string },
  bindings: Env = env,
) {
  const res = await postPolar(connection, e);
  if (res.status !== 200) throw new Error(`polar webhook answered ${res.status}`);
  const row = await env.DB.prepare(
    "SELECT id, status FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
  )
    .bind(connection, e.id)
    .first<{ id: string; status: string }>();
  if (row && row.status !== "processed") return consumeEvents([row.id], bindings);
  return null;
}

export async function consumeEmails(
  emails: (string | MailMessage)[],
  emailFrom = sharedEmailFrom,
  brandSenders?: string,
) {
  const batch = createMessageBatch(
    "ownkey-email-staging",
    emails.map((email, i) => ({
      id: `mail-${i}`,
      timestamp: new Date(),
      attempts: 1,
      body: typeof email === "string" ? { emailId: email } : email,
    })),
  );
  const ctx = createExecutionContext();
  const bindings = { ...env, EMAIL_FROM: emailFrom, BRAND_EMAIL_SENDERS: brandSenders };
  await worker.queue(batch, bindings, ctx);
  return getQueueResult(batch, ctx);
}

export async function licenseOfOrder(sellerId: string, orderId: string): Promise<Json> {
  return env.DB.prepare(
    "SELECT * FROM licenses WHERE seller_id = ? AND external_order_id = ? AND source = 'polar'",
  )
    .bind(sellerId, orderId)
    .first<Json>();
}
