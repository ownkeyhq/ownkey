import {
  log,
  newId,
  type ProviderAdapter,
  statement,
  trialEventLimit,
  trialEventRefusal,
  webhookSecretOf,
} from "@ownkey/core";
import {
  type ConnectionRow,
  connectionColumns,
  connections,
  providerEvents,
} from "@ownkey/core/db/schema";
import { captureException } from "@sentry/cloudflare";
import { and, eq, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { type AppEnv, sandboxProvidersOnly, secretsOf } from "./context";

const maxBodyBytes = 1_000_000;

function refuse(
  c: Context<AppEnv>,
  status: 400 | 401 | 404 | 413 | 429,
  code: string,
  message: string,
) {
  // The longest wait Polar accepts. It holds the connection's other events until then.
  if (status === 429) c.header("Retry-After", "600");
  return c.json({ error: { code, message } }, status);
}

async function recordEvent(
  c: Context<AppEnv>,
  connection: ConnectionRow,
  externalEventId: string,
  type: string,
  raw: string,
) {
  const db = drizzle(c.env.DB);
  const now = new Date();
  const event = {
    id: newId("evt"),
    sellerId: connection.sellerId,
    connectionId: connection.id,
    externalEventId,
    type,
    receivedAt: now.toISOString(),
    body: raw,
  };
  const limit = await trialEventLimit(c.env.DB, connection.sellerId, raw, now);
  if (limit === null) {
    await db.insert(providerEvents).values(event).onConflictDoNothing();
  } else {
    await c.env.DB.batch([
      statement(
        c.env.DB,
        sql`INSERT INTO provider_events
          (id, seller_id, connection_id, external_event_id, type, received_at, body)
        SELECT ${event.id}, ${event.sellerId}, ${event.connectionId}, ${externalEventId}, ${type},
          ${event.receivedAt}, ${raw}
        WHERE ${limit.fits} ON CONFLICT DO NOTHING`,
      ),
      limit.take(sql`EXISTS (SELECT 1 FROM provider_events WHERE id = ${event.id})`),
    ]);
  }
  const [row] = await db
    .select({ id: providerEvents.id, status: providerEvents.status })
    .from(providerEvents)
    .where(
      and(
        eq(providerEvents.connectionId, connection.id),
        eq(providerEvents.externalEventId, externalEventId),
      ),
    );
  if (!row && limit !== null) {
    return refuse(c, trialEventRefusal.status, trialEventRefusal.code, trialEventRefusal.message);
  }
  if (!row) throw new Error("provider event vanished after insert");
  if (row.status === "processed") return c.json({ received: true, duplicate: true });
  try {
    await c.env.EVENTS.send({ eventId: row.id });
  } catch (error) {
    captureException(error, {
      tags: { handler: "webhook", operation: "webhook", stage: "enqueue" },
    });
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
        sandboxProvidersOnly(c.env) ? eq(connections.mode, "sandbox") : undefined,
      ),
    )
    .limit(1);
  return connection ?? null;
}

export function providerWebhook(
  provider: string,
  webhook: NonNullable<ProviderAdapter["webhook"]>,
) {
  return async (c: Context<AppEnv>) => {
    const connection = await readConnection(c, provider);
    if (connection === null) return refuse(c, 404, "not_found", "No such webhook endpoint");
    if (webhook.mediaType) {
      const media = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (media !== webhook.mediaType.type) {
        return refuse(c, 400, "invalid_body", webhook.mediaType.refusal);
      }
    }
    if (Number(c.req.header("content-length") ?? "0") > maxBodyBytes) {
      return refuse(c, 413, "too_large", "The body is over 1 MB");
    }
    const bytes = await c.req.arrayBuffer();
    if (bytes.byteLength > maxBodyBytes) {
      return refuse(c, 413, "too_large", "The body is over 1 MB");
    }
    const outcome = await webhook.accept({
      raw: new TextDecoder().decode(bytes),
      header: (name) => c.req.header(name),
      secret: await webhookSecretOf(secretsOf(c.env).credentialsKey, connection),
      connection,
      d1: c.env.DB,
      now: new Date(),
    });
    if (outcome.kind === "refuse") {
      return refuse(c, outcome.status, outcome.code, outcome.message);
    }
    if (outcome.kind === "acknowledge") return c.json({ ok: true });
    return recordEvent(c, connection, outcome.eventId, outcome.type, outcome.body);
  };
}
