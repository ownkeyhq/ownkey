import { sql } from "drizzle-orm";
import { z } from "zod";
import type { ConnectionRow } from "../db/schema";
import { newId } from "../ids";
import { fullyRefunded, type NewRefund, statement } from "../licenses/ledger";
import { log } from "../log";
import type { OpContext } from "../ops/context";
import { adapterFor } from "../providers/adapter";
import { PermanentError } from "../providers/plan-changes";

export const refundCancellationEvent = "subscription.cancel_after_refund";

const cancellationTarget = z.union([
  z.object({ subscriptionId: z.string().min(1) }),
  z.object({ orderId: z.string().min(1) }),
]);
export const refundCancellationKey = "refund-cancel:";
export const paymentCancellationKey = `${refundCancellationKey}payment:`;
export type RefundCancellationTarget = z.infer<typeof cancellationTarget>;
export type QueuedEventRow = { queuedEventId?: string };

// Commit the job with the refund. The pending-event sweep recovers it if the queue send fails.
export function recordRefundCancellation(
  d1: D1Database,
  refund: NewRefund,
  now: string,
  orderId?: string,
) {
  if (refund.kind === "refund" && !refund.evidence && refund.refunded < refund.providerTotal)
    return [];
  const key = refund.evidence
    ? paymentCancellationKey + refund.externalPaymentId
    : refundCancellationKey + refund.externalRefundId;
  const body = sql`CASE WHEN p.external_subscription_id IS NOT NULL
    THEN json_object('subscriptionId', p.external_subscription_id)
    ELSE json_object('orderId', ${orderId ?? null}) END`;
  return [
    statement(
      d1,
      sql`INSERT INTO provider_events
      (id, seller_id, connection_id, external_event_id, type, status, received_at, body, created_at, updated_at)
      SELECT ${newId("evt")}, r.seller_id, r.connection_id, ${key},
        ${refundCancellationEvent}, 'pending', ${now}, ${body}, ${now}, ${now}
      FROM refunds r JOIN payments p ON p.id = r.payment_id
      WHERE r.connection_id = ${refund.connectionId} AND r.external_refund_id = ${refund.externalRefundId}
        AND (p.external_subscription_id IS NOT NULL OR ${orderId ?? null} IS NOT NULL)
        AND (r.kind = 'chargeback' OR (p.kind IN ('new', 'renewal') AND ${fullyRefunded(sql`p.id`)}))
      ON CONFLICT (connection_id, external_event_id) DO NOTHING
      RETURNING id AS queuedEventId`,
    ),
  ];
}

export function enqueueRefundCancellations(ctx: OpContext, results: D1Result<QueuedEventRow>[]) {
  return enqueueRecordedEvents(
    ctx,
    results.flatMap(({ results }) => results.flatMap((row) => row.queuedEventId ?? [])),
  );
}

export async function enqueueRecordedEvents(ctx: OpContext, eventIds: string[]) {
  if (!ctx.events || eventIds.length === 0) return;
  try {
    await ctx.events.sendBatch(eventIds.map((eventId) => ({ body: { eventId } })));
  } catch {
    log("warn", "queueing recorded provider events failed");
  }
}

export async function applyRefundCancellation(
  ctx: OpContext,
  connection: ConnectionRow,
  body: string | null,
) {
  const cancel = adapterFor(connection).cancelAfterRefund;
  if (!cancel) throw new PermanentError("the connection does not support refund cancellation");
  const target = cancellationTarget.safeParse(JSON.parse(body ?? "null"));
  if (!target.success)
    throw new PermanentError("the refund cancellation has no subscription or order");
  await cancel(ctx, connection, target.data);
}
