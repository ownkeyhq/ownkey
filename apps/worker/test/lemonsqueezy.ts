import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  SELF,
} from "cloudflare:test";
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

export const webhookSecret = "whsec_fixture_0123456789";
const lsApiKey = "lsq_fixture_api_key_0123456789";

export interface World {
  seller: Seller;
  product: Json;
  personal: Json;
  agency: Json;
  connection: string;
  items: Map<string, number>;
}

export const variants = { personal: 1001, agency: 1002 };

let worlds = 0;

export async function seedWorld(options: { personalLimit?: number | null } = {}): Promise<World> {
  worlds += 1;
  const seller = await seedSeller(`world${worlds}`);
  const brand = await api(seller.admin, "POST", "/v1/brands", {
    slug: "lazy-blocks",
    name: "Lazy Blocks",
  });
  const product = await api(seller.admin, "POST", "/v1/products", {
    brand: brand.body.id,
    slug: "lazy-blocks-pro",
    name: "Lazy Blocks Pro",
    key_prefix: "LZB",
  });
  const plan = async (name: string, limit: number | null, amount: number) =>
    (
      await api(seller.admin, "POST", "/v1/plans", {
        product: product.body.id,
        name,
        activation_limit: limit,
        interval: "year",
        price_amount: amount,
        renewal_amount: amount,
        currency: "USD",
      })
    ).body;
  const personal = await plan(
    "Personal",
    options.personalLimit === undefined ? 1 : options.personalLimit,
    4900,
  );
  const agency = await plan("Agency", null, 9900);
  const connection = (
    await createFixtureConnection(seller.admin, {
      brand: brand.body.id,
      provider: "lemonsqueezy",
      mode: "live",
      api_key: lsApiKey,
      store_id: String(22222 + worlds * 1000),
      webhook_secret: webhookSecret,
    })
  ).body.id;
  for (const [p, variant] of [
    [personal, variants.personal],
    [agency, variants.agency],
  ] as const) {
    await api(seller.admin, "POST", `/v1/plans/${p.id}/provider-prices`, {
      connection_id: connection,
      kind: "new",
      amount: p.price_amount,
      currency: "USD",
      interval: "year",
      interval_count: 1,
      external_product_id: "500",
      external_price_id: String(variant),
    });
  }
  return { seller, product: product.body, personal, agency, connection, items: new Map() };
}

/** Adds a Lemon Squeezy subscription set to end, and switches it to a new plan at 99 dollars. */
export async function switchPlanAtLemonSqueezy(
  admin: string,
  license: string,
  catalog: { brand: string; product: string },
) {
  worlds += 1;
  const store = 22222 + worlds * 1000;
  const made = await createFixtureConnection(admin, {
    brand: catalog.brand,
    provider: "lemonsqueezy",
    mode: "live",
    api_key: lsApiKey,
    store_id: String(store),
    webhook_secret: webhookSecret,
  });
  const plan = await api(admin, "POST", "/v1/plans", {
    product: catalog.product,
    name: "Agency",
    activation_limit: null,
    interval: "year",
    price_amount: 9900,
    renewal_amount: 9900,
    currency: "USD",
  });
  await api(admin, "POST", `/v1/plans/${plan.body.id}/provider-prices`, {
    connection_id: made.body.id,
    kind: "new",
    amount: 9900,
    currency: "USD",
    interval: "year",
    interval_count: 1,
    external_product_id: "500",
    external_price_id: String(variants.agency),
  });
  await env.DB.prepare(
    `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status, cancel_at_period_end)
     SELECT ?, seller_id, id, ?, '900', 'active', 1 FROM licenses WHERE id = ?`,
  )
    .bind(`sub_${made.body.id.slice(4)}`, made.body.id, license)
    .run();
  const changed = {
    ...subscription("900", { status: "cancelled", endsAt: "2027-12-31T10:00:00.000Z" }),
    store_id: store,
    variant_id: variants.agency,
  };
  await post(made.body.id, webhookBody("subscription_updated", "subscriptions", "900", changed));
  await drain(made.body.id);
  return plan.body.id as string;
}

