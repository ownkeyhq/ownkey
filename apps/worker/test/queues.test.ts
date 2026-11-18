import {
  applyD1Migrations,
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  reset,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";

async function deliver(queue: string, bodies: unknown[]) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body, i) => ({ id: `msg-${i}`, timestamp: new Date(), attempts: 1, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return getQueueResult(batch, ctx);
}

async function event(id: string) {
  return env.DB.prepare("SELECT status, attempts, error FROM provider_events WHERE id = ?")
    .bind(id)
    .first<{ status: string; attempts: number; error: string | null }>();
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch(
    [
      "INSERT INTO sellers (id, name) VALUES ('sel_1', 'nK')",
      "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_1', 'sel_1', 'lazy-blocks', 'Lazy Blocks')",
      "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES ('con_1', 'sel_1', 'brd_1', 'lemonsqueezy', 'live', 'x')",
      "INSERT INTO provider_events (id, seller_id, connection_id, external_event_id, type, received_at) VALUES ('evt_1', 'sel_1', 'con_1', 'e1', 'order_created', '2026-11-18T00:00:00.000Z')",
      "INSERT INTO provider_events (id, seller_id, connection_id, external_event_id, type, status, received_at) VALUES ('evt_2', 'sel_1', 'con_1', 'e2', 'order_created', 'processed', '2026-11-18T00:00:00.000Z')",
    ].map((q) => env.DB.prepare(q)),
  );
});

describe("events queue", () => {
  it("counts the attempt and retries a pending event, since no adapter applies it yet", async () => {
    const result = await deliver("ownkey-events-staging", [{ eventId: "evt_1" }]);
    expect(result.retryMessages).toEqual([{ msgId: "msg-0" }]);
    expect(await event("evt_1")).toEqual({
      status: "pending",
      attempts: 1,
      error: "no provider adapter is installed yet",
    });
  });

  it("acks a malformed message instead of retrying it", async () => {
    const result = await deliver("ownkey-events-staging", [{ nope: 1 }, "evt_1"]);
    expect(result.retryMessages).toEqual([]);
    expect(result.explicitAcks.sort()).toEqual(["msg-0", "msg-1"]);
  });
});

describe("events dead-letter queue", () => {
  it("marks a dead-lettered event failed and keeps its last error", async () => {
    await deliver("ownkey-events-staging", [{ eventId: "evt_1" }]);
    const result = await deliver("ownkey-events-dlq-staging", [{ eventId: "evt_1" }]);
    expect(result.explicitAcks).toEqual(["msg-0"]);
    expect(await event("evt_1")).toMatchObject({
      status: "failed",
      error: "no provider adapter is installed yet",
    });
  });

  it("never marks a processed event failed", async () => {
    await deliver("ownkey-events-dlq-staging", [{ eventId: "evt_2" }]);
    expect(await event("evt_2")).toMatchObject({ status: "processed", error: null });
  });
});

it("refuses a batch from a queue it does not consume", async () => {
  await expect(deliver("ownkey-events-production", [{ eventId: "evt_1" }])).rejects.toThrow(
    "no consumer for queue ownkey-events-production",
  );
});
