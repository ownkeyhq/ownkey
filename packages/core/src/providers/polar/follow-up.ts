import { and, eq, inArray, ne, sql } from "drizzle-orm";
import {
  type ConnectionRow,
  connectionColumns,
  connections,
  licenses,
  payments,
  subscriptions,
} from "../../db/schema";
import { enqueueEmails, queuedEmailsOfLicense } from "../../emails/service";
import { log } from "../../log";
import { lemonSqueezyFor, polarFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { cancelAtPeriodEnd, setNextCharge } from "./adapter";
import { type OrderFollowUp, subscriptionRecords } from "./events";

const sameMomentMs = 60 * 1000;

export async function afterPolarOrder(
  ctx: OpContext,
  connection: ConnectionRow,
  followUp: OrderFollowUp,
): Promise<void> {
  const [row] = await ctx.db
    .select({ licenseId: licenses.id, paidUntil: licenses.paidUntil })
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

  let keep: string | null = null;
  if (followUp.subscriptionId !== null) {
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
    if (sub && sub.status !== "ended") {
      keep = sub.id;
      const due = row.paidUntil;
      if (
        sub.status === "active" &&
        !sub.cancelAtPeriodEnd &&
        due !== null &&
        Date.parse(due) - now.getTime() > sameMomentMs &&
        (sub.currentPeriodEnd === null ||
          Math.abs(Date.parse(sub.currentPeriodEnd) - Date.parse(due)) > sameMomentMs)
      ) {
        const polar = await polarFor(ctx, connection);
        const moved = await setNextCharge(polar, followUp.subscriptionId, due);
        await ctx.d1.batch(
          subscriptionRecords(
            {
              d1: ctx.d1,
              sellerId: connection.sellerId,
              connectionId: connection.id,
              now: now.toISOString(),
            },
            moved,
            sql`(SELECT id FROM licenses WHERE id = ${row.licenseId})`,
          ),
        );
        log("info", "moved the next charge to paid_until", {
          connectionId: connection.id,
          subscriptionId: followUp.subscriptionId,
          paidUntil: due,
        });
      }
    }
  }

  if (keep !== null && !(await replacedLater(ctx, row.licenseId, keep))) {
    await cancelOtherSubscriptions(ctx, row.licenseId, keep);
  }
  await enqueueEmails(ctx, await queuedEmailsOfLicense(ctx, row.licenseId));
}

// The provider's payment times decide which subscription replaced which, whatever order their
// webhooks arrived in: a subscription whose first payment is later replaced this one.
async function replacedLater(ctx: OpContext, licenseId: string, subscriptionId: string) {
  const row = await ctx.d1
    .prepare(
      `WITH starts AS (
         SELECT p.connection_id, p.external_subscription_id AS sub, min(p.paid_at) AS first_paid
         FROM payments p
         WHERE p.license_id = ? AND p.external_subscription_id IS NOT NULL AND p.kind IN ('new', 'renewal')
         GROUP BY p.connection_id, p.external_subscription_id)
       SELECT 1 AS later FROM starts other JOIN subscriptions mine ON mine.id = ?
       JOIN starts me ON me.connection_id = mine.connection_id AND me.sub = mine.external_subscription_id
       WHERE NOT (other.connection_id = me.connection_id AND other.sub = me.sub)
         AND other.first_paid > me.first_paid
       LIMIT 1`,
    )
    .bind(licenseId, subscriptionId)
    .first<{ later: number }>();
  return row !== null;
}

export async function cancelOtherSubscriptions(
  ctx: OpContext,
  licenseId: string,
  keep: string,
): Promise<void> {
  const others = await ctx.db
    .select({ sub: subscriptions, connection: connectionColumns })
    .from(subscriptions)
    .innerJoin(connections, eq(connections.id, subscriptions.connectionId))
    .where(
      and(
        eq(subscriptions.licenseId, licenseId),
        ne(subscriptions.id, keep),
        inArray(subscriptions.status, ["active", "past_due"]),
        eq(subscriptions.cancelAtPeriodEnd, false),
      ),
    );
  for (const { sub, connection } of others) {
    if (connection.state === "closed") continue;
    if (connection.provider === "polar") {
      await cancelAtPeriodEnd(await polarFor(ctx, connection), sub.externalSubscriptionId);
    } else if (connection.provider === "lemonsqueezy") {
      await (await lemonSqueezyFor(ctx, connection)).cancelSubscription(sub.externalSubscriptionId);
    } else {
      continue;
    }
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
