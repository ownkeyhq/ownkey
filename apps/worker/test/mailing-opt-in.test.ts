import { env } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { api, createFixtureConnection, type Json, seedSeller } from "./helpers";
import {
  consumeEvents,
  deliverPolar,
  event,
  licenseOfOrder,
  order,
  type PolarWorld,
  polarSecret,
  polarToken,
  seedPolarWorld,
  subscription,
} from "./polar";

const poiseKey = "poise_fixture_purchase_key_0123456789";
const optIn = { api_key: poiseKey, field: "product-news", notice_version: "checkout-v1" };

let world: PolarWorld;
let connection: string;
let product: string;
let answer: () => Promise<Response>;
let seq = 0;
const requests: { url: string; authorization: string | null; body: string }[] = [];
const queued: string[] = [];

function configure(target: string, input: Json = optIn, key = world.seller.admin) {
  return api(key, "PUT", `/v1/connections/${target}/mailing-opt-in`, input);
}

beforeAll(async () => {
  world = await seedPolarWorld();
  const live = await createFixtureConnection(world.seller.admin, {
    brand: world.brand.id,
    provider: "polar",
    mode: "live",
    api_key: polarToken,
    store_id: "00000000-0000-4000-9000-000000000001",
    webhook_secret: polarSecret,
  });
  connection = live.body.id;
  product = "prod-live";
  await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/provider-prices`, {
    connection_id: connection,
    kind: "new",
    amount: 4900,
    currency: "USD",
    interval: "year",
    interval_count: 1,
    external_product_id: product,
    external_price_id: "price-live",
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://app.poise.so/")) throw new Error(`unexpected fetch ${url}`);
    requests.push({
      url,
      authorization: new Headers(init?.headers).get("authorization"),
      body: String(init?.body),
    });
    return answer();
  });
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "sendBatch").mockImplementation((async (
    messages: Iterable<MessageSendRequest>,
  ) => {
    for (const m of messages) queued.push((m.body as { eventId: string }).eventId);
  }) as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
});
afterAll(() => vi.restoreAllMocks());
beforeEach(async () => {
  requests.length = 0;
  queued.length = 0;
  answer = async () => Response.json({ outcome: "granted" });
  expect((await configure(connection)).status).toBe(200);
});

function paid(answers: unknown, extra: Json = {}) {
  seq += 1;
  return {
    ...order(`ord_opt_${seq}`, {
      email: `Opt${seq}@Example.test`,
      customerId: `pcus_opt_${seq}`,
      product,
    }),
    custom_field_data: answers,
    ...extra,
  };
}

function stored(orderId: string) {
  return env.DB.prepare(
    "SELECT id, status, error FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
  )
    .bind(connection, `mailing-opt-in:${orderId}`)
    .first<{ id: string; status: string; error: string | null }>();
}

async function buy(answers: unknown) {
  const purchase = paid(answers);
  await deliverPolar(connection, event("order.paid", purchase));
  expect(await licenseOfOrder(world.seller.sellerId, purchase.id)).not.toBeNull();
  return purchase;
}

describe("mailing opt-in at Polar's checkout", () => {
  it("rule-18: subscribes a buyer once when the paid event arrives twice", async () => {
    const purchase = await buy({ "product-news": true, company: "Example" });
    const license = await licenseOfOrder(world.seller.sellerId, purchase.id);
    await deliverPolar(connection, event("order.paid", purchase));
    expect(queued).toHaveLength(1);
    await consumeEvents(queued);
    await consumeEvents(queued);

    expect(requests.map(({ body, ...rest }) => ({ ...rest, body: JSON.parse(body) }))).toEqual([
      {
        url: "https://app.poise.so/api/v1/mailing/subscriptions",
        authorization: `Bearer ${poiseKey}`,
        body: {
          operationId: `polar-order:${purchase.id}`,
          email: purchase.customer.email.toLowerCase(),
          externalUserId: license.customer_id,
          emailVerifiedAt: null,
          consentedAt: "2026-11-18T10:00:00.000Z",
          noticeVersion: "checkout-v1",
        },
      },
    ]);
    expect(await stored(purchase.id)).toMatchObject({ status: "processed" });
  });

  it.each([
    ["left unticked", { "product-news": false }],
    ["answered with text", { "product-news": "true" }],
    ["ticked on another field", { terms: true, "product-news": false }],
    ["missing", {}],
    ["absent", null],
    ["malformed", ["product-news"]],
  ])("sells a license and subscribes nobody when the box is %s", async (_, answers) => {
    const purchase = await buy(answers);
    expect(await stored(purchase.id)).toBeNull();
    expect(queued).toEqual([]);
  });

  it("does not take the answer Polar copies onto a renewal as new consent", async () => {
    const first = paid({ "product-news": true });
    const sub = subscription(`sub_${first.id}`, { product });
    await deliverPolar(
      connection,
      event("order.paid", {
        ...first,
        billing_reason: "subscription_create",
        subscription_id: sub.id,
        subscription: sub,
      }),
    );
    expect(await stored(first.id)).toMatchObject({ status: "pending" });
    const at = "2027-11-18T10:00:00Z";
    const renewal = {
      ...first,
      id: `${first.id}_renewal`,
      created_at: at,
      billing_reason: "subscription_cycle",
      subscription_id: sub.id,
      subscription: { ...sub, modified_at: at, current_period_end: "2028-11-18T10:00:00Z" },
    };
    await deliverPolar(connection, event("order.paid", renewal));
    expect((await licenseOfOrder(world.seller.sellerId, first.id)).paid_until).toBe(
      "2028-11-18T10:00:00.000Z",
    );
    expect(await stored(renewal.id)).toBeNull();
  });

  it.each([
    ["429", async () => new Response("{}", { status: 429 })],
    ["503", async () => new Response("{}", { status: 503 })],
    ["a timeout", () => Promise.reject(new DOMException("Timed out", "TimeoutError"))],
  ])("sends the same command again after %s", async (_, failure) => {
    answer = failure as typeof answer;
    const purchase = await buy({ "product-news": true });
    const result = await consumeEvents(queued);
    expect(result.retryMessages).toHaveLength(1);
    expect(await stored(purchase.id)).toMatchObject({ status: "pending" });

    // A new label version applies to later orders only.
    await configure(connection, { ...optIn, notice_version: "checkout-v2" });
    answer = async () => Response.json({ outcome: "granted" });
    await consumeEvents(queued);
    expect(await stored(purchase.id)).toMatchObject({ status: "processed", error: null });
    expect(requests[1]?.body).toBe(requests[0]?.body);
  });

  it.each([400, 401, 409])(
    "keeps a %i refusal as a failed event that can be replayed",
    async (status) => {
      answer = async () => new Response("{}", { status });
      const purchase = await buy({ "product-news": true });
      const result = await consumeEvents(queued);
      expect(result.retryMessages).toEqual([]);
      const failed = await stored(purchase.id);
      expect(failed).toMatchObject({
        status: "failed",
        error: `Poise answered ${status} for a mailing opt-in`,
      });

      answer = async () => Response.json({ outcome: "granted" });
      const replay = `/v1/provider-events/${failed?.id}/replay`;
      expect((await api(world.seller.admin, "POST", replay)).status).toBe(200);
      await consumeEvents(queued);
      expect(await stored(purchase.id)).toMatchObject({ status: "processed" });
    },
  );

  it("sends nothing after the opt-in is removed", async () => {
    const waiting = await buy({ "product-news": true });
    const path = `/v1/connections/${connection}/mailing-opt-in`;
    expect((await api(world.seller.admin, "DELETE", path)).body).toEqual({ removed: true });
    expect((await api(world.seller.admin, "DELETE", path)).body).toEqual({ removed: false });
    await consumeEvents(queued);
    const later = await buy({ "product-news": true });
    expect(requests).toEqual([]);
    expect(await stored(waiting.id)).toMatchObject({ status: "processed" });
    expect(await stored(later.id)).toBeNull();
  });

  it("accepts only the seller's own live Polar connection and never returns the key", async () => {
    const saved = await configure(connection);
    expect(saved.body).toEqual({
      connection_id: connection,
      field: "product-news",
      notice_version: "checkout-v1",
    });
    const row = await env.DB.prepare("SELECT api_key FROM mailing_opt_ins WHERE connection_id = ?")
      .bind(connection)
      .first<{ api_key: string }>();
    expect(row?.api_key).toMatch(/^v1\./);
    expect((await configure(world.connection)).status).toBe(400);
    expect((await configure(world.lsConnection)).status).toBe(400);
    const other = await seedSeller("mailing-opt-in-other");
    expect((await configure(connection, optIn, other.admin)).status).toBe(404);
    const removal = `/v1/connections/${connection}/mailing-opt-in`;
    expect((await api(other.admin, "DELETE", removal)).status).toBe(404);
  });
});
