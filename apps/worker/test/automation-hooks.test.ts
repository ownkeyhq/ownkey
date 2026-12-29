import { env } from "cloudflare:test";
import {
  deliverAutomation,
  generateApiKey,
  hashApiKey,
  newId,
  queueAutomation,
} from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backgroundContext } from "../src/background";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, type Json, seedCatalog, seedSeller } from "./helpers";
import { consume, seedLicense, seedWorld } from "./lemonsqueezy";

const callback = "https://hooks.zapier.com/hooks/standard/123/private-one/";
const second = "https://hooks.zapier.com/hooks/standard/123/private-two/";
const event = "customer.created";
const historyPath = "/app/ops/automation.history";
const retryPath = "/app/ops/automation.retry";

beforeEach(() => {
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
});
afterEach(() => vi.restoreAllMocks());

function background() {
  return backgroundContext(env, "", () => {});
}

async function credential(sellerId: string, scope = "automation_read") {
  const id = newId("apk");
  const key = generateApiKey("test");
  await env.DB.prepare(`INSERT INTO api_keys (id, seller_id, name, prefix, hash, scope)
    VALUES (?, ?, 'Test connection', ?, ?, ?)`)
    .bind(id, sellerId, key.slice(0, 12), await hashApiKey(key), scope)
    .run();
  return { id, key };
}

function hook(key: string, operation: string, body: unknown) {
  return api(key, "POST", `/v1/automation/hooks/${operation}`, body);
}

async function subscribe(key: string, target_url = callback, filters: object = { event }) {
  const response = await hook(key, "subscribe", { ...filters, target_url });
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ id: expect.stringMatching(/^whe_[a-z0-9]+$/) });
  return response.body.id as string;
}

async function customer(sellerId: string) {
  const id = newId("cus");
  await env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)")
    .bind(id, sellerId, `${id}@example.test`)
    .run();
  return id;
}

