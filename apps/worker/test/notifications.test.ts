import {
  applyD1Migrations,
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  env,
  getQueueResult,
} from "cloudflare:test";
import { newId, type OpContext, type PushMessage } from "@ownkey/core";
import { connectionColumns, connections } from "@ownkey/core/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fromBase64Url, toBase64Url } from "../../../packages/core/src/encoding";
import { queuePendingPushes } from "../../../packages/core/src/notifications/delivery";
import { noticesReady } from "../../../packages/core/src/notifications/notices";
import {
  applyWebhook,
  parseWebhook,
} from "../../../packages/core/src/providers/lemonsqueezy/events";
import worker from "../src/index";
import { dashboard, signIn } from "./dashboard-keys";
import { api, type Json } from "./helpers";
import {
  drain,
  fakeLemonSqueezyApi,
  order as lemonOrder,
  subscription as lemonSubscription,
  post as postLemon,
  seedWorld,
  webhookBody,
} from "./lemonsqueezy";
import {
  consumeEvents,
  deliverPolar,
  event,
  fakeProviders,
  order,
  type PolarWorld,
  seedPolarWorld,
  subscription,
} from "./polar";

const device = (name: string) => `https://fcm.googleapis.com/fcm/send/${name}`;
const p256dh =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const auth = "BTBZMqHH6r4Tts7J_aSIgg";

it("bounds the pending push sweep by creation time on the pending index", async () => {
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = drizzle(env.DB, {
    logger: {
      logQuery(sql, params) {
        queries.push({ sql, params });
      },
    },
  });
  await queuePendingPushes(db, env.EMAIL_QUEUE, null, new Date("2000-01-02T00:00:00Z"), 600_000);
  expect(queries).toHaveLength(1);
  const [query] = queries;
  if (!query) throw new Error("Missing pending push sweep query");
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
    .bind(...query.params)
    .all<{ detail: string }>();
  expect(results.map(({ detail }) => detail)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(
        /SEARCH notifications USING (?:COVERING )?INDEX notifications_pushed_created_idx \(pushed_at=\? AND created_at>\? AND created_at<\?\)/,
      ),
    ]),
  );
});

let world: PolarWorld;
let owner: { userId: string; cookie: string };
let support: { userId: string; cookie: string };
let vapid: string;
const pushes: { endpoint: string; headers: Headers; body: ArrayBuffer }[] = [];
const queued: PushMessage[] = [];
let queueDown = false;
let seq = 0;

async function member(role: "owner" | "support", sellerId?: string) {
  const userId = newId("usr");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(
      userId,
      `${userId}@example.test`,
    ),
    env.DB.prepare(
      "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, ?)",
    ).bind(newId("sus"), sellerId ?? world.seller.sellerId, userId, role),
  ]);
  return { userId, cookie: await signIn({ sellerId: sellerId ?? world.seller.sellerId, userId }) };
}

async function op(cookie: string, name: string, body: Json = {}) {
  const response = await dashboard(`/app/ops/${name}`, { cookie, body });
  return { status: response.status, body: (await response.json()) as Json };
}

async function registerDevice(cookie: string, name: string) {
  const saved = await op(cookie, "notifications.registerDevice", {
    endpoint: device(name),
    p256dh,
    auth,
    user_agent: "Synthetic browser",
  });
  expect(saved.status).toBe(200);
}

async function notices(userId: string) {
  return (
    await env.DB.prepare(
      "SELECT id, kind, pushed_at FROM notifications WHERE user_id = ? ORDER BY created_at, id",
    )
      .bind(userId)
      .all<{ id: string; kind: string; pushed_at: string | null }>()
  ).results;
}

