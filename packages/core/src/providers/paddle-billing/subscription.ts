import { type SQL, sql } from "drizzle-orm";
import type { ConnectionRow } from "../../db/schema";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import {
  type GraceSnapshotColumns,
  graceSnapshotColumns,
  graceSnapshotWrite,
} from "../../licenses/subscription-grace";
import { noticesReady, subscriptionNotices } from "../../notifications/notices";
import { paddleBillingFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { PermanentError } from "../plan-changes";
import { type PaddleBilling, PaddleBillingError, paddleSubscriptionId } from "./client";
import { type PaddleSubscription, paddleSubscription } from "./webhook";

export interface PaddleScope {
  d1: D1Database;
  sellerId: string;
  connectionId: string;
  now: string;
  graceColumns: GraceSnapshotColumns;
  notices: boolean;
}

export async function paddleScope(ctx: OpContext, connection: ConnectionRow): Promise<PaddleScope> {
  const [graceColumns, notices] = await Promise.all([
    graceSnapshotColumns(ctx.d1),
    noticesReady(ctx.d1),
  ]);
  return {
    d1: ctx.d1,
    sellerId: connection.sellerId,
    connectionId: connection.id,
    now: ctx.now().toISOString(),
    graceColumns,
    notices,
  };
}

function pathOf(id: string) {
  if (!paddleSubscriptionId.safeParse(id).success)
    throw new PermanentError("Invalid Paddle Billing subscription ID");
  return `subscriptions/${id}`;
}

export async function getPaddleSubscription(paddle: PaddleBilling, id: string) {
  const sub = await paddle.request("GET", pathOf(id), paddleSubscription);
  if (sub.id !== id) throw new PermanentError("Paddle Billing returned another subscription");
  return sub;
}

export function paddleSubscriptionWrites(
  s: PaddleScope,
  sub: PaddleSubscription,
  license: SQL,
  onlyIf = sql`1`,
) {
  const cancel = sub.scheduled_change?.action === "cancel";
  const status =
    sub.status === "canceled"
      ? "ended"
      : cancel
        ? "canceled"
        : sub.status === "trialing"
          ? "active"
          : sub.status;
  const due =
    sub.next_billed_at ?? sub.current_billing_period?.ends_at ?? sub.scheduled_change?.effective_at;
  const end = due ? new Date(due).toISOString() : null;
  const [line] = sub.items;
  const price =
    sub.items.length === 1 && line?.price.tax_mode === "external" ? line.price.unit_price : null;
  const amount = price && line ? Number(price.amount) * line.quantity : null;
  const validPrice = Number.isSafeInteger(amount);
  // Paddle timestamps can differ within one millisecond.
  const [second, fraction = ""] = sub.updated_at.slice(0, -1).split(".");
  const at = `${second}.${fraction.padEnd(9, "0")}Z`;
  const grace = graceSnapshotWrite(
    { ...s, acceptStoredTimestamp: false },
    sub.id,
    at,
    cancel || sub.status === "trialing" || !["active", "past_due"].includes(status),
    onlyIf,
  );
  return [
    ...subscriptionNotices(
      s,
      sub.id,
      { canceled: cancel || status === "ended", failed: status === "past_due" },
      at,
      onlyIf,
    ),
    ...grace.before,
    statement(
      s.d1,
      sql`
      INSERT INTO subscriptions (id, seller_id, connection_id, external_subscription_id, license_id, status,
        cancel_at_period_end, amount, currency, current_period_end, provider_updated_at, created_at, updated_at ${grace.columns})
      SELECT ${newId("sub")}, ${s.sellerId}, ${s.connectionId}, ${sub.id}, ${license}, ${status}, ${cancel ? 1 : 0},
        ${validPrice ? amount : null}, ${validPrice ? price?.currency_code : null}, ${end}, ${at}, ${s.now}, ${s.now} ${grace.values}
      WHERE ${onlyIf}
      ON CONFLICT (connection_id, external_subscription_id) DO UPDATE SET
        license_id = coalesce(subscriptions.license_id, excluded.license_id), status = excluded.status,
        cancel_at_period_end = excluded.cancel_at_period_end, amount = excluded.amount, currency = excluded.currency,
        current_period_end = coalesce(excluded.current_period_end, subscriptions.current_period_end),
        provider_updated_at = excluded.provider_updated_at, updated_at = excluded.updated_at
      WHERE subscriptions.seller_id = excluded.seller_id
        AND (subscriptions.license_id IS NULL OR excluded.license_id IS NULL OR subscriptions.license_id = excluded.license_id)
        AND (subscriptions.provider_updated_at IS NULL OR subscriptions.provider_updated_at < excluded.provider_updated_at)`,
    ),
    statement(
      s.d1,
      sql`UPDATE subscriptions SET license_id = ${license}, updated_at = ${s.now}
      WHERE seller_id = ${s.sellerId} AND connection_id = ${s.connectionId} AND external_subscription_id = ${sub.id}
        AND license_id IS NULL AND ${license} IS NOT NULL AND (${onlyIf})`,
    ),
  ];
}

export async function cancelPaddleSubscription(
  ctx: OpContext,
  connection: ConnectionRow,
  id: string,
  immediately: boolean,
) {
  const paddle = await paddleBillingFor(ctx, connection);
  try {
    const sub = await getPaddleSubscription(paddle, id);
    if (
      sub.status === "canceled" ||
      (!immediately && sub.scheduled_change?.action === "cancel" && sub.status !== "past_due")
    )
      return;
    const effective_from =
      immediately || sub.status === "paused" || sub.status === "past_due"
        ? "immediately"
        : "next_billing_period";
    const canceled = await paddle.request("POST", `${pathOf(id)}/cancel`, paddleSubscription, {
      effective_from,
    });
    if (
      canceled.id !== id ||
      (canceled.status !== "canceled" && canceled.scheduled_change?.action !== "cancel")
    ) {
      throw new Error("Paddle Billing has not confirmed the subscription cancellation");
    }
    if (immediately) await storePaddleSubscription(ctx, connection, canceled);
  } catch (error) {
    if (!(error instanceof PaddleBillingError) || error.providerStatus !== 404) throw error;
  }
}

async function storePaddleSubscription(
  ctx: OpContext,
  connection: ConnectionRow,
  sub: PaddleSubscription,
) {
  const scope = await paddleScope(ctx, connection);
  const linked = sql`(SELECT license_id FROM subscriptions WHERE seller_id = ${connection.sellerId}
    AND connection_id = ${connection.id} AND external_subscription_id = ${sub.id})`;
  await ctx.d1.batch(paddleSubscriptionWrites(scope, sub, linked, sql`${linked} IS NOT NULL`));
}

export async function movePaddleCharge(
  ctx: OpContext,
  connection: ConnectionRow,
  id: string,
  at: string,
) {
  const paddle = await paddleBillingFor(ctx, connection);
  const sub = await getPaddleSubscription(paddle, id);
  if (
    sub.status !== "active" ||
    sub.scheduled_change ||
    sub.next_billed_at === null ||
    Date.parse(sub.next_billed_at) >= Date.parse(at)
  )
    return;
  const moved = await paddle.request("PATCH", pathOf(id), paddleSubscription, {
    next_billed_at: at,
    proration_billing_mode: "do_not_bill",
  });
  if (
    moved.id !== id ||
    moved.next_billed_at === null ||
    Date.parse(moved.next_billed_at) < Date.parse(at)
  ) {
    throw new Error("Paddle Billing has not confirmed the new charge date");
  }
  await storePaddleSubscription(ctx, connection, moved);
}
