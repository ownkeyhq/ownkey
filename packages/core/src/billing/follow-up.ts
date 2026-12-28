import { and, eq, inArray, ne, sql } from "drizzle-orm";
import {
  type ConnectionRow,
  connectionColumns,
  connections,
  licenses,
  payments,
  subscriptions,
} from "../db/schema";
import { enqueueEmails, queuedEmailsOfLicense } from "../emails/service";
import { livePeriods, paidUntilOf } from "../licenses/ledger";
import { log } from "../log";
import type { OpContext } from "../ops/context";
import { adapterFor } from "../providers/adapter";
import type { OrderFollowUp } from "../providers/polar/events";

const sameMomentMs = 60 * 1000;

export async function afterOrder(
  ctx: OpContext,
  connection: ConnectionRow,
  followUp: OrderFollowUp,
): Promise<void> {
  const [row] = await ctx.db
    .select({
      licenseId: licenses.id,
      // Time bought through a sandbox connection does not delay a live charge.
      paidUntil:
        connection.mode === "sandbox"
          ? licenses.paidUntil
          : sql<string | null>`${paidUntilOf(livePeriods)}`,
    })
    .from(payments)
    .innerJoin(licenses, eq(licenses.id, payments.licenseId))
    .where(
      and(
        eq(payments.connectionId, connection.id),
        eq(payments.externalPaymentId, followUp.orderId),
      ),
    )
    .limit(1);
  if (!row) return;
  const now = ctx.now();

  if (followUp.subscriptionId === null) {
    await enqueueEmails(ctx, await queuedEmailsOfLicense(ctx, row.licenseId));
    return;
  }
  const [sub] = await ctx.db
    .select()
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.connectionId, connection.id),
        eq(subscriptions.externalSubscriptionId, followUp.subscriptionId),
      ),
    )
    .limit(1);
  // A subscription that left the key for a sales-only product has billing dates of its own.
  if (sub && sub.licenseId !== null && sub.status !== "ended") {
    // In production, a sandbox payment neither replaces nor cancels a live subscription.
    const production = ctx.keyMode === "live";
    const rivals = production && connection.mode === "live" ? "live" : ctx.providerMode;
    const replaced = production && connection.mode === "sandbox" ? "sandbox" : ctx.providerMode;
    if (!(await replacedLater(ctx, row.licenseId, sub.id, rivals))) {
      await cancelOtherSubscriptions(ctx, row.licenseId, sub.id, replaced);
    }
    const due = row.paidUntil;
    const move = adapterFor(connection).moveNextCharge;
    if (
      move &&
      sub.status === "active" &&
      !sub.cancelAtPeriodEnd &&
      due !== null &&
      Date.parse(due) - now.getTime() > sameMomentMs &&
      (sub.currentPeriodEnd === null ||
        Math.abs(Date.parse(sub.currentPeriodEnd) - Date.parse(due)) > sameMomentMs)
    ) {
      await move(ctx, connection, {
        externalSubscriptionId: followUp.subscriptionId,
        at: due,
        licenseId: row.licenseId,
      });
      log("info", "moved the next charge to paid_until", {
        connectionId: connection.id,
        subscriptionId: followUp.subscriptionId,
        paidUntil: due,
      });
    }
  }
  await enqueueEmails(ctx, await queuedEmailsOfLicense(ctx, row.licenseId));
}

// The provider's payment times decide which subscription replaced which, whatever order their
// webhooks arrived in: a subscription whose first payment is later replaced this one.
async function replacedLater(
  ctx: OpContext,
  licenseId: string,
  subscriptionId: string,
  mode: ConnectionRow["mode"] | undefined,
) {
  const row = await ctx.d1
    .prepare(
      `WITH starts AS (
         SELECT p.connection_id, p.external_subscription_id AS sub, min(p.paid_at) AS first_paid
         FROM payments p
         WHERE p.license_id = ? AND p.external_subscription_id IS NOT NULL AND p.kind IN ('new', 'renewal')
           AND (? IS NULL OR EXISTS (
             SELECT 1 FROM connections c WHERE c.id = p.connection_id AND c.mode = ?
           ))
         GROUP BY p.connection_id, p.external_subscription_id)
       SELECT 1 AS later FROM starts other JOIN subscriptions mine ON mine.id = ?
       JOIN starts me ON me.connection_id = mine.connection_id AND me.sub = mine.external_subscription_id
       WHERE NOT (other.connection_id = me.connection_id AND other.sub = me.sub)
         AND other.first_paid > me.first_paid
       LIMIT 1`,
    )
    .bind(licenseId, mode ?? null, mode ?? null, subscriptionId)
    .first<{ later: number }>();
  return row !== null;
}

async function cancelOtherSubscriptions(
  ctx: OpContext,
  licenseId: string,
  keep: string,
  mode: OpContext["providerMode"],
): Promise<void> {
  const others = await ctx.db
    .select({ sub: subscriptions, connection: connectionColumns })
    .from(subscriptions)
    .innerJoin(connections, eq(connections.id, subscriptions.connectionId))
    .where(
      and(
        eq(subscriptions.licenseId, licenseId),
        ne(subscriptions.id, keep),
        inArray(subscriptions.status, ["active", "past_due", "paused"]),
        eq(subscriptions.cancelAtPeriodEnd, false),
        mode === undefined ? undefined : eq(connections.mode, mode),
      ),
    );
  for (const { sub, connection } of others) {
    const cancel = adapterFor(connection).cancelAtPeriodEnd;
    if (connection.state === "closed" || !cancel) continue;
    await cancel(ctx, connection, sub.externalSubscriptionId);
    await ctx.db
      .update(subscriptions)
      .set({ cancelAtPeriodEnd: true, status: "canceled", updatedAt: ctx.now().toISOString() })
      .where(eq(subscriptions.id, sub.id));
    log("info", "cancelled another subscription on a renewed license", {
      licenseId,
      subscriptionId: sub.id,
      provider: connection.provider,
    });
  }
}