async function consumePushes(messages: PushMessage[]) {
  const batch = createMessageBatch(
    "ownkey-email-staging",
    messages.map((body, i) => ({ id: `push-${i}`, timestamp: new Date(), attempts: 1, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, { ...env, VAPID_PRIVATE_KEY: vapid } as Env, ctx);
  return getQueueResult(batch, ctx);
}

async function readPush(body: ArrayBuffer) {
  const record = new Uint8Array(body);
  const receiverPublic = fromBase64Url(p256dh);
  const authSecret = fromBase64Url(auth);
  if (!receiverPublic || !authSecret) throw new Error("Invalid push test keys");
  const algorithm = { name: "ECDH", namedCurve: "P-256" };
  const receiverKey = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x: toBase64Url(receiverPublic.slice(1, 33)),
      y: toBase64Url(receiverPublic.slice(33)),
      d: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
    },
    algorithm,
    false,
    ["deriveBits"],
  );
  const salt = record.slice(0, 16);
  const ciphertextOffset = 21 + new DataView(body).getUint8(20);
  const senderPublic = record.slice(21, ciphertextOffset);
  const senderKey = await crypto.subtle.importKey("raw", senderPublic, algorithm, false, []);
  const sharedSecret = await crypto.subtle.deriveBits(
    { name: "ECDH", public: senderKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
    receiverKey,
    256,
  );
  const encoder = new TextEncoder();
  const derive = async (
    key: ArrayBuffer,
    salt: Uint8Array<ArrayBuffer>,
    info: Uint8Array,
    bits: number,
  ) =>
    crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: new Uint8Array(info) },
      await crypto.subtle.importKey("raw", key, "HKDF", false, ["deriveBits"]),
      bits,
    );
  const info = new Uint8Array([
    ...encoder.encode("WebPush: info\0"),
    ...receiverPublic,
    ...senderPublic,
  ]);
  const material = await derive(sharedSecret, authSecret, info, 256);
  const key = await crypto.subtle.importKey(
    "raw",
    await derive(material, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 128),
    "AES-GCM",
    false,
    ["decrypt"],
  );
  const iv = await derive(material, salt, encoder.encode("Content-Encoding: nonce\0"), 96);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    record.slice(ciphertextOffset),
  );
  return JSON.parse(new TextDecoder().decode(plaintext.slice(0, -1)));
}

async function sale() {
  seq += 1;
  const paid = event("order.paid", order(`ord_push_${seq}`, { email: `buyer${seq}@example.com` }));
  await deliverPolar(world.connection, paid);
  return paid;
}

beforeAll(async () => {
  world = await seedPolarWorld();
  owner = await member("owner");
  support = await member("support");
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  vapid = btoa(String.fromCharCode(...pkcs8));
  const providers = fakeProviders();
  const vendors = providers.spy.getMockImplementation();
  providers.spy.mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://fcm.googleapis.com/")) return vendors?.(input, init) as never;
    pushes.push({
      endpoint: url,
      headers: new Headers(init?.headers),
      body: await new Response(init?.body).arrayBuffer(),
    });
    return new Response(null, { status: url.endsWith("/gone") ? 410 : 201 });
  });
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockImplementation((async (
    messages: Iterable<MessageSendRequest>,
  ) => {
    const bodies = [...messages].map((m) => m.body as PushMessage);
    if (queueDown && bodies.some((body) => body.notificationId)) throw new Error("queue down");
    queued.push(...bodies);
  }) as never);
  vi.spyOn(env.EMAIL_QUEUE, "send").mockResolvedValue(undefined as never);
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  pushes.length = 0;
  queued.length = 0;
});

