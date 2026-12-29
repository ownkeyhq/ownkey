import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { ConnectionRow } from "../../db/schema";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import {
  type GraceSnapshotColumns,
  graceSnapshotColumns,
  graceSnapshotWrite,
} from "../../licenses/subscription-grace";
import { noticesReady, subscriptionNotices } from "../../notifications/notices";
import { stripeFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { PermanentError } from "../plan-changes";
import {
  currencyFactor,
  type Stripe,
  StripeError,
  stripeAmount,
  stripeCurrency,
  stripeDate,
  stripeId,
  stripeReference,
} from "./client";

const item = z.object({
  current_period_end: stripeDate,
  price: z.object({
    unit_amount: stripeAmount.nullable(),
    currency: stripeCurrency,
    recurring: z.object({ interval: z.string(), interval_count: z.int().positive() }).nullish(),
  }),
  quantity: z.int().positive().optional(),
});
const snapshot = z.object({
  id: stripeId,
  customer: stripeReference,
  status: z.enum([
    "active",
    "canceled",
    "incomplete",
    "incomplete_expired",
    "past_due",
    "paused",
    "trialing",
    "unpaid",
  ]),
  billing_mode: z.object({ type: z.string() }).optional(),
  cancel_at_period_end: z.boolean(),
  cancel_at: stripeDate.nullish(),
  pause_collection: z.object({}).nullish(),
  latest_invoice: stripeReference.nullish(),
  items: z.object({ data: z.array(item), has_more: z.boolean() }),
});

type Subscription = z.output<typeof snapshot>;

function cancelsBeforeNextCharge(sub: Subscription) {
  const end = sub.items.data[0]?.current_period_end;
  return (
    sub.cancel_at_period_end || (sub.cancel_at != null && end !== undefined && sub.cancel_at <= end)
  );
}

export interface StripeScope {
  d1: D1Database;
  sellerId: string;
  connectionId: string;
  now: string;
  graceColumns: GraceSnapshotColumns;
  notices: boolean;
}

export async function stripeScope(ctx: OpContext, connection: ConnectionRow): Promise<StripeScope> {
  return {
    d1: ctx.d1,
    sellerId: connection.sellerId,
    connectionId: connection.id,
    now: ctx.now().toISOString(),
    graceColumns: await graceSnapshotColumns(ctx.d1),
    notices: await noticesReady(ctx.d1),
  };
}

function subscriptionPath(id: string) {
  if (!/^sub_[A-Za-z0-9]+$/.test(id)) throw new PermanentError("Invalid Stripe subscription ID");
  return `subscriptions/${id}`;
}

export function retrieveSubscription(stripe: Stripe, id: string) {
  return stripe.request("GET", subscriptionPath(id), snapshot);
}

const migrationSnapshot = snapshot.extend({
  livemode: z.boolean(),
  metadata: z.object({ ownkey_checkout_id: z.string().optional() }).optional(),
  items: z.object({
    has_more: z.boolean(),
    data: z.array(
      item.extend({
        price: item.shape.price.extend({
          id: stripeId,
          product: stripeReference,
          recurring: z
            .object({ interval: z.string(), interval_count: z.int().positive() })
            .nullable(),
        }),
      }),
    ),
  }),
});

export function retrieveMigrationSubscription(stripe: Stripe, id: string) {
  return stripe.request("GET", subscriptionPath(id), migrationSnapshot);
}

function stripeStatus(sub: Subscription) {
  if (sub.status === "canceled" || sub.status === "incomplete_expired") return "ended";
  if (sub.status === "incomplete" || sub.status === "past_due") {
    return sub.pause_collection ? "paused" : "past_due";
  }
  if (cancelsBeforeNextCharge(sub)) return "canceled";
  // Stripe can resume an unpaid subscription when the buyer pays its outstanding invoice.
  if (sub.status === "unpaid" || sub.status === "paused" || sub.pause_collection) return "paused";
  return "active";
}

export function subscriptionWrites(
  s: StripeScope,
  sub: Subscription,
  at: string,
  license: SQL,
  onlyIf = sql`1`,
) {
  const status = stripeStatus(sub);
  const cancel = cancelsBeforeNextCharge(sub);
  const [line] = sub.items.data;
  const single = sub.items.data.length === 1 && !sub.items.has_more ? line : undefined;
  const end = single?.current_period_end ?? null;
  const currency = single?.price.currency ?? null;
  const amount =
    single?.price.unit_amount != null && currency
      ? (single.price.unit_amount * (single.quantity ?? 1)) / currencyFactor(currency)
      : null;
  // Stripe's event timestamps only have second precision. The data came from a fresh API read.
  const refreshSameTime = sql`updated_at <= ${s.now} AND (status <> 'ended' OR ${status} = 'ended')`;
  const grace = graceSnapshotWrite(
    { ...s, refreshSameTime },
    sub.id,
    at,
    cancel || !["active", "past_due"].includes(status) || sub.status === "incomplete",
    onlyIf,
  );
  return [
    ...subscriptionNotices(
      s,
      sub.id,
      {
        canceled: cancel || status === "ended",
        failed: sub.status === "past_due" || sub.status === "unpaid",
      },
      at,
      onlyIf,
      sql`sub.updated_at <= ${s.now} AND sub.status <> 'ended'`,
    ),
    ...grace.before,
    statement(
      s.d1,
      sql`INSERT INTO subscriptions (id, seller_id, connection_id, external_subscription_id,
        license_id, status, cancel_at_period_end, amount, currency, current_period_end, provider_updated_at,
        created_at, updated_at ${grace.columns})
      SELECT ${newId("sub")}, ${s.sellerId}, ${s.connectionId}, ${sub.id}, ${license}, ${status},
        ${cancel ? 1 : 0}, ${Number.isSafeInteger(amount) ? amount : null}, ${currency}, ${end}, ${at},
        ${s.now}, ${s.now} ${grace.values}
      WHERE ${onlyIf}
      ON CONFLICT (connection_id, external_subscription_id) DO UPDATE SET
        license_id = coalesce(subscriptions.license_id, excluded.license_id),
        status = excluded.status, cancel_at_period_end = excluded.cancel_at_period_end,
        amount = excluded.amount, currency = excluded.currency, current_period_end = excluded.current_period_end,
        provider_updated_at = excluded.provider_updated_at, updated_at = excluded.updated_at
      WHERE subscriptions.provider_updated_at IS NULL OR subscriptions.provider_updated_at < excluded.provider_updated_at
        OR (subscriptions.provider_updated_at = excluded.provider_updated_at AND ${refreshSameTime})`,
    ),
    statement(
      s.d1,
      sql`UPDATE subscriptions SET license_id = ${license}, updated_at = ${s.now}
      WHERE connection_id = ${s.connectionId} AND external_subscription_id = ${sub.id}
        AND license_id IS NULL AND ${license} IS NOT NULL AND ${onlyIf}`,
    ),
  ];
}

export async function cancelStripeSubscription(
  ctx: OpContext,
  connection: ConnectionRow,
  id: string,
  immediately: boolean,
) {
  const stripe = await stripeFor(ctx, connection);
  try {
    const current = await retrieveSubscription(stripe, id);
    if (["canceled", "incomplete_expired"].includes(current.status)) return;
    if (immediately) {
      const ended = await stripe.request("DELETE", subscriptionPath(id), snapshot);
      await storeStripeSnapshot(ctx, connection, ended);
    } else if (!cancelsBeforeNextCharge(current)) {
      await stripe.request("POST", subscriptionPath(id), snapshot, {
        cancel_at_period_end: "true",
      });
    }
  } catch (error) {
    if (!(error instanceof StripeError) || error.providerStatus !== 404) throw error;
  }
}

async function storeStripeSnapshot(ctx: OpContext, connection: ConnectionRow, sub: Subscription) {
  const s = await stripeScope(ctx, connection);
  const at = `${s.now.slice(0, 19)}.000Z`;
  await ctx.d1.batch(subscriptionWrites(s, sub, at, sql`NULL`));
}

export async function moveStripeCharge(
  ctx: OpContext,
  connection: ConnectionRow,
  id: string,
  at: string,
) {
  const stripe = await stripeFor(ctx, connection);
  const sub = await retrieveSubscription(stripe, id);
  const [line] = sub.items.data;
  // Flexible billing preserves the anchor when a trial starts. A move must never charge now.
  if (
    sub.billing_mode?.type !== "classic" ||
    stripeStatus(sub) !== "active" ||
    sub.items.has_more ||
    sub.items.data.length !== 1 ||
    !line ||
    line.current_period_end >= at
  )
    return;
  const moved = await stripe.request(
    "POST",
    subscriptionPath(id),
    snapshot,
    {
      trial_end: String(Math.ceil(Date.parse(at) / 1000)),
      proration_behavior: "none",
    },
    `ownkey-move-${id}-${at}`,
  );
  await storeStripeSnapshot(ctx, connection, moved);
}
