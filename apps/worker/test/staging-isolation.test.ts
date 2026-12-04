import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import worker from "../src/index";
import { origin } from "./helpers";
import { order, seedWorld, sign, webhookBody, webhookSecret } from "./lemonsqueezy";
import { fakeProviders, seedPolarWorld } from "./polar";

function staging() {
  const { EMAIL: _mailer, ...bindings } = env;
  return { ...bindings, PROVIDER_CONNECTION_MODE: "sandbox" };
}

async function post(connection: string, raw: string, bindings: Parameters<typeof worker.fetch>[1]) {
  const response = await worker.fetch(
    new Request(`${origin}/webhooks/lemonsqueezy/${connection}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-signature": await sign(webhookSecret, raw),
      },
      body: raw,
    }),
    bindings,
    createExecutionContext(),
  );
  return response.status;
}

async function consume(queue: string, body: unknown) {
  const batch = createMessageBatch(queue, [
    { id: "synthetic-message", timestamp: new Date(), attempts: 1, body },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(batch, staging(), ctx);
  return getQueueResult(batch, ctx);
}

it("refuses a signed live webhook and leaves an old pending live event unapplied", async () => {
  const { connection, seller } = await seedWorld();
  const body = webhookBody("order_created", "orders", "100", order("100"));
  const events = () =>
    env.DB.prepare("SELECT id, status FROM provider_events WHERE connection_id = ?")
      .bind(connection)
      .all();

  expect(await post(connection, body, staging())).toBe(404);
  expect((await events()).results).toEqual([]);
  expect(await post(connection, body, { ...env, PROVIDER_CONNECTION_MODE: "all" })).toBe(200);
  const event = (await events()).results[0];
  expect(event?.status).toBe("pending");
  const sandbox = await seedPolarWorld();
  const failedEvent = "evt_stagingfixture";
  await env.DB.prepare(
    `INSERT INTO provider_events
      (id, seller_id, connection_id, external_event_id, type, status, received_at, error)
      VALUES (?, ?, ?, 'fixture', 'order.paid', 'pending', CURRENT_TIMESTAMP, 'synthetic failure')`,
  )
    .bind(failedEvent, sandbox.seller.sellerId, sandbox.connection)
    .run();
  const replay = await worker.fetch(
    new Request(`${origin}/v1/provider-events/${event?.id}/replay`, {
      method: "POST",
      headers: { authorization: `Bearer ${seller.admin}` },
    }),
    staging(),
    createExecutionContext(),
  );
  expect(replay.status).toBe(409);
  expect((await consume("ownkey-events-staging", { eventId: event?.id })).retryMessages).toEqual(
    [],
  );
  expect((await consume("ownkey-events-dlq-staging", { eventId: event?.id })).explicitAcks).toEqual(
    ["synthetic-message"],
  );
  expect((await events()).results).toEqual([event]);
  await consume("ownkey-events-dlq-staging", { eventId: failedEvent });
  expect(
    await env.DB.prepare("SELECT status, error FROM provider_events WHERE id = ?")
      .bind(failedEvent)
      .first(),
  ).toEqual({ status: "failed", error: "synthetic failure" });
  expect(
    await env.DB.prepare("SELECT count(*) AS total FROM payments WHERE seller_id = ?")
      .bind(seller.sellerId)
      .first("total"),
  ).toBe(0);
});

it("creates sandbox checkouts and refuses live checkout creation in staging", async () => {
  const { connection, plan, seller } = await seedPolarWorld();
  fakeProviders();
  const checkout = () =>
    worker.fetch(
      new Request(`${origin}/v1/plans/${plan.id}/checkouts`, {
        method: "POST",
        headers: { authorization: `Bearer ${seller.admin}` },
      }),
      staging(),
      createExecutionContext(),
    );
  try {
    expect((await checkout()).status).toBe(200);
    await env.DB.prepare("UPDATE connections SET mode = 'live' WHERE id = ?")
      .bind(connection)
      .run();
    expect((await checkout()).status).toBe(409);
    expect(
      await env.DB.prepare("SELECT count(*) AS total FROM checkouts WHERE connection_id = ?")
        .bind(connection)
        .first("total"),
    ).toBe(1);
  } finally {
    vi.restoreAllMocks();
  }
});

it("applies a signed sandbox webhook to staging", async () => {
  const { connection } = await seedWorld();
  await env.DB.prepare("UPDATE connections SET mode = 'sandbox' WHERE id = ?")
    .bind(connection)
    .run();
  const body = JSON.parse(
    webhookBody("order_created", "orders", "100", { ...order("100"), test_mode: true }),
  );
  body.meta.test_mode = true;
  expect(await post(connection, JSON.stringify(body), staging())).toBe(200);
  const event = await env.DB.prepare("SELECT id FROM provider_events WHERE connection_id = ?")
    .bind(connection)
    .first<{ id: string }>();
  expect(event).toBeTruthy();
  expect((await consume("ownkey-events-staging", { eventId: event?.id })).retryMessages).toEqual(
    [],
  );
  expect(
    await env.DB.prepare("SELECT status FROM provider_events WHERE id = ?")
      .bind(event?.id)
      .first("status"),
  ).toBe("processed");
  expect(
    await env.DB.prepare("SELECT amount FROM payments WHERE connection_id = ?")
      .bind(connection)
      .first("amount"),
  ).toBe(4900);
});

it("refuses to scan receipts from a live connection in staging", async () => {
  const { connection, seller } = await seedWorld();
  const response = await worker.fetch(
    new Request(`${origin}/v1/connections/${connection}/lemon-receipts/scan`, {
      method: "POST",
      headers: { authorization: `Bearer ${seller.admin}`, "content-type": "application/json" },
      body: JSON.stringify({ include_sources: true }),
    }),
    staging(),
    createExecutionContext(),
  );
  expect(response.status).toBe(404);
});