describe("seller notifications", () => {
  it("notifies each seller user once per sale and pushes to the owner's devices", async () => {
    for (const name of ["laptop", "gone"]) {
      await registerDevice(owner.cookie, name);
    }

    const paid = await sale();
    const [ownerNotice] = await notices(owner.userId);
    expect(ownerNotice).toMatchObject({ kind: "sale", pushed_at: null });
    expect(await notices(support.userId)).toHaveLength(1);
    expect(queued.flatMap((m) => m.notificationId ?? []).sort()).toEqual(
      [ownerNotice?.id, (await notices(support.userId))[0]?.id].sort(),
    );

    const [{ id: eventId }] = (
      await env.DB.prepare("SELECT id FROM provider_events WHERE external_event_id = ?")
        .bind(paid.id)
        .all<{ id: string }>()
    ).results as [{ id: string }];
    expect(
      (await api(world.seller.admin, "POST", `/v1/provider-events/${eventId}/replay`)).status,
    ).toBe(200);
    await consumeEvents([eventId]);
    expect(await notices(owner.userId)).toHaveLength(1);
    expect(await notices(support.userId)).toHaveLength(1);

    const result = await consumePushes([{ notificationId: ownerNotice?.id ?? "" }]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(pushes.map((p) => p.endpoint).sort()).toEqual([device("gone"), device("laptop")]);
    const sent = pushes.find((p) => p.endpoint === device("laptop"));
    if (!sent) throw new Error("The laptop did not receive a push");
    expect(sent.headers.get("content-encoding")).toBe("aes128gcm");
    expect(sent.headers.get("authorization")).toMatch(
      /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/,
    );
    const settings = await op(owner.cookie, "notifications.getSettings");
    expect(settings.body.devices.map((d: Json) => d.endpoint)).toEqual([device("laptop")]);

    pushes.length = 0;
    await consumePushes([{ notificationId: ownerNotice?.id ?? "" }]);
    expect(pushes).toEqual([]);

    const list = await op(owner.cookie, "notifications.list");
    expect(list.body.unread).toBe(1);
    expect(list.body.notifications[0]).toMatchObject({
      kind: "sale",
      title: "New sale · $41.18",
      body: `Lazy Blocks Pro - Personal · buyer${seq}@example.com`,
      url: expect.stringMatching(/^\/payments\/pay_/),
    });
    expect(await readPush(sent.body)).toEqual({
      title: "$41.18 · New sale",
      body: "Lazy Blocks Pro - Personal · A Buyer",
      url: list.body.notifications[0].url,
      tag: ownerNotice?.id,
    });
  });

  it("keeps a turned-off event in the list without pushing it", async () => {
    const off = await op(owner.cookie, "notifications.updateSettings", { sales: false });
    expect(off.body.events).toEqual({
      sales: false,
      renewals: true,
      refunds: true,
      subscriptions: true,
    });
    await sale();
    const latest = (await notices(owner.userId)).at(-1);
    await consumePushes([{ notificationId: latest?.id ?? "" }]);
    expect(pushes).toEqual([]);

    const list = await op(owner.cookie, "notifications.list");
    expect(list.body.unread).toBe(2);
    const read = await op(owner.cookie, "notifications.markRead", {
      notification: list.body.notifications[0].id,
    });
    expect(read.body.unread).toBe(1);
    expect((await op(owner.cookie, "notifications.markRead")).body.unread).toBe(0);
    expect((await op(support.cookie, "notifications.list")).body.unread).toBe(2);
    await op(owner.cookie, "notifications.updateSettings", { sales: true });
  });

  it("acknowledges the provider event when the push queue refuses the message", async () => {
    seq += 1;
    queueDown = true;
    const result = await deliverPolar(
      world.connection,
      event("order.paid", order(`ord_push_${seq}`, { email: `buyer${seq}@example.com` })),
    ).finally(() => {
      queueDown = false;
    });
    expect(result?.retryMessages).toEqual([]);
    expect(result?.explicitAcks).toHaveLength(1);
    expect((await notices(owner.userId)).at(-1)).toMatchObject({ kind: "sale", pushed_at: null });
  });

  it("notifies a cancellation and a failed renewal once each, on the transition", async () => {
    await registerDevice(owner.cookie, "laptop");
    seq += 1;
    const subId = `sub_push_${seq}`;
    await deliverPolar(
      world.connection,
      event(
        "order.paid",
        order(`ord_push_${seq}`, { subscription: subscription(subId, {}), customerId: subId }),
      ),
    );
    const failed = event(
      "subscription.past_due",
      subscription(subId, { status: "past_due", modifiedAt: "2026-11-20T10:00:00Z" }),
    );
    await deliverPolar(world.connection, failed);
    const canceled = event(
      "subscription.updated",
      subscription(subId, { cancel: true, modifiedAt: "2026-11-21T10:00:00Z" }),
    );
    await deliverPolar(world.connection, canceled);
    await deliverPolar(
      world.connection,
      event(
        "subscription.updated",
        subscription(subId, { cancel: true, modifiedAt: "2026-11-22T10:00:00Z" }),
      ),
    );
    const kinds = (await notices(support.userId)).map((n) => n.kind);
    expect(kinds.filter((k) => k === "renewal_failed")).toHaveLength(1);
    expect(kinds.filter((k) => k === "subscription_canceled")).toHaveLength(1);
    const list = await op(support.cookie, "notifications.list", { limit: 1 });
    expect(list.body.notifications[0]).toMatchObject({
      kind: "subscription_canceled",
      title: "Subscription canceled · $49.00",
      url: expect.stringMatching(/^\/licenses\/lic_/),
    });

    const subscriptionPushes = (await notices(owner.userId)).filter(
      ({ kind }) => kind === "renewal_failed" || kind === "subscription_canceled",
    );
    await consumePushes(subscriptionPushes.map(({ id }) => ({ notificationId: id })));
    const payloads = await Promise.all(pushes.map(({ body }) => readPush(body)));
    expect(payloads).toHaveLength(2);
    expect(payloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Renewal failed",
          body: "Lazy Blocks Pro - Personal · A Buyer",
        }),
        expect.objectContaining({
          title: "Subscription canceled",
          body: "Lazy Blocks Pro - Personal · A Buyer",
        }),
      ]),
    );
  });

  it("notifies a Polar subscription canceled at once, not only at period end", async () => {
    seq += 1;
    const subId = `sub_push_${seq}`;
    await deliverPolar(
      world.connection,
      event(
        "order.paid",
        order(`ord_push_${seq}`, { subscription: subscription(subId, {}), customerId: subId }),
      ),
    );
    await deliverPolar(
      world.connection,
      event(
        "subscription.canceled",
        subscription(subId, { status: "canceled", modifiedAt: "2026-11-21T10:00:00Z" }),
      ),
    );
    const kinds = (await notices(support.userId)).map((n) => n.kind);
    expect(kinds.at(-1)).toBe("subscription_canceled");
  });

  it("pushes to the twenty devices a person used last", async () => {
    await registerDevice(owner.cookie, "kept-owner");
    for (let i = 0; i < 21; i++) await registerDevice(support.cookie, `many-${i}`);
    await registerDevice(support.cookie, "many-1");
    await registerDevice(support.cookie, "many-new");
    const { results } = await env.DB.prepare(
      "SELECT endpoint FROM push_subscriptions WHERE user_id = ?",
    )
      .bind(support.userId)
      .all<{ endpoint: string }>();
    const kept = results.map(({ endpoint }) => endpoint);
    expect(kept).toHaveLength(20);
    expect(kept).toContain(device("many-1"));
    expect(kept).toContain(device("many-new"));
    expect(kept).not.toContain(device("many-0"));
    expect(kept).not.toContain(device("many-2"));
    const others = await op(owner.cookie, "notifications.getSettings");
    expect(others.body.devices.length).toBeGreaterThan(0);
  });

  it("accepts only browser push services as device endpoints", async () => {
    const refused = await op(support.cookie, "notifications.registerDevice", {
      endpoint: "https://attacker.example/collect",
      p256dh,
      auth,
    });
    expect(refused.status).toBe(400);
    const otherPort = new URL(device("phone"));
    otherPort.port = "8443";
    const ported = await op(support.cookie, "notifications.registerDevice", {
      endpoint: otherPort.href,
      p256dh,
      auth,
    });
    expect(ported.status).toBe(400);
    const badKey = await op(support.cookie, "notifications.registerDevice", {
      endpoint: device("phone"),
      p256dh: "short",
      auth,
    });
    expect(badKey.status).toBe(400);
    const offCurve = await op(support.cookie, "notifications.registerDevice", {
      endpoint: device("phone"),
      p256dh: `BA${"A".repeat(85)}`,
      auth,
    });
    expect(offCurve.body.error.message).toBe("p256dh: a P-256 public key");
    const keyCall = await api(world.seller.admin, "POST", "/app/ops/notifications.list");
    expect(keyCall.status).toBe(404);
  });

  it("serves the manifest and the service worker on the dashboard origin", async () => {
    const manifest = await dashboard("/manifest.webmanifest", { method: "GET" });
    expect(manifest.headers.get("content-type")).toBe("application/manifest+json");
    expect(await manifest.json()).toMatchObject({ display: "standalone", start_url: "/overview" });
    const sw = await dashboard("/sw.js", { method: "GET" });
    expect(sw.status).toBe(200);
    expect(sw.headers.get("cache-control")).toBe("no-cache");
    expect(await sw.text()).toContain('addEventListener("push"');
    const onApi = await dashboard("/sw.js", { method: "GET", host: env.API_ORIGIN });
    expect(onApi.status).toBe(404);
  });

  it("puts renewal amounts first and refund amounts after the event, with email for unnamed buyers", async () => {
    await registerDevice(owner.cookie, "laptop");
    const customerId = "customer_without_name";
    const email = "unnamed@example.test";
    const sub = subscription("sub_push_email", {});
    const purchase = order("ord_push_email_purchase", { subscription: sub, customerId, email });
    const renewal = order("ord_push_email_renewal", {
      reason: "subscription_cycle",
      subscription: sub,
      customerId,
      email,
    });
    purchase.customer.name = null;
    renewal.customer.name = null;
    await deliverPolar(world.connection, event("order.paid", purchase));
    await deliverPolar(world.connection, event("order.paid", renewal));
    await deliverPolar(
      world.connection,
      event("order.refunded", { ...renewal, status: "partially_refunded", refunded_amount: 1200 }),
    );
    const rows = await notices(owner.userId);
    const renewalNotice = rows.findLast(({ kind }) => kind === "renewal");
    const refundNotice = rows.findLast(({ kind }) => kind === "refund");
    if (!renewalNotice || !refundNotice) throw new Error("Missing renewal or refund notification");

    await consumePushes([
      { notificationId: renewalNotice.id },
      { notificationId: refundNotice.id },
    ]);
    const payloads = await Promise.all(pushes.map(({ body }) => readPush(body)));
    expect(payloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "$41.18 · Renewal",
          body: "Lazy Blocks Pro - Personal · unnamed@example.test",
          tag: renewalNotice.id,
        }),
        expect.objectContaining({
          title: "Refund · $12.00",
          body: "Lazy Blocks Pro - Personal · unnamed@example.test",
          tag: refundNotice.id,
        }),
      ]),
    );
  });
});

