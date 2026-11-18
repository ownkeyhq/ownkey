import {
  eventIdOf,
  log,
  newId,
  parseWebhook,
  verifySignature,
  webhookSecretOf,
} from "@ownkey/core";
import { connections, providerEvents } from "@ownkey/core/db/schema";
import { and, eq, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { type AppEnv, secretsOf } from "./context";

const maxBodyBytes = 1_000_000;

function refuse(c: Context<AppEnv>, status: 400 | 401 | 404 | 413, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

export async function lemonSqueezyWebhook(c: Context<AppEnv>) {
  const connectionId = c.req.param("connection_id") ?? "";
  if (!/^con_[0-9a-z]{1,40}$/.test(connectionId)) {
    return refuse(c, 404, "not_found", "No such webhook endpoint");
  }
  if (Number(c.req.header("content-length") ?? "0") > maxBodyBytes) {
    return refuse(c, 413, "too_large", "The body is over 1 MB");
  }
  const raw = await c.req.text();
  if (raw.length > maxBodyBytes) return refuse(c, 413, "too_large", "The body is over 1 MB");
  const db = drizzle(c.env.DB);
  const [connection] = await db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.id, connectionId),
        eq(connections.provider, "lemonsqueezy"),
        ne(connections.state, "closed"),
      ),
    )
    .limit(1);
  if (!connection) return refuse(c, 404, "not_found", "No such webhook endpoint");
  const secret = await webhookSecretOf(secretsOf(c.env).credentialsKey, connection);
  if (secret === null || !(await verifySignature(secret, raw, c.req.header("x-signature") ?? ""))) {
    return refuse(c, 401, "invalid_signature", "The signature does not match");
  }
  const event = parseWebhook(raw);
  if (event === null) return refuse(c, 400, "invalid_body", "Not a Lemon Squeezy webhook body");

  const externalEventId = await eventIdOf(raw);
  const now = new Date().toISOString();
  await db
    .insert(providerEvents)
    .values({
      id: newId("evt"),
      sellerId: connection.sellerId,
      connectionId: connection.id,
      externalEventId,
      type: event.meta.event_name,
      status: "pending",
      receivedAt: now,
      body: raw,
    })
    .onConflictDoNothing();
  const [row] = await db
    .select({ id: providerEvents.id, status: providerEvents.status })
    .from(providerEvents)
    .where(
      and(
        eq(providerEvents.connectionId, connection.id),
        eq(providerEvents.externalEventId, externalEventId),
      ),
    );
  if (!row) throw new Error("provider event vanished after insert");
  if (row.status === "processed") return c.json({ received: true, duplicate: true });
  try {
    await c.env.EVENTS.send({ eventId: row.id });
  } catch (error) {
    log("error", "event enqueue failed", { eventId: row.id, error });
    return c.json({ error: { code: "unavailable", message: "Try again" } }, 500);
  }
  return c.json({ received: true });
}
