import { log } from "@ownkey/core";
import { providerEvents } from "@ownkey/core/db/schema";
import { and, eq, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

type EventMessage = { eventId: string };

function isEventMessage(body: unknown): body is EventMessage {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { eventId?: unknown }).eventId === "string"
  );
}

async function consumeEvents(batch: MessageBatch, env: Env): Promise<void> {
  const db = drizzle(env.DB);
  for (const message of batch.messages) {
    if (!isEventMessage(message.body)) {
      log("error", "malformed event message", { queue: batch.queue, messageId: message.id });
      message.ack();
      continue;
    }
    await db
      .update(providerEvents)
      .set({
        attempts: sql`${providerEvents.attempts} + 1`,
        error: "no provider adapter is installed yet",
      })
      .where(
        and(eq(providerEvents.id, message.body.eventId), eq(providerEvents.status, "pending")),
      );
    message.retry();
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
      })
      .where(
        and(eq(providerEvents.id, message.body.eventId), ne(providerEvents.status, "processed")),
      );
    message.ack();
  }
}

export async function queue(batch: MessageBatch, env: Env): Promise<void> {
  const consumers: Record<string, (batch: MessageBatch, env: Env) => Promise<void>> = {
    [`ownkey-events-${env.ENVIRONMENT}`]: consumeEvents,
    [`ownkey-events-dlq-${env.ENVIRONMENT}`]: consumeDeadEvents,
  };
  const consume = consumers[batch.queue];
  if (consume === undefined) throw new Error(`no consumer for queue ${batch.queue}`);
  await consume(batch, env);
}