describe("Lemon Squeezy cancellation pushes", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    { externalId: "902", migrate: true, retry: false },
    { externalId: "903", migrate: false, retry: false },
    { externalId: "906", migrate: false, retry: true },
  ])(
    "holds the push for 24 hours (Polar successor: $migrate, legacy retry: $retry)",
    async ({ externalId, migrate, retry }) => {
      const sellerId = world.seller.sellerId;
      const recipient = await member("owner");
      await registerDevice(recipient.cookie, `lemon-cancel-${externalId}`);
      seq += 1;
      const orderId = `ord_lemon_cancel_${seq}`;
      await deliverPolar(world.connection, event("order.paid", order(orderId, {})));
      const license = await env.DB.prepare(
        "SELECT license_id FROM payments WHERE external_payment_id = ? AND connection_id = ?",
      )
        .bind(orderId, world.connection)
        .first<string>("license_id");
      expect(license).toMatch(/^lic_/);
      const predecessor = newId("sub");
      await env.DB.prepare(
        `INSERT INTO subscriptions
        (id, seller_id, license_id, connection_id, external_subscription_id, status)
       VALUES (?, ?, ?, ?, ?, 'active')`,
      )
        .bind(predecessor, sellerId, license, world.lsConnection, externalId)
        .run();

      const canceledAt = Date.now();
      const dueAt = canceledAt + 86_400_000;
      const body = webhookBody(
        "subscription_cancelled",
        "subscriptions",
        externalId,
        lemonSubscription(externalId, {
          status: "cancelled",
          updatedAt: new Date(canceledAt).toISOString(),
          endsAt: new Date(canceledAt + 3_600_000).toISOString(),
        }),
      );
      expect((await postLemon(world.lsConnection, body)).status).toBe(200);
      await drain(world.lsConnection);
      const canceled = (await notices(recipient.userId)).find(
        (n) => n.kind === "subscription_canceled",
      );
      expect(canceled?.pushed_at).toBeNull();
      const message: PushMessage = { notificationId: canceled?.id ?? "" };
      if (retry) {
        await env.DB.prepare("UPDATE notifications SET pushed_at = ? WHERE id = ?")
          .bind(new Date(canceledAt).toISOString(), message.notificationId)
          .run();
        const deviceId = await env.DB.prepare("SELECT id FROM push_subscriptions WHERE user_id = ?")
          .bind(recipient.userId)
          .first<string>("id");
        message.deviceId = deviceId ?? "";
      }
      vi.setSystemTime(dueAt - 1);
      await consumePushes([message]);
      expect(pushes).toHaveLength(0);
      expect(queued).not.toContainEqual(message);

      if (migrate) {
        const successor = subscription("sub_push_migrated", {});
        await deliverPolar(
          world.connection,
          event("subscription.migrated", successor, {
            provider: "Lemon Squeezy",
            provider_subscription_id: externalId,
          }),
        );
        expect(
          await env.DB.prepare(
            "SELECT migrated_from_id FROM subscriptions WHERE external_subscription_id = ?",
          )
            .bind(successor.id)
            .first("migrated_from_id"),
        ).toBe(predecessor);
      }

      vi.setSystemTime(dueAt + 600_000);
      await worker.scheduled(createScheduledController({ cron: "*/10 * * * *" }), env);
      if (retry) {
        expect(env.EMAIL_QUEUE.send).toHaveBeenCalledWith(message, { delaySeconds: 1 });
        await consumePushes([message]);
      } else {
        expect(queued).toContainEqual(message);
        await consumePushes([message, message]);
      }
      const payloads = await Promise.all(pushes.map(({ body }) => readPush(body)));
      expect(payloads.map(({ title }) => title)).toEqual(migrate ? [] : ["Subscription canceled"]);
    },
  );

  it.each([true, false])(
    "discards the first cancellation after an unlinked subscription resumes (canceled again: %s)",
    async (canceledAgain) => {
      const recipient = await member("owner");
      await registerDevice(recipient.cookie, `lemon-resumed-${canceledAgain}`);
      const externalId = canceledAgain ? "904" : "905";
      const start = Date.now();
      const day = 86_400_000;
      const apply = async (after: number, status: "active" | "cancelled") => {
        vi.setSystemTime(start + after);
        const name = status === "active" ? "subscription_updated" : "subscription_cancelled";
        const body = webhookBody(
          name,
          "subscriptions",
          externalId,
          lemonSubscription(externalId, {
            order: 99998,
            status,
            updatedAt: new Date().toISOString(),
            endsAt: status === "cancelled" ? new Date(start + day * 2).toISOString() : null,
          }),
        );
        expect((await postLemon(world.lsConnection, body)).status).toBe(200);
        await drain(world.lsConnection);
      };
      await apply(0, "active");
      await apply(1_000, "cancelled");
      await apply(2_000, "active");
      if (canceledAgain) await apply(3_000, "cancelled");

      const cancellations = (await notices(recipient.userId)).filter(
        ({ kind }) => kind === "subscription_canceled",
      );
      expect(cancellations).toHaveLength(canceledAgain ? 2 : 1);
      vi.setSystemTime(start + day + 1_000);
      await consumePushes(cancellations.map(({ id }) => ({ notificationId: id })));
      expect(pushes).toHaveLength(0);

      if (canceledAgain) {
        vi.setSystemTime(start + day + 3_000);
        await consumePushes(cancellations.map(({ id }) => ({ notificationId: id })));
        const payloads = await Promise.all(pushes.map(({ body }) => readPush(body)));
        expect(payloads).toEqual([expect.objectContaining({ tag: cancellations.at(-1)?.id })]);
      }
    },
  );
});

