import { and, asc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { open, seal } from "../crypto/secretbox";
import { hasTable } from "../db/migrated";
import {
  type ConnectionRow,
  connectionColumns,
  connections,
  mailingOptIns,
  providerEvents,
} from "../db/schema";
import { newId } from "../ids";
import { type Statement, statement } from "../licenses/ledger";
import { log } from "../log";
import type { OpContext } from "../ops/context";
import { PermanentError } from "../providers/plan-changes";

export const mailingOptInEvent = "mailing.opt_in";
const mailingOptInKey = "mailing-opt-in:";

const enrollmentUrl = "https://app.poise.so/api/v1/mailing/subscriptions";
const enrollment = z.object({
  optInId: z.string(),
  operationId: z.string(),
  email: z.string(),
  externalUserId: z.string(),
  emailVerifiedAt: z.null(),
  consentedAt: z.string(),
  noticeVersion: z.string(),
});

export const hasMailingOptIns = (d1: D1Database) => hasTable(d1, "mailing_opt_ins");

const keyContext = (connection: Pick<ConnectionRow, "sellerId" | "id">) =>
  `${connection.sellerId}:${connection.id}:mailing_key`;

export function sealMailingKey(ctx: OpContext, connection: ConnectionRow, key: string) {
  return seal(ctx.secrets.credentialsKey, key, keyContext(connection));
}

async function optInOf(ctx: OpContext, connection: ConnectionRow) {
  if (!(await hasMailingOptIns(ctx.d1))) return undefined;
  const [row] = await ctx.db
    .select()
    .from(mailingOptIns)
    .where(
      and(
        eq(mailingOptIns.connectionId, connection.id),
        eq(mailingOptIns.sellerId, connection.sellerId),
      ),
    )
    .limit(1);
  return row;
}

// The request is stored whole with the payment, so every retry sends the same command.
export async function recordMailingOptIn(
  ctx: OpContext,
  connection: ConnectionRow,
  order: {
    id: string;
    paidAt: string;
    email: string | null;
    answers: Record<string, unknown> | null | undefined;
  },
): Promise<Statement[]> {
  const answers = order.answers ?? {};
  if (!Object.values(answers).includes(true)) return [];
  const optIn = await optInOf(ctx, connection);
  if (!optIn || !Object.hasOwn(answers, optIn.field) || answers[optIn.field] !== true) return [];
  const now = ctx.now().toISOString();
  return [
    statement(
      ctx.d1,
      sql`INSERT INTO provider_events
        (id, seller_id, connection_id, external_event_id, type, status, received_at, body, created_at, updated_at)
        SELECT ${newId("evt")}, p.seller_id, p.connection_id, ${mailingOptInKey + order.id},
          ${mailingOptInEvent}, 'pending', ${now},
          json_object('optInId', ${optIn.id}, 'operationId', ${`polar-order:${order.id}`},
            'email', coalesce(${order.email}, c.email),
            'externalUserId', c.id, 'emailVerifiedAt', NULL, 'consentedAt', ${order.paidAt},
            'noticeVersion', ${optIn.noticeVersion}),
          ${now}, ${now}
        FROM payments p JOIN customers c ON c.id = p.customer_id
        WHERE p.connection_id = ${connection.id} AND p.external_payment_id = ${order.id}
        ON CONFLICT (connection_id, external_event_id) DO NOTHING`,
    ),
  ];
}

async function applyMailingOptIn(ctx: OpContext, connection: ConnectionRow, body: string | null) {
  const stored = enrollment.safeParse(JSON.parse(body ?? "null"));
  if (!stored.success) throw new PermanentError("the mailing opt-in has no stored request");
  const { optInId, ...request } = stored.data;
  const optIn = await optInOf(ctx, connection);
  // An opt-in set after a removal can belong to another Poise project.
  if (optIn?.id !== optInId) return;
  const response = await ctx.fetch(enrollmentUrl, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: `Bearer ${await open(ctx.secrets.credentialsKey, optIn.apiKey, keyContext(connection))}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request),
  });
  await response.body?.cancel();
  if (response.ok) return;
  const message = `Poise answered ${response.status} for a mailing opt-in`;
  if (response.status === 429 || response.status >= 500) throw new Error(message);
  throw new PermanentError(message);
}

// Runs on the schedule instead of the event queue, so a slow Poise never holds up purchases.
export async function sendMailingOptIns(ctx: OpContext) {
  const waiting = await ctx.db
    .select({ id: providerEvents.id, body: providerEvents.body, connection: connectionColumns })
    .from(providerEvents)
    .innerJoin(connections, eq(connections.id, providerEvents.connectionId))
    .where(and(eq(providerEvents.status, "pending"), eq(providerEvents.type, mailingOptInEvent)))
    .orderBy(
      sql`row_number() OVER (PARTITION BY ${providerEvents.connectionId}
        ORDER BY ${providerEvents.attempts}, ${providerEvents.updatedAt})`,
      asc(providerEvents.attempts),
      asc(providerEvents.updatedAt),
    )
    .limit(100);
  const unanswered = new Set<string>();
  for (const event of waiting) {
    if (unanswered.has(event.connection.id)) continue;
    let status: "processed" | "failed" | "pending" = "processed";
    let error: string | null = null;
    try {
      await applyMailingOptIn(ctx, event.connection, event.body);
    } catch (caught) {
      status = caught instanceof PermanentError ? "failed" : "pending";
      error = (caught instanceof Error ? caught.message : String(caught)).slice(0, 500);
      log("warn", "mailing opt-in was not sent", { eventId: event.id, error: caught });
    }
    const now = ctx.now().toISOString();
    await ctx.db
      .update(providerEvents)
      .set({
        status,
        error,
        attempts: sql`${providerEvents.attempts} + 1`,
        processedAt: status === "processed" ? now : null,
        updatedAt: now,
      })
      .where(and(eq(providerEvents.id, event.id), ne(providerEvents.status, "processed")));
    // One connection waits for the next run, which starts with its events not tried yet. When
    // several get no answer, Poise is down or limiting requests.
    if (status === "pending" && unanswered.add(event.connection.id).size === 3) return;
  }
}
