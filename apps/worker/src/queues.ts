import { applyWebhook, lemonSqueezyFor, log, PermanentError, parseWebhook } from "@ownkey/core";
import { connections, providerEvents } from "@ownkey/core/db/schema";
import { and, eq, lt, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { backgroundContext } from "./background";

type EventMessage = { eventId: string };

const pendingAfterMs = 10 * 60 * 1000;
const bodyKeptMs = 90 * 24 * 60 * 60 * 1000;

function isEventMessage(body: unknown): body is EventMessage {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { eventId?: unknown }).eventId === "string"
  );
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

async function markFailed(env: Env, eventId: string, error: string, now: string) {
  await drizzle(env.DB)
    .update(providerEvents)
    .set({ status: "failed", error, attempts: sql`${providerEvents.attempts} + 1`, updatedAt: now })
    .where(and(eq(providerEvents.id, eventId), ne(providerEvents.status, "processed")));
}

async function applyEvent(env: Env, eventId: string, waitUntil: (p: Promise<unknown>) => void) {
  const db = drizzle(env.DB);
  const [row] = await db
    .select({ event: providerEvents, connection: connections })
    .from(providerEvents)
    .innerJoin(connections, eq(connections.id, providerEvents.connectionId))
    .where(eq(providerEvents.id, eventId))
    .limit(1);
  if (!row || row.event.status === "processed") return;
  const now = new Date().toISOString();
  const event = parseWebhook(row.event.body ?? "");
  if (event === null) throw new PermanentError("the stored body is not a Lemon Squeezy webhook");
  const ctx = backgroundContext(env, row.connection.sellerId, waitUntil);
  const statements = await applyWebhook(
    ctx,
    row.connection,
    () => lemonSqueezyFor(ctx, row.connection),
    event,
  );
  await env.DB.batch([
    ...statements,
    env.DB.prepare(
      "UPDATE provider_events SET status = 'processed', processed_at = ?, attempts = attempts + 1, error = NULL, updated_at = ? WHERE id = ? AND status <> 'processed'",
    ).bind(now, now, eventId),
  ]);
}

async function consumeEvents(batch: MessageBatch, env: Env, ctx: ExecutionContext): Promise<void> {
  const db = drizzle(env.DB);
  for (const message of batch.messages) {
    if (!isEventMessage(message.body)) {
      log("error", "malformed event message", { queue: batch.queue, messageId: message.id });
      message.ack();
      continue;
    }
    const { eventId } = message.body;
    try {
      await applyEvent(env, eventId, (p) => ctx.waitUntil(p));
      message.ack();
    } catch (error) {
      const now = new Date().toISOString();
      if (error instanceof PermanentError) {
        await markFailed(env, eventId, messageOf(error), now);
        message.ack();
        continue;
      }
      log("warn", "event apply failed", { eventId, error });
      await db
        .update(providerEvents)
        .set({
          attempts: sql`${providerEvents.attempts} + 1`,
          error: messageOf(error),
          updatedAt: now,
        })
        .where(and(eq(providerEvents.id, eventId), ne(providerEvents.status, "processed")));
      message.retry({ delaySeconds: Math.min(30 * 2 ** (message.attempts - 1), 900) });
    }
  }
}

async function consumeDeadEvents(batch: MessageBatch, env: Env): Promise<void> {
  const db = drizzle(env.DB);
  for (const message of batch.messages) {
    if (!isEventMessage(message.body)) {
      log("error", "malformed dead-lettered event message", {
        queue: batch.queue,
        messageId: message.id,
      });
      message.ack();
      continue;
    }
    await db
      .update(providerEvents)
      .set({
        status: "failed",
        error: sql`coalesce(${providerEvents.error}, 'dead-lettered')`,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(eq(providerEvents.id, message.body.eventId), ne(providerEvents.status, "processed")),
      );
    message.ack();
  }
}

export async function queue(batch: MessageBatch, env: Env, ctx: ExecutionContext): Promise<void> {
  const consumers: Record<
    string,
    (batch: MessageBatch, env: Env, ctx: ExecutionContext) => Promise<void>
  > = {
    [`ownkey-events-${env.ENVIRONMENT}`]: consumeEvents,
    [`ownkey-events-dlq-${env.ENVIRONMENT}`]: consumeDeadEvents,
  };
  const consume = consumers[batch.queue];
  if (consume === undefined) throw new Error(`no consumer for queue ${batch.queue}`);
  await consume(batch, env, ctx);
}

export async function scheduled(_controller: ScheduledController, env: Env): Promise<void> {
  const db = drizzle(env.DB);
  const now = Date.now();
  const stale = await db
    .select({ id: providerEvents.id })
    .from(providerEvents)
    .where(
      and(
        eq(providerEvents.status, "pending"),
        eq(providerEvents.attempts, 0),
        lt(providerEvents.receivedAt, new Date(now - pendingAfterMs).toISOString()),
      ),
    )
    .limit(100);
  if (stale.length > 0) {
    await env.EVENTS.sendBatch(stale.map((row) => ({ body: { eventId: row.id } })));
    log("info", "re-enqueued pending events", { count: stale.length });
  }
  await db
    .update(providerEvents)
    .set({ body: null, updatedAt: new Date(now).toISOString() })
    .where(
      and(
        eq(providerEvents.status, "processed"),
        lt(providerEvents.receivedAt, new Date(now - bodyKeptMs).toISOString()),
        sql`${providerEvents.body} IS NOT NULL`,
      ),
    );
}