async function delivery(endpointId: string) {
  const row = await env.DB.prepare(`SELECT id, event_id, status, attempts, next_attempt_at
    FROM webhook_deliveries WHERE endpoint_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
    .bind(endpointId)
    .first<{
      id: string;
      event_id: string;
      status: string;
      attempts: number;
      next_attempt_at: string | null;
    }>();
  if (!row) throw new Error("Missing webhook delivery");
  return row;
}

async function stored(id: string) {
  return env.DB.prepare("SELECT url, secret, disabled_at FROM webhook_endpoints WHERE id = ?")
    .bind(id)
    .first<{ url: string; secret: string; disabled_at: string | null }>();
}

async function pending() {
  const { sellerId } = await seedSeller();
  const connection = await credential(sellerId);
  const id = await subscribe(connection.key);
  await customer(sellerId);
  const row = await delivery(id);
  return { sellerId, connection, id, deliveryId: row.id, eventId: row.event_id };
}

it("rule-14: rejects unsupported callbacks without reflecting them and binds a sealed subscription to the key and filters", async () => {
  const seller = await seedSeller();
  const { key } = await credential(seller.sellerId);
  for (const target_url of [
    "http://hooks.zapier.com/a/private-one",
    "https://hooks.zapier.com@elsewhere.test/a/private-one",
    "https://hooks.zapier.com.evil.test/a/private-one",
    "https://hooks.zapier.com:8080/a/private-one",
    `${callback}?redirect=other`,
    `${callback}#fragment`,
    `${callback}../other`,
    `${callback}%2F`,
    `https://hooks.zapier.com/a/${"a".repeat(2048)}`,
  ]) {
    const result = await hook(key, "subscribe", { event, target_url });
    expect(result.status).toBe(400);
    expect(result.text).not.toContain(target_url);
    expect(result.text).not.toContain("private-one");
  }
  for (const unauthorized of [seller.admin, seller.read]) {
    expect((await hook(unauthorized, "subscribe", { event, target_url: callback })).status).toBe(
      403,
    );
  }
  expect((await hook(key, "subscribe", { event: "anything", target_url: callback })).status).toBe(
    400,
  );
  const [id, retry] = await Promise.all([subscribe(key), subscribe(key)]);
  expect(retry).toBe(id);
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 199)
      INSERT INTO webhook_endpoints (id, seller_id, url, secret, events)
      SELECT 'whe_full' || i, ?, '', '', '[]' FROM n`,
  )
    .bind(seller.sellerId)
    .run();
  const full = await hook(key, "subscribe", { event, target_url: `${callback}-more` });
  expect(full).toMatchObject({
    status: 409,
    body: { error: { message: expect.stringContaining("at most 200 active Zaps") } },
  });
  expect(await subscribe(key)).toBe(id);
  await env.DB.prepare("DELETE FROM webhook_endpoints WHERE id LIKE 'whe_full%'").run();
  expect(await stored(id)).toEqual({
    url: expect.stringMatching(/^v1\./),
    secret: await hashApiKey(callback),
    disabled_at: null,
  });
  expect(
    (await hook(key, "subscribe", { event: "license.created", target_url: callback })).status,
  ).toBe(409);
  const sibling = await credential(seller.sellerId, "automation_write");
  expect((await hook(sibling.key, "unsubscribe", { id })).status).toBe(404);
  expect(await subscribe(sibling.key)).not.toBe(id);
  for (let i = 0; i < 2; i++) expect((await hook(key, "unsubscribe", { id })).body).toEqual({});
  expect(await stored(id)).toEqual({ url: "", secret: "", disabled_at: expect.any(String) });
  expect(await subscribe(key)).not.toBe(id);
});

it("uses exact seller, brand, product and event filters and never replays earlier records on subscribe", async () => {
  const world = await seedWorld();
  const { key } = await credential(world.seller.sellerId);
  const { brand, product } = await seedCatalog(world.seller, "-two");
  const foreign = await seedCatalog(await seedSeller());
  const filter = {
    event: "license.created",
    brand_id: world.product.brand_id,
    product_id: world.product.id,
  };
  expect((await hook(key, "recent", filter)).body).toEqual({ items: [] });
  for (const invalid of [
    { brand_id: foreign.brand.id },
    { product_id: foreign.product.id },
    { brand_id: brand.id },
  ]) {
    expect(
      (await hook(key, "subscribe", { ...filter, ...invalid, target_url: callback })).status,
    ).toBe(400);
    expect((await hook(key, "recent", { ...filter, ...invalid })).status).toBe(400);
  }
  const old = await seedLicense(world);
  const id = await subscribe(key, callback, filter);
  const other = await subscribe(key, second, {
    event: filter.event,
    brand_id: brand.id,
    product_id: product.id,
  });
  const latest = await seedLicense(world, { paidUntil: null });
  const rows = await env.DB.prepare(
    "SELECT endpoint_id,event_id FROM webhook_deliveries WHERE seller_id = ?",
  )
    .bind(world.seller.sellerId)
    .all();
  expect(rows.results).toEqual([{ endpoint_id: id, event_id: expect.any(String) }]);
  expect(other).not.toBe(id);
  const recent = await hook(key, "recent", filter);
  expect(recent.body.items.map((item: Json) => item.license_id)).toEqual([latest.id, old.id]);
  expect(recent.body.items[0]).toMatchObject({
    ...filter,
    id: rows.results[0]?.event_id,
    paid_until: null,
  });
  expect(recent.text).not.toContain(latest.key);
  expect((await hook(key, "recent", { event: filter.event, product_id: product.id })).body).toEqual(
    { items: [] },
  );
});

it("rule-14 and rule-26: the queue sends only a pointer; the live credential and receiving Zap resolve the same allowlisted event as recent", async () => {
  const { sellerId } = await seedSeller();
  const { key } = await credential(sellerId);
  const sibling = await credential(sellerId);
  const foreign = await credential((await seedSeller()).sellerId);
  const id = await subscribe(key);
  const other = await subscribe(key, second);
  const customerId = await customer(sellerId);
  const row = await delivery(id);
  const pointer = { id, delivery_id: row.id };
  expect((await hook(key, "resolve", pointer)).body).toEqual({ items: [] });
  await env.DB.prepare(`UPDATE automation_events SET payload = json_set(payload,
    '$.key', 'private-key', '$.fingerprint_hash', 'private-hash', '$.url', ?, '$.id','forged') WHERE id = ?`)
    .bind(callback, row.event_id)
    .run();
  const outbound = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 204 }));
  await queueAutomation(background(), sellerId);
  expect(vi.mocked(env.EVENTS.send).mock.calls).toContainEqual([{ eventId: row.id }]);
  expect((await consume([row.id, row.id])).retryMessages).toEqual([]);
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(outbound).toHaveBeenCalledWith(callback, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delivery_id: row.id }),
    signal: expect.any(AbortSignal),
  });
  const result = await hook(key, "resolve", { ...pointer, customer_id: "forged" });
  expect(result.body).toEqual({
    items: [
      {
        id: row.event_id,
        event,
        occurred_at: expect.stringMatching(/Z$/),
        origin: "ownkey",
        customer_id: customerId,
        brand_id: null,
        product_id: null,
      },
    ],
  });
  expect((await hook(key, "recent", { event })).body).toEqual(result.body);
  for (const wrong of [sibling, foreign]) {
    expect((await hook(wrong.key, "resolve", pointer)).body).toEqual({ items: [] });
  }
  expect((await hook(key, "resolve", { ...pointer, id: other })).body).toEqual({ items: [] });
  expect((await hook(key, "resolve", { id, delivery_id: newId("whd") })).body).toEqual({
    items: [],
  });
  await hook(key, "unsubscribe", { id });
  expect((await hook(key, "resolve", pointer)).body).toEqual({ items: [] });
});

it("410 only disables that Zap, old queued messages cannot reach a replacement, and a revoked key cannot retry", async () => {
  const { sellerId } = await seedSeller();
  const connection = await credential(sellerId);
  const a = await subscribe(connection.key);
  const b = await subscribe(connection.key, second);
  await customer(sellerId);
  const rowA = await delivery(a);
  const rowB = await delivery(b);
  const ctx = background();
  const outbound = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 410 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  ctx.fetch = outbound;
  await deliverAutomation(ctx, rowA.id);
  expect(await stored(a)).toEqual({ url: "", secret: "", disabled_at: expect.any(String) });
  expect((await stored(b))?.disabled_at).toBeNull();
  const replacement = await subscribe(connection.key);
  expect(replacement).not.toBe(a);
  await deliverAutomation(ctx, rowA.id);
  await deliverAutomation(ctx, rowB.id);
  expect(outbound.mock.calls.map(([url]) => url)).toEqual([callback, second]);
  const due = (await delivery(b)).next_attempt_at;
  expect(due).not.toBeNull();
  await env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), connection.id)
    .run();
  ctx.now = () => new Date(due!);
  await deliverAutomation(ctx, rowB.id);
  expect(outbound).toHaveBeenCalledTimes(2);
  expect((await delivery(b)).status).toBe("canceled");
  expect((await stored(replacement))?.url).toBe("");
  expect((await hook(connection.key, "recent", { event })).status).toBe(401);
});

it("rule-18: failed enqueue, lost queue message, expired send lease and racing retries converge on one acknowledged delivery", async () => {
  const { sellerId, connection, id, deliveryId, eventId } = await pending();
  const ctx = background();
  const queue = vi.mocked(ctx.events!.send);
  const messages = () => queue.mock.calls.filter(([body]) => body.eventId === deliveryId);
  queue.mockRejectedValueOnce(new Error("Queue down"));
  await queueAutomation(ctx, sellerId);
  expect(await delivery(id)).toMatchObject({ status: "pending", attempts: 0 });
  await Promise.all([queueAutomation(ctx, null), queueAutomation(ctx, sellerId)]);
  expect(messages()).toHaveLength(2);
  const lease = (await delivery(id)).next_attempt_at;
  expect(lease).not.toBeNull();
  ctx.now = () => new Date(lease!);
  await queueAutomation(ctx, null);
  expect(messages()).toHaveLength(3);
  let inFlight: Json;
  let beforeExpiry = 0;
  const send = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(async () => {
      inFlight = (await hook(connection.key, "resolve", { id, delivery_id: deliveryId })).body;
      await queueAutomation(ctx, sellerId);
      beforeExpiry = messages().length;
      const secondLease = (await delivery(id)).next_attempt_at;
      ctx.now = () => new Date(secondLease!);
      await queueAutomation(ctx, null);
      await Promise.all([deliverAutomation(ctx, deliveryId), deliverAutomation(ctx, deliveryId)]);
      // The expired consumer's late response must not overwrite a newer success or stop this Zap.
      return new Response(null, { status: 410 });
    })
    .mockResolvedValue(new Response(null, { status: 200 }));
  ctx.fetch = send;
  await deliverAutomation(ctx, deliveryId);
  expect(beforeExpiry).toBe(3);
  expect(inFlight).toMatchObject({ items: [{ id: eventId }] });
  expect(messages()).toEqual(Array.from({ length: 4 }, () => [{ eventId: deliveryId }]));
  expect(send).toHaveBeenCalledTimes(2);
  expect((await stored(id))?.disabled_at).toBeNull();
  expect(await delivery(id)).toMatchObject({
    status: "delivered",
    attempts: 2,
    event_id: eventId,
    next_attempt_at: null,
  });
});

it("rule-14: timeouts, 429 and 5xx back off without logging a callback, then stop after seven attempts", async () => {
  const { id, deliveryId, eventId } = await pending();
  const ctx = background();
  let now = Date.now();
  ctx.now = () => new Date(now);
  const logs: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
  }
  const outbound = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new DOMException(`Timeout ${callback}`, "TimeoutError"))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "601" } }))
    .mockImplementation(async () => new Response(callback, { status: 503 }));
  ctx.fetch = outbound;
  for (let i = 1; i <= 7; i++) {
    await deliverAutomation(ctx, deliveryId);
    const row = await delivery(id);
    expect(row).toMatchObject({
      attempts: i,
      event_id: eventId,
      status: i === 7 ? "failed" : "pending",
    });
    if (i === 7) expect(row.next_attempt_at).toBeNull();
    else {
      const next = Date.parse(row.next_attempt_at!);
      expect(next - now).toBeGreaterThanOrEqual(i === 2 ? 601000 : 60000);
      now = next - 1;
      await deliverAutomation(ctx, deliveryId);
      now = next;
    }
  }
  await deliverAutomation(ctx, deliveryId);
  expect(outbound).toHaveBeenCalledTimes(7);
  expect(logs.join("\n")).not.toContain("private-one");
});

it("a redirect is terminal; only the seller's admin can retry a failed delivery with the original event ID", async () => {
  const owner = await seedDashboardUser();
  const cookie = await signIn(owner);
  const foreign = await signIn(await seedDashboardUser());
  const support = await signIn(await seedDashboardUser("support"));
  const connection = await credential(owner.sellerId);
  const id = await subscribe(connection.key);
  await customer(owner.sellerId);
  const row = await delivery(id);
  const ctx = background();
  const outbound = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.redirect("https://untrusted.example.test", 307))
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  ctx.fetch = outbound;
  await deliverAutomation(ctx, row.id);
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(outbound.mock.calls[0]?.[1]?.redirect).toBe("manual");
  const body = { delivery_id: row.id };
  expect((await dashboard(historyPath, { cookie: support })).status).toBe(403);
  expect((await dashboard(retryPath, { cookie: support, body })).status).toBe(403);
  expect(await (await dashboard(historyPath, { cookie: foreign })).json()).toEqual({
    items: [],
    next: null,
  });
  expect((await dashboard(retryPath, { cookie: foreign, body })).status).toBe(409);
  const history = await dashboard(historyPath, { cookie });
  expect(await history.json()).toEqual({
    items: [
      {
        id: row.id,
        event,
        event_id: row.event_id,
        api_key_id: connection.id,
        status: "failed",
        attempts: 1,
        created_at: expect.any(String),
        updated_at: expect.any(String),
        next_attempt_at: null,
        can_retry: true,
      },
    ],
    next: null,
  });
  const results = await Promise.all([
    dashboard(retryPath, { cookie, body }),
    dashboard(retryPath, { cookie, body }),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  expect(await results.find((result) => result.ok)?.json()).toEqual({ id: row.id });
  expect(env.EVENTS.send).toHaveBeenCalledWith({ eventId: row.id });
  await deliverAutomation(ctx, row.id);
  expect((await hook(connection.key, "resolve", { id, ...body })).body.items[0].id).toBe(
    row.event_id,
  );
  expect(await (await dashboard(historyPath, { cookie })).json()).toMatchObject({
    items: [{ id: row.id, attempts: 2, status: "delivered", can_retry: false }],
  });
  expect((await dashboard(retryPath, { cookie, body })).status).toBe(409);
});

it("paginates tied timestamps, bounds dispatch batches, and blocks a queued message after unsubscribe", async () => {
  const user = await seedDashboardUser();
  const cookie = await signIn(user);
  const { key } = await credential(user.sellerId);
  const id = await subscribe(key);
  await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<41)
    INSERT INTO customers (id,seller_id,email) SELECT ? || i, ?, i || '@example.test' FROM n`)
    .bind(newId("cus"), user.sellerId)
    .run();
  const first = await (await dashboard(historyPath, { cookie })).json<Json>();
  expect(first.items.length).toBe(25);
  const last = await (
    await dashboard(historyPath, { cookie, body: { cursor: first.next } })
  ).json<Json>();
  expect(last.next).toBeNull();
  expect(new Set([...first.items, ...last.items].map((item) => item.id)).size).toBe(41);
  const ctx = background();
  const outbound = vi.fn<typeof fetch>();
  ctx.fetch = outbound;
  await queueAutomation(ctx, user.sellerId);
  expect(env.EVENTS.send).toHaveBeenCalledTimes(40);
  await queueAutomation(ctx, user.sellerId);
  expect(env.EVENTS.send).toHaveBeenCalledTimes(41);
  await hook(key, "unsubscribe", { id });
  await deliverAutomation(ctx, first.items[0].id);
  expect(outbound).not.toHaveBeenCalled();
});