describe("notifications from Lemon Squeezy", () => {
  it("notifies a sale, its refund and a failed renewal, but not a pause", async () => {
    const lemon = await seedWorld();
    fakeLemonSqueezyApi(lemon);
    const userId = newId("usr");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(
        userId,
        `${userId}@example.test`,
      ),
      env.DB.prepare(
        "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
      ).bind(newId("sus"), lemon.seller.sellerId, userId),
    ]);
    const deliver = async (name: string, type: string, id: string, attributes: Json) => {
      expect(
        (await postLemon(lemon.connection, webhookBody(name, type, id, attributes))).status,
      ).toBe(200);
      await drain(lemon.connection);
    };
    await deliver("order_created", "orders", "900", lemonOrder("900"));
    await deliver("order_refunded", "orders", "900", lemonOrder("900", { refunded: 5170 }));
    await deliver(
      "subscription_created",
      "subscriptions",
      "901",
      lemonSubscription("901", { order: 900 }),
    );
    await deliver(
      "subscription_paused",
      "subscriptions",
      "901",
      lemonSubscription("901", {
        order: 900,
        status: "paused",
        updatedAt: "2026-02-01T10:00:00.000Z",
      }),
    );
    await deliver(
      "subscription_resumed",
      "subscriptions",
      "901",
      lemonSubscription("901", { order: 900, updatedAt: "2026-02-02T10:00:00.000Z" }),
    );
    await deliver(
      "subscription_updated",
      "subscriptions",
      "901",
      lemonSubscription("901", {
        order: 900,
        status: "past_due",
        updatedAt: "2026-02-03T10:00:00.000Z",
      }),
    );
    expect((await notices(userId)).map((n) => n.kind)).toEqual([
      "sale",
      "refund",
      "renewal_failed",
    ]);
  });
});