export async function linkPolarSuccessor(world: World, licenseId: string, predecessor: string) {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
       SELECT id || '_polar', seller_id, brand_id, 'polar', mode, '{}' FROM connections WHERE id = ?`,
    ).bind(world.connection),
    env.DB.prepare(
      `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status, migrated_from_id)
       SELECT id || '_polar', seller_id, license_id, connection_id || '_polar', 'successor', 'active', id
       FROM subscriptions WHERE connection_id = ? AND license_id = ? AND external_subscription_id = ?`,
    ).bind(world.connection, licenseId, predecessor),
  ]);
}

export function fakeLemonSqueezyApi(world: World) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host !== "api.lemonsqueezy.com") throw new Error(`unexpected fetch ${url.host}`);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${lsApiKey}`) {
      return new Response("{}", { status: 401 });
    }
    if (url.pathname === "/v1/subscriptions") return Response.json({ data: [] });
    if (init?.method === "DELETE" && /^\/v1\/subscriptions\/\d+$/.test(url.pathname)) {
      return new Response(null, { status: 204 });
    }
    const item = /^\/v1\/order-items\/(\d+)$/.exec(url.pathname)?.[1];
    const variant = item === undefined ? undefined : world.items.get(item);
    if (variant === undefined) return new Response("{}", { status: 404 });
    return Response.json({
      data: { type: "order-items", id: item, attributes: { variant_id: variant } },
    });
  });
}