it("checks the effective deadline after grace, renewal, and suspension at both send and resolution", async () => {
  const world = await seedWorld();
  const { key } = await credential(world.seller.sellerId);
  const id = await subscribe(key, callback, { event: "license.expiring" });
  const expired = await subscribe(key, second, { event: "license.expired" });
  const day = 86_400_000;
  const paid = new Date(Date.now() - 7 * day).toISOString();
  const deadline = new Date(Date.parse(paid) + 14 * day).toISOString();
  const license = await seedLicense(world, { paidUntil: paid });
  const sub = newId("sub");
  await env.DB.prepare(`INSERT INTO subscriptions (id,seller_id,license_id,connection_id,external_subscription_id,status)
    VALUES (?, ?, ?, ?, 'test', 'past_due')`)
    .bind(sub, world.seller.sellerId, license.id, world.connection)
    .run();
  async function notify(name: string, end: string) {
    const eventId = newId("evt");
    await env.DB.prepare(`INSERT INTO automation_events (id,seller_id,event,brand_id,product_id,payload)
      SELECT ?,seller_id,?,brand_id,product_id,json_set(payload,'$.access_until',?) FROM automation_license_details WHERE id=?`)
      .bind(eventId, name, end, license.id)
      .run();
    return (await env.DB.prepare("SELECT id FROM webhook_deliveries WHERE event_id = ?")
      .bind(eventId)
      .first<string>("id"))!;
  }
  const ctx = background();
  const outbound = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
  ctx.fetch = outbound;
  // An expiry before the Zap was enabled must not be backfilled.
  expect(await notify("license.expired", paid)).toBeNull();
  await env.DB.prepare("UPDATE webhook_endpoints SET created_at = ? WHERE id = ?")
    .bind(new Date(Date.parse(paid) - day).toISOString(), expired)
    .run();
  await deliverAutomation(ctx, await notify("license.expired", paid));
  expect(outbound).not.toHaveBeenCalled();
  const warning = await notify("license.expiring", deadline);
  await deliverAutomation(ctx, warning);
  expect((await hook(key, "resolve", { id, delivery_id: warning })).body.items[0]).toMatchObject({
    paid_until: paid,
    access_until: deadline,
  });
  const stale = await notify("license.expiring", deadline);
  await env.DB.prepare("UPDATE subscriptions SET grace_blocked = 1 WHERE id = ?").bind(sub).run();
  expect((await hook(key, "resolve", { id, delivery_id: warning })).body).toEqual({ items: [] });
  await deliverAutomation(ctx, stale);
  expect(outbound).toHaveBeenCalledTimes(1);
  const ended = await notify("license.expired", paid);
  await deliverAutomation(ctx, ended);
  expect((await hook(key, "resolve", { id: expired, delivery_id: ended })).body.items).toHaveLength(
    1,
  );
  const beforeRenewal = await notify("license.expired", paid);
  await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
    .bind(deadline, license.id)
    .run();
  await deliverAutomation(ctx, beforeRenewal);
  expect((await hook(key, "resolve", { id: expired, delivery_id: ended })).body).toEqual({
    items: [],
  });
  const beforeSuspension = await notify("license.expiring", deadline);
  await env.DB.prepare("UPDATE licenses SET disabled_at = ? WHERE id = ?")
    .bind(paid, license.id)
    .run();
  await deliverAutomation(ctx, beforeSuspension);
  expect(outbound).toHaveBeenCalledTimes(2);
});
