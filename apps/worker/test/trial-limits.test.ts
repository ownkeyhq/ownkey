import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import {
  api,
  callTool,
  type Json,
  mcp,
  origin,
  type Seller,
  seedCatalog,
  seedSeller,
} from "./helpers";
import {
  drain,
  fakeLemonSqueezyApi,
  licenseKey,
  order,
  post,
  seedLicense,
  seedWorld,
  sign,
  variants,
  type World,
  webhookBody,
  webhookSecret,
} from "./lemonsqueezy";

const allowance = 100_000_000;
const hour = 3_600_000;
const start = Date.parse("2028-03-01T12:00:00.000Z");

type Status = { trial?: string; plan?: string; subscription?: string };
const trial: Status = { trial: "2099-01-01T00:00:00.000Z" };
const endedTrial: Status = { trial: "2020-01-01T00:00:00.000Z" };
const unlimited: [string, Status][] = [
  ["a paid plan", { ...trial, plan: "start" }],
  ["an ended subscription", { ...endedTrial, subscription: "canceled" }],
  ["an operator-managed seller", {}],
];
const limited: [string, Status][] = [
  ["a trial", trial],
  ["an ended trial", endedTrial],
  ["an unfinished subscription", { ...trial, subscription: "incomplete" }],
  ["a trial with a revoked subscription", { ...trial, subscription: "canceled" }],
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setStatus(sellerId: string, { trial: endsAt, plan, subscription }: Status) {
  await env.DB.prepare("UPDATE sellers SET trial_ends_at = ?, plan = ? WHERE id = ?")
    .bind(endsAt ?? null, plan ?? null, sellerId)
    .run();
  if (subscription) {
    await env.DB.prepare(
      `INSERT INTO seller_hosted_billing (id, seller_id, subscription_id, subscription_status)
        VALUES (?, ?, ?, ?)`,
    )
      .bind(`shb_${sellerId}`, sellerId, `sub_${sellerId}`, subscription)
      .run();
  }
}

async function useEventBytes(sellerId: string, bytes: number) {
  await env.DB.prepare(
    "INSERT INTO seller_event_usage (id, seller_id, bytes, updated_at) VALUES (?, ?, ?, ?)",
  )
    .bind(`seu_${sellerId}`, sellerId, bytes, new Date().toISOString())
    .run();
}

const usedBytes = (sellerId: string) =>
  env.DB.prepare("SELECT bytes FROM seller_event_usage WHERE seller_id = ?")
    .bind(sellerId)
    .first<number>("bytes");

const countOf = (table: string, sellerId: string) =>
  env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE seller_id = ?`)
    .bind(sellerId)
    .first<number>("n");

/** Adds plain licenses until the seller has `total`. */
async function fillLicenses(sellerId: string, product: string, plan: string, total: number) {
  const customer = `cus_fill_${sellerId}`;
  const have = (await countOf("licenses", sellerId)) ?? 0;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES (?, ?, 'fill@example.test') ON CONFLICT DO NOTHING",
    ).bind(customer, sellerId),
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?2)
        INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
        SELECT 'lic_fill_' || ?3 || '_' || i, ?3, 'FILL-' || i, 'FILL-' || i, ?4, ?5, ?6, 'manual' FROM n`,
    ).bind(have, total, sellerId, product, plan, customer),
  ]);
}

async function lemonWorld(status: Status): Promise<World> {
  const world = await seedWorld();
  world.items.set("1000", variants.personal);
  fakeLemonSqueezyApi(world);
  await setStatus(world.seller.sellerId, status);
  return world;
}

const orderEvent = (id: string) => webhookBody("order_created", "orders", id, order(id));