export async function sign(secret: string, raw: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function webhookBody(name: string, type: string, id: string, attributes: Json): string {
  return JSON.stringify({
    meta: { event_name: name, test_mode: false, webhook_id: "wh_1" },
    data: { type, id, attributes },
  });
}

export async function post(
  connection: string,
  raw: string,
  signature?: string,
): Promise<{ status: number; body: Json }> {
  const res = await SELF.fetch(`${origin}/webhooks/lemonsqueezy/${connection}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature": signature ?? (await sign(webhookSecret, raw)),
    },
    body: raw,
  });
  const text = await res.text();
  let body: Json = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

export async function drain(connection: string) {
  const pending = await env.DB.prepare(
    "SELECT id FROM provider_events WHERE connection_id = ? AND status = 'pending' ORDER BY received_at, id",
  )
    .bind(connection)
    .all<{ id: string }>();
  return consume(pending.results.map((r) => r.id));
}

export async function consume(eventIds: string[]) {
  const batch = createMessageBatch(
    "ownkey-events-staging",
    eventIds.map((eventId, i) => ({
      id: `msg-${i}`,
      timestamp: new Date(),
      attempts: 1,
      body: { eventId },
    })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  return getQueueResult(batch, ctx);
}

const at = (iso: string) => iso.replace(".000Z", ".000000Z");

export interface OrderOptions {
  customer?: number;
  email?: string;
  total?: number;
  tax?: number;
  refunded?: number;
  createdAt?: string;
  status?: string;
  variant?: number;
  itemId?: number;
}

export function order(id: string, o: OrderOptions = {}): Json {
  const total = o.total ?? 5170;
  return {
    store_id: 22222,
    customer_id: o.customer ?? 77,
    user_email: o.email ?? "Buyer@Example.com",
    user_name: "A Buyer",
    currency: "USD",
    status:
      o.status ??
      ((o.refunded ?? 0) >= total ? "refunded" : (o.refunded ?? 0) > 0 ? "partial_refund" : "paid"),
    total,
    tax: o.tax ?? 270,
    subtotal: total - (o.tax ?? 270),
    refunded_amount: o.refunded ?? 0,
    refunded_at: (o.refunded ?? 0) > 0 ? at("2026-03-01T00:00:00.000Z") : null,
    first_order_item: {
      id: o.itemId ?? Number(id) * 10,
      variant_id: o.variant ?? variants.personal,
    },
    created_at: at(o.createdAt ?? "2026-01-31T10:00:00.000Z"),
    updated_at: at(o.createdAt ?? "2026-01-31T10:00:00.000Z"),
    test_mode: false,
  };
}

export interface InvoiceOptions {
  subscription?: number;
  reason?: "initial" | "renewal" | "updated";
  total?: number;
  tax?: number;
  refunded?: number;
  createdAt?: string;
  status?: string;
}

export function invoice(o: InvoiceOptions = {}): Json {
  const total = o.total ?? 5170;
  return {
    store_id: 22222,
    subscription_id: o.subscription ?? 900,
    customer_id: 77,
    user_email: "buyer@example.com",
    billing_reason: o.reason ?? "renewal",
    currency: "USD",
    status:
      o.status ??
      ((o.refunded ?? 0) >= total ? "refunded" : (o.refunded ?? 0) > 0 ? "partial_refund" : "paid"),
    total,
    tax: o.tax ?? 270,
    refunded_amount: o.refunded ?? 0,
    refunded_at: (o.refunded ?? 0) > 0 ? at("2027-03-01T00:00:00.000Z") : null,
    created_at: at(o.createdAt ?? "2027-01-31T10:00:00.000Z"),
    updated_at: at(o.createdAt ?? "2027-01-31T10:00:00.000Z"),
    test_mode: false,
  };
}

export interface SubscriptionOptions {
  order?: number;
  status?: string;
  renewsAt?: string | null;
  endsAt?: string | null;
  updatedAt?: string;
  processor?: string;
}

export function subscription(id: string, o: SubscriptionOptions = {}): Json {
  return {
    store_id: 22222,
    customer_id: 77,
    order_id: o.order ?? 100,
    order_item_id: (o.order ?? 100) * 10,
    product_id: 500,
    variant_id: variants.personal,
    status: o.status ?? "active",
    cancelled: o.status === "cancelled",
    payment_processor: o.processor ?? "stripe",
    first_subscription_item: { id: 1, subscription_id: Number(id), price_id: 42, quantity: 1 },
    renews_at:
      o.renewsAt === undefined ? at("2027-01-31T10:00:00.000Z") : o.renewsAt && at(o.renewsAt),
    ends_at: o.endsAt === undefined ? null : o.endsAt && at(o.endsAt),
    created_at: at("2026-01-31T10:00:00.000Z"),
    updated_at: at(o.updatedAt ?? "2026-01-31T10:00:05.000Z"),
    test_mode: false,
  };
}

export interface KeyOptions {
  key?: string;
  order?: number;
  limit?: number | null;
  disabled?: boolean;
  status?: string;
  expiresAt?: string | null;
  createdAt?: string;
}

export function licenseKey(o: KeyOptions = {}): Json {
  return {
    store_id: 22222,
    customer_id: 77,
    order_id: o.order ?? 100,
    order_item_id: (o.order ?? 100) * 10,
    product_id: 500,
    user_name: "A Buyer",
    user_email: "buyer@example.com",
    key: o.key ?? "5D3C8E2A-1B4F-4C6D-9E8F-0A1B2C3D4E5F",
    key_short: "XXXX-4E5F",
    activation_limit: o.limit === undefined ? 1 : o.limit,
    instances_count: 0,
    disabled: o.disabled ?? false,
    status: o.status ?? "active",
    expires_at: o.expiresAt ?? null,
    created_at: at(o.createdAt ?? "2026-01-31T10:00:02.000Z"),
    updated_at: at(o.createdAt ?? "2026-01-31T10:00:02.000Z"),
    test_mode: false,
  };
}

export async function licenseRow(world: World, key: string) {
  return env.DB.prepare("SELECT * FROM licenses WHERE seller_id = ? AND key_normalized = upper(?)")
    .bind(world.seller.sellerId, key)
    .first<Json>();
}

export async function periods(licenseId: string) {
  return (
    await env.DB.prepare(
      "SELECT payment_id, starts_at, ends_at, voided_at FROM license_periods WHERE license_id = ? ORDER BY starts_at, id",
    )
      .bind(licenseId)
      .all<Json>()
  ).results;
}

let seeded = 0;

export interface SeedLicense {
  key?: string;
  plan?: Json;
  paidUntil?: string | null;
  limit?: number | null;
  freeSites?: number | null;
  siteExemption?: boolean;
  disabled?: boolean;
}

export async function seedLicense(world: World, o: SeedLicense = {}): Promise<Json> {
  seeded += 1;
  const id = `lic_seed${seeded}`;
  const key = o.key ?? `LZB-TEST-${String(seeded).padStart(4, "0")}-AAAA-BBBB`;
  const plan = o.plan ?? world.personal;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    ).bind(`cus_seed${seeded}`, world.seller.sellerId, `c${seeded}@example.com`),
    env.DB.prepare(
      `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id,
        paid_until, activation_limit, free_sites, site_exemption, disabled_at, disabled_reason, source)
       VALUES (?, ?, ?, upper(replace(?, ' ', '')), ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`,
    ).bind(
      id,
      world.seller.sellerId,
      key,
      key,
      world.product.id,
      plan.id,
      `cus_seed${seeded}`,
      o.paidUntil === undefined ? "2099-01-01T00:00:00.000Z" : o.paidUntil,
      o.limit === undefined ? plan.activation_limit : o.limit,
      o.freeSites ?? null,
      o.siteExemption === false ? 0 : 1,
      o.disabled ? "2026-01-01T00:00:00.000Z" : null,
      o.disabled ? "manual" : null,
    ),
  ]);
  return { id, key };
}

export async function activations(licenseId: string) {
  return (
    await env.DB.prepare(
      "SELECT instance_id, site_url_normalized, kind, deactivated_at, last_seen_at FROM activations WHERE license_id = ? ORDER BY created_at, id",
    )
      .bind(licenseId)
      .all<Json>()
  ).results;
}
