import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../src/index";
import { origin } from "./helpers";
import { order, seedWorld, sign, webhookBody, webhookSecret } from "./lemonsqueezy";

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
  expect((await consume("ownkey-events-staging", { eventId: event?.id })).retryMessages).toEqual(
    [],
  );
  expect((await consume("ownkey-events-dlq-staging", { eventId: event?.id })).explicitAcks).toEqual(
    ["synthetic-message"],
  );
  expect((await events()).results).toEqual([event]);
  expect(
    await env.DB.prepare("SELECT count(*) AS total FROM payments WHERE seller_id = ?")
      .bind(seller.sellerId)
      .first("total"),
  ).toBe(0);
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