async function deliver(world: World, raw: string) {
  const response = await SELF.fetch(`${origin}/webhooks/lemonsqueezy/${world.connection}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature": await sign(webhookSecret, raw),
    },
    body: raw,
  });
  return {
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    body: (await response.json()) as Json,
  };
}

it.each(limited)(
  "refuses events over the allowance of %s, and takes them later",
  async (_, status) => {
    const world = await lemonWorld(status);
    const { sellerId } = world.seller;
    await useEventBytes(sellerId, allowance - 3_999);
    const refused = await deliver(world, orderEvent("100"));
    expect(refused).toMatchObject({
      status: 429,
      retryAfter: "600",
      body: { error: { code: "trial_event_limit" } },
    });
    expect(refused.body.error.message).toMatch(/100 MB.*paid plan/s);
    expect(await countOf("provider_events", sellerId)).toBe(0);
    expect(await usedBytes(sellerId)).toBe(allowance - 3_999);

    vi.setSystemTime(start + 600_000);
    expect((await deliver(world, orderEvent("100"))).status).toBe(200);
    await drain(world.connection);
    expect(await countOf("payments", sellerId)).toBe(1);
  },
);

it("counts each new event once, and takes a repeat of a stored one at the limit", async () => {
  const world = await lemonWorld(trial);
  const { sellerId } = world.seller;
  await useEventBytes(sellerId, allowance - 4_000);
  const raw = orderEvent("100");
  expect(new TextEncoder().encode(raw).byteLength).toBeLessThan(4_000);
  expect((await deliver(world, raw)).status).toBe(200);
  expect(await usedBytes(sellerId)).toBe(allowance);
  expect((await deliver(world, raw)).status).toBe(200);
  expect(await usedBytes(sellerId)).toBe(allowance);
  expect((await deliver(world, orderEvent("101"))).status).toBe(429);
});

it("counts the bytes of a large event and refills the allowance through the day", async () => {
  const world = await lemonWorld(trial);
  const { sellerId } = world.seller;
  const attributes = { ...order("100"), note: "é".repeat(6_000) };
  const raw = webhookBody("order_created", "orders", "100", attributes);
  const size = new TextEncoder().encode(raw).byteLength;
  expect(size).toBeGreaterThan(12_000);
  await useEventBytes(sellerId, 50_000_000);
  vi.setSystemTime(start + 6 * hour);
  expect((await deliver(world, raw)).status).toBe(200);
  expect(Math.abs(((await usedBytes(sellerId)) ?? 0) - (25_000_000 + size))).toBeLessThan(200);
  vi.setSystemTime(start + 48 * hour);
  expect((await deliver(world, orderEvent("101"))).status).toBe(200);
  expect(await usedBytes(sellerId)).toBe(4_000);
});

it("does not refill the allowance twice when an older event is stored last", async () => {
  const world = await lemonWorld(trial);
  const { sellerId } = world.seller;
  await useEventBytes(sellerId, 50_000_000);
  vi.setSystemTime(start - hour);
  expect((await deliver(world, orderEvent("100"))).status).toBe(200);
  vi.setSystemTime(start);
  expect((await deliver(world, orderEvent("101"))).status).toBe(200);
  expect(await usedBytes(sellerId)).toBe(50_008_000);
});

it.each(unlimited)("takes every event of %s", async (_, status) => {
  const world = await lemonWorld(status);
  await useEventBytes(world.seller.sellerId, allowance);
  expect((await deliver(world, orderEvent("100"))).status).toBe(200);
  expect(await usedBytes(world.seller.sellerId)).toBe(allowance);
});

it("lifts the event limit as soon as the seller pays", async () => {
  const world = await lemonWorld(trial);
  await useEventBytes(world.seller.sellerId, allowance);
  expect((await deliver(world, orderEvent("100"))).status).toBe(429);
  await setStatus(world.seller.sellerId, { ...trial, plan: "start" });
  expect((await deliver(world, orderEvent("100"))).status).toBe(200);
});

it("keeps one trial seller's events apart from another's", async () => {
  const [full, other] = [await lemonWorld(trial), await lemonWorld(trial)];
  await useEventBytes(full.seller.sellerId, allowance);
  expect((await post(other.connection, orderEvent("100"))).status).toBe(200);
});

const issueTrial = (seller: Seller, plan: string, email: string) =>
  api(seller.admin, "POST", "/v1/licenses/trials", { plan_id: plan, days: 7, email });

async function automation(seller: Seller) {
  const { body } = await api(seller.admin, "POST", "/v1/api-keys", {
    name: "Zapier",
    scope: "automation_write",
  });
  return (catalog: Awaited<ReturnType<typeof seedCatalog>>, order_id: string) =>
    api(body.key, "POST", "/v1/automation/create-license", {
      brand_id: catalog.brand.id,
      product_id: catalog.product.id,
      plan_id: catalog.plan.id,
      source: "shopify",
      store_id: "shop",
      order_id,
      line_id: "1",
      email: "buyer@example.test",
      occurred_at: new Date(start).toISOString(),
    });
}

it("stops a trial seller at 10,000 licenses, and repeats what it issued before", async () => {
  const seller = await seedSeller("Trial licenses");
  await setStatus(seller.sellerId, trial);
  const catalog = await seedCatalog(seller, "-trial-licenses");
  const { product, plan } = catalog;
  const create = await automation(seller);
  await fillLicenses(seller.sellerId, product.id, plan.id, 9_998);
  const issued = await issueTrial(seller, plan.id, "first@example.test");
  const created = await create(catalog, "order-1");
  expect([issued.status, created.status]).toEqual([200, 200]);
  expect(await countOf("licenses", seller.sellerId)).toBe(10_000);

  const customers = await countOf("customers", seller.sellerId);
  for (const refused of [
    await issueTrial(seller, plan.id, "second@example.test"),
    await create(catalog, "order-2"),
  ]) {
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("trial_license_limit");
    expect(refused.body.error.message).toMatch(/10,000 licenses.*paid plan/s);
  }
  expect(await countOf("licenses", seller.sellerId)).toBe(10_000);
  expect(await countOf("customers", seller.sellerId)).toBe(customers);
  expect((await issueTrial(seller, plan.id, "first@example.test")).body).toEqual(issued.body);
  expect((await create(catalog, "order-1")).body).toEqual(created.body);

  await setStatus(seller.sellerId, { ...trial, plan: "start" });
  expect((await issueTrial(seller, plan.id, "second@example.test")).status).toBe(200);
  expect((await create(catalog, "order-2")).status).toBe(200);
});

it("turns a payment into a license and answers license checks over the license limit", async () => {
  const world = await lemonWorld(trial);
  const { sellerId } = world.seller;
  const { key } = await seedLicense(world);
  await fillLicenses(sellerId, world.product.id, world.personal.id, 10_050);
  const disabled =
    "SELECT count(*) AS n FROM licenses WHERE seller_id = ? AND disabled_at IS NOT NULL";

  expect((await post(world.connection, orderEvent("100"))).status).toBe(200);
  const issued = webhookBody("license_key_created", "license-keys", "300", licenseKey());
  expect((await post(world.connection, issued)).status).toBe(200);
  await drain(world.connection);
  expect(await countOf("licenses", sellerId)).toBe(10_051);

  const check = await api(null, "POST", `/v1/products/${world.product.id}/licenses/activate`, {
    key,
    site_url: "https://shop.example.com",
  });
  expect(check.status, check.text).toBe(200);
  expect(await env.DB.prepare(disabled).bind(sellerId).first("n")).toBe(0);
});

it("limits a trial seller's own requests, and nobody else's", async () => {
  const world = await lemonWorld(trial);
  const { seller } = world;
  const { key } = await seedLicense(world);
  const limiter = vi.spyOn(env.TRIAL_SELLER_LIMIT, "limit").mockResolvedValue({ success: false });
  const refused = await api(seller.read, "GET", "/v1/brands");
  expect(refused.status).toBe(429);
  expect(refused.body.error.code).toBe("rate_limited");
  expect(refused.body.error.message).toMatch(/1,200 requests a minute.*paid plan/s);
  expect((await mcp(seller.read, "tools/list")).status).toBe(429);

  const calls = limiter.mock.calls.length;
  const check = await api(null, "POST", `/v1/products/${world.product.id}/licenses/activate`, {
    key,
    site_url: "https://shop.example.com",
  });
  expect(check.status, check.text).toBe(200);
  expect((await post(world.connection, orderEvent("100"))).status).toBe(200);
  expect(limiter.mock.calls).toHaveLength(calls);

  for (const [name, status] of unlimited) {
    const other = await seedSeller(name);
    await setStatus(other.sellerId, status);
    expect((await api(other.read, "GET", "/v1/brands")).status, name).toBe(200);
  }
  await setStatus(seller.sellerId, { ...trial, plan: "start" });
  expect((await api(seller.read, "GET", "/v1/brands")).status).toBe(200);
});

it("counts every call of an MCP batch", async () => {
  const seller = await seedSeller("Trial batch");
  await setStatus(seller.sellerId, trial);
  let left = 2;
  vi.spyOn(env.TRIAL_SELLER_LIMIT, "limit").mockImplementation(async () => ({
    success: left-- > 0,
  }));
  const call = (id: number) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "brands_list", arguments: {} },
  });
  const response = await SELF.fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${seller.read}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify([call(1), call(2), call(3)]),
  });
  const results = (await response.json()) as Json[];
  expect(results.map(({ result }) => result.isError === true).sort()).toEqual([false, false, true]);
  left = 1;
  expect((await callTool(seller.read, "brands_list")).isError).toBe(false);
});

it("limits the dashboard of a trial seller and shows it the limits", async () => {
  const user = await seedDashboardUser("support");
  await setStatus(user.sellerId, trial);
  const cookie = await signIn(user);
  const read = async () => {
    const response = await dashboard("/app/ops/hostedBilling.trialLimits", { body: {}, cookie });
    return { status: response.status, body: (await response.json()) as Json };
  };
  await useEventBytes(user.sellerId, 60_000_000);
  vi.setSystemTime(start + 12 * hour);
  expect(await read()).toEqual({
    status: 200,
    body: {
      limits: {
        licenses: 0,
        license_limit: 10_000,
        event_bytes: 10_000_000,
        event_byte_limit: allowance,
        requests_per_minute: 1_200,
      },
    },
  });
  const limiter = vi.spyOn(env.TRIAL_SELLER_LIMIT, "limit").mockResolvedValue({ success: false });
  expect((await read()).status).toBe(429);
  limiter.mockRestore();
  await setStatus(user.sellerId, { ...trial, plan: "start" });
  expect((await read()).body).toEqual({ limits: null });
});