describe("schema before migration 0030", () => {
  it("records a Lemon Squeezy payment without the notifications table", async () => {
    const d1 = env.TEST_MIGRATION_DB;
    await applyD1Migrations(
      d1,
      env.TEST_MIGRATIONS.filter((migration) => !migration.name.startsWith("0030")),
    );
    expect(await noticesReady(d1)).toBe(false);
    await d1.batch([
      d1.prepare("INSERT INTO sellers (id, name) VALUES ('sel_old', 'Old schema')"),
      d1.prepare("INSERT INTO users (id, email) VALUES ('usr_old', 'old@example.test')"),
      d1.prepare(
        "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES ('sus_old', 'sel_old', 'usr_old', 'owner')",
      ),
      d1.prepare(
        "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_old', 'sel_old', 'old', 'Old')",
      ),
      d1.prepare(
        "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials, external_store_id) VALUES ('con_old', 'sel_old', 'brd_old', 'lemonsqueezy', 'live', 'sealed', '22222')",
      ),
    ]);
    const db = drizzle(d1);
    const [connection] = await db
      .select(connectionColumns)
      .from(connections)
      .where(eq(connections.id, "con_old"));
    const event = parseWebhook(webhookBody("order_created", "orders", "950", lemonOrder("950")));
    if (!connection || !event) throw new Error("fixture");
    const ctx = {
      d1,
      db,
      now: () => new Date(),
      auth: { sellerId: "sel_old", scope: "admin", apiKeyId: "background" },
    } as unknown as OpContext;
    const statements = await applyWebhook(
      ctx,
      connection,
      () => Promise.reject(new Error("no client")),
      event,
    );
    await d1.batch(statements);
    const payment = await d1
      .prepare("SELECT kind FROM payments WHERE connection_id = 'con_old'")
      .first<{ kind: string }>();
    expect(payment?.kind).toBe("new");
  });
});
