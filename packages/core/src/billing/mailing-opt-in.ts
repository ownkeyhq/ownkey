import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { open, seal } from "../crypto/secretbox";
import { hasTable } from "../db/migrated";
import { type ConnectionRow, mailingOptIns } from "../db/schema";
import { newId } from "../ids";
import { type Statement, statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { PermanentError } from "../providers/plan-changes";

export const mailingOptInEvent = "mailing.opt_in";
export const mailingOptInKey = "mailing-opt-in:";

const enrollmentUrl = "https://app.poise.so/api/v1/mailing/subscriptions";
const enrollment = z.object({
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
  order: { id: string; paidAt: string; answers: Record<string, unknown> | null | undefined },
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
          json_object('operationId', ${`polar-order:${order.id}`}, 'email', c.email,
            'externalUserId', c.id, 'emailVerifiedAt', NULL, 'consentedAt', ${order.paidAt},
            'noticeVersion', ${optIn.noticeVersion}),
          ${now}, ${now}
        FROM payments p JOIN customers c ON c.id = p.customer_id
        WHERE p.connection_id = ${connection.id} AND p.external_payment_id = ${order.id}
        ON CONFLICT (connection_id, external_event_id) DO NOTHING
        RETURNING id AS queuedEventId`,
    ),
  ];
}

export async function applyMailingOptIn(
  ctx: OpContext,
  connection: ConnectionRow,
  body: string | null,
) {
  const request = enrollment.safeParse(JSON.parse(body ?? "null"));
  if (!request.success) throw new PermanentError("the mailing opt-in has no stored request");
  const optIn = await optInOf(ctx, connection);
  if (!optIn) return;
  const response = await ctx.fetch(enrollmentUrl, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: `Bearer ${await open(ctx.secrets.credentialsKey, optIn.apiKey, keyContext(connection))}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request.data),
  });
  await response.body?.cancel();
  if (response.ok) return;
  const message = `Poise answered ${response.status} for a mailing opt-in`;
  if (response.status === 429 || response.status >= 500) throw new Error(message);
  throw new PermanentError(message);
}
