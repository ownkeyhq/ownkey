import {
  authenticatePaddleClassic,
  eventIdOf,
  isUnrelatedPaddleClassicAlert,
  log,
  newId,
  parsePaddleClassicAlert,
  parsePolarWebhook,
  parseWebhook,
  savePaddleClassicOneOffReceipt,
  verifySignature,
  verifyStandardWebhook,
  webhookSecretOf,
} from "@ownkey/core";
import {
  type ConnectionRow,
  connectionColumns,
  connections,
  providerEvents,
} from "@ownkey/core/db/schema";
import { and, eq, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { type AppEnv, secretsOf } from "./context";

const maxBodyBytes = 1_000_000;
const lemonSqueezyAccountLinks = new Set([
  "update_payment_method",
  "customer_portal",
  "update_customer_portal",
  "customer_portal_update_subscription",
]);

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
    .select(connectionColumns)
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

  const body = JSON.stringify(event, (key, value) =>
    lemonSqueezyAccountLinks.has(key) ? undefined : value,
  );
  return recordEvent(c, connection, await eventIdOf(raw), event.meta.event_name, body);
}

async function recordEvent(
  c: Context<AppEnv>,
  connection: ConnectionRow,
  externalEventId: string,
  type: string,
  raw: string,
) {
  const db = drizzle(c.env.DB);
  const now = new Date().toISOString();
  await db
    .insert(providerEvents)
    .values({
      id: newId("evt"),
      sellerId: connection.sellerId,
      connectionId: connection.id,
      externalEventId,
      type,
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

async function readConnection(c: Context<AppEnv>, provider: string) {
  const connectionId = c.req.param("connection_id") ?? "";
  if (!/^con_[0-9a-z]{1,40}$/.test(connectionId)) return null;
  const [connection] = await drizzle(c.env.DB)
    .select(connectionColumns)
    .from(connections)
    .where(
      and(
        eq(connections.id, connectionId),
        eq(connections.provider, provider),
        ne(connections.state, "closed"),
      ),
    )
    .limit(1);
  return connection ?? null;
}

async function readBody(c: Context<AppEnv>): Promise<string | null> {
  if (Number(c.req.header("content-length") ?? "0") > maxBodyBytes) return null;
  const raw = await c.req.text();
  return raw.length > maxBodyBytes ? null : raw;
}

export async function polarWebhook(c: Context<AppEnv>) {
  const connection = await readConnection(c, "polar");
  if (connection === null) return refuse(c, 404, "not_found", "No such webhook endpoint");
  const raw = await readBody(c);
  if (raw === null) return refuse(c, 413, "too_large", "The body is over 1 MB");
  const secret = await webhookSecretOf(secretsOf(c.env).credentialsKey, connection);
  const headers = {
    id: c.req.header("webhook-id") ?? "",
    timestamp: c.req.header("webhook-timestamp") ?? "",
    signature: c.req.header("webhook-signature") ?? "",
  };
  if (secret === null || !(await verifyStandardWebhook(secret, headers, raw, new Date()))) {
    return refuse(c, 401, "invalid_signature", "The signature does not match");
  }
  const event = parsePolarWebhook(raw);
  if (event === null) return refuse(c, 400, "invalid_body", "Not a Polar webhook body");
  return recordEvent(c, connection, headers.id, event.type, raw);
}

export async function paddleClassicWebhook(c: Context<AppEnv>) {
  const connection = await readConnection(c, "paddle_classic");
  if (!connection) return refuse(c, 404, "not_found", "No such webhook endpoint");
  const media = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (media !== "application/x-www-form-urlencoded") {
    return refuse(c, 400, "invalid_body", "Expected a Paddle Classic form body");
  }
  if (Number(c.req.header("content-length") ?? "0") > maxBodyBytes) {
    return refuse(c, 413, "too_large", "The body is over 1 MB");
  }
  const bytes = await c.req.arrayBuffer();
  if (bytes.byteLength > maxBodyBytes) return refuse(c, 413, "too_large", "The body is over 1 MB");
  const raw = new TextDecoder().decode(bytes);
  const key = await webhookSecretOf(secretsOf(c.env).credentialsKey, connection);
  const fields = key === null ? null : await authenticatePaddleClassic(raw, key);
  if (!fields) return refuse(c, 401, "invalid_signature", "The signature does not match");
  const event = parsePaddleClassicAlert(fields);
  if (!event) {
    if (isUnrelatedPaddleClassicAlert(fields)) {
      await savePaddleClassicOneOffReceipt(c.env.DB, connection, fields);
      return c.json({ ok: true });
    }
    return refuse(c, 400, "invalid_body", "Invalid Paddle Classic alert");
  }
  return recordEvent(c, connection, event.alert_id, event.alert_name, JSON.stringify(event));
}
