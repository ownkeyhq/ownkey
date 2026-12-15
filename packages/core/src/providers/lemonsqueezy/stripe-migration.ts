import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { subscriptionLinkEligibility } from "../../billing/subscription-link";
import { type ConnectionRow, connectionColumns, connections } from "../../db/schema";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import { stripeFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import type { EventMarks } from "../adapter";
import { PermanentError } from "../plan-changes";
import {
  retrieveMigrationSubscription,
  stripeScope,
  subscriptionWrites,
} from "../stripe/subscription";
import type { LsWebhook } from "./events";

const migrationIds = z.object({
  stripe_account_id: z
    .string()
    .regex(/^acct_[A-Za-z0-9]+$/)
    .nullable(),
  stripe_subscription_id: z
    .string()
    .regex(/^sub_[A-Za-z0-9]+$/)
    .nullable(),
  stripe_customer_id: z
    .string()
    .regex(/^cus_[A-Za-z0-9]+$/)
    .nullable(),
});

const lemonSubscription = z.object({
  store_id: z.int().positive(),
  customer_id: z.int().positive(),
  order_id: z.int().positive(),
  product_id: z.int().positive(),
  variant_id: z.int().positive(),
  test_mode: z.boolean(),
});

export async function applyStripeMigration(
  ctx: OpContext,
  connection: ConnectionRow,
  event: LsWebhook,
  marks: EventMarks,
) {
  const ids = migrationIds.safeParse(event.meta.migration);
  if (!ids.success) throw new PermanentError("Invalid Lemon Squeezy Stripe migration identifiers");
  const {
    stripe_account_id: account,
    stripe_subscription_id: targetId,
    stripe_customer_id: stripeCustomer,
  } = ids.data;
  if (account === null || targetId === null || stripeCustomer === null) {
    await marks.processed().run();
    return;
  }
  const time = z.iso.datetime().safeParse(event.meta.migration?.migrated_at);
  const fields = lemonSubscription.safeParse(event.data.attributes);
  if (
    event.data.type !== "subscriptions" ||
    !/^\d+$/.test(event.data.id) ||
    !fields.success ||
    !time.success
  ) {
    throw new PermanentError("Invalid Lemon Squeezy subscription migration");
  }
  const migratedAt = new Date(time.data).toISOString();
  const live = connection.mode === "live";
  const { sellerId, brandId, mode } = connection;
  if (
    fields.data.test_mode === live ||
    (event.meta.test_mode !== undefined && event.meta.test_mode === live) ||
    String(fields.data.store_id) !== connection.externalStoreId ||
    connection.state === "closed"
  ) {
    throw new PermanentError(
      "The Lemon Squeezy migration does not match this store or environment",
    );
  }

  const [target] = await ctx.db
    .select(connectionColumns)
    .from(connections)
    .where(
      and(
        eq(connections.sellerId, sellerId),
        eq(connections.brandId, brandId),
        eq(connections.provider, "stripe"),
        eq(connections.externalStoreId, account),
        eq(connections.mode, mode),
        ne(connections.state, "closed"),
      ),
    );
  if (!target)
    throw new PermanentError(
      "Connect the destination Stripe account to this brand and environment",
    );

  const orderId = String(fields.data.order_id);
  const source = sql`FROM subscriptions src
    JOIN connections c ON c.id = src.connection_id AND c.seller_id = src.seller_id
    JOIN licenses l ON l.id = src.license_id AND l.seller_id = src.seller_id
    JOIN plans pl ON pl.id = l.plan_id AND pl.seller_id = l.seller_id AND pl.product_id = l.product_id
    JOIN products p ON p.id = l.product_id AND p.seller_id = l.seller_id AND p.brand_id = c.brand_id
    JOIN customer_accounts ca ON ca.connection_id = c.id AND ca.seller_id = src.seller_id
      AND ca.customer_id = l.customer_id
    JOIN customers buyer ON buyer.id = ca.customer_id AND buyer.seller_id = src.seller_id
    WHERE src.seller_id = ${sellerId} AND c.id = ${connection.id} AND c.mode = ${mode}
      AND c.provider = 'lemonsqueezy' AND c.state <> 'closed' AND c.brand_id = ${brandId}
      AND c.external_store_id = ${connection.externalStoreId}
      AND src.external_subscription_id = ${event.data.id} AND src.external_order_id = ${orderId}
      AND l.source = 'lemonsqueezy' AND l.external_order_id = ${orderId}
      AND l.external_license_id IS NOT NULL AND pl.interval IS NOT NULL
      AND ca.external_customer_id = ${String(fields.data.customer_id)}
      AND EXISTS (SELECT 1 FROM license_periods per WHERE per.license_id = l.id AND per.id = 'per_' || substr(l.id, 5))
      AND EXISTS (
        SELECT 1 FROM provider_prices m WHERE m.connection_id = c.id AND m.seller_id = src.seller_id
          AND m.kind = 'new' AND m.plan_id = l.plan_id AND m.external_price_id = ${String(fields.data.variant_id)}
          AND m.external_product_id = ${String(fields.data.product_id)}
      )`;
  const [old] = await ctx.db.all<{
    id: string;
    license_id: string;
    customer_id: string;
    plan_id: string;
    interval: string;
    interval_count: number;
    product_id: string;
  }>(
    sql`SELECT src.id, l.id AS license_id, l.customer_id, l.plan_id, pl.interval, pl.interval_count, l.product_id ${source}`,
  );
  if (!old)
    throw new PermanentError("No matching imported Lemon Squeezy subscription, customer and plan");

  const targetKey = sql`subscriptions.seller_id = ${sellerId} AND subscriptions.connection_id = ${target.id}
    AND subscriptions.external_subscription_id = ${targetId}`;
  const linked = sql`EXISTS (SELECT 1 FROM subscriptions WHERE ${targetKey}
    AND license_id = ${old.license_id} AND migrated_from_id = ${old.id})`;
  const customerLinked = sql`EXISTS (
    SELECT 1 FROM customer_accounts WHERE connection_id = ${target.id} AND external_customer_id = ${stripeCustomer}
      AND customer_id = ${old.customer_id} AND seller_id = ${sellerId})`;
  const applied = sql`(${linked} AND ${customerLinked})`;
  if (await statement(ctx.d1, sql`SELECT 1 WHERE ${applied}`).first()) {
    await marks.processed().run();
    return;
  }
  const unclaimed = sql`NOT EXISTS (SELECT 1 FROM subscriptions WHERE ${targetKey}
    AND (license_id IS NOT NULL OR migrated_from_id IS NOT NULL))`;
  const noSuccessor = sql`NOT EXISTS (SELECT 1 FROM subscriptions WHERE migrated_from_id = ${old.id})`;
  const noCheckout = sql`NOT EXISTS (SELECT 1 FROM checkouts WHERE seller_id = ${sellerId}
    AND license_id = ${old.license_id} AND status = 'open')`;
  const noDuplicateLicense = sql`NOT EXISTS (
    SELECT 1 FROM licenses other WHERE other.seller_id = ${sellerId} AND other.source = 'lemonsqueezy'
      AND other.external_order_id = ${orderId} AND other.plan_id = ${old.plan_id}
      AND other.product_id = ${old.product_id} AND other.id <> ${old.license_id})`;
  const free = sql`${unclaimed} AND ${noSuccessor} AND ${noCheckout} AND ${noDuplicateLicense}`;
  const eligibility = await subscriptionLinkEligibility(
    ctx,
    sellerId,
    old.license_id,
    targetKey,
    old.id,
  );
  if (!eligibility.renewable || !(await statement(ctx.d1, sql`SELECT 1 WHERE ${free}`).first())) {
    throw new PermanentError(
      "Resolve the conflicting license, subscription or open checkout before replaying the migration",
    );
  }

  const stripe = await stripeFor(ctx, target);
  const verified = await stripe.request("GET", "account", z.object({ id: z.string() }));
  if (verified.id !== account)
    throw new PermanentError("The Stripe key belongs to a different account");
  const sub = await retrieveMigrationSubscription(stripe, targetId);
  if (sub.id !== targetId || sub.customer !== stripeCustomer || sub.livemode !== live) {
    throw new PermanentError(
      "The Stripe subscription does not match the migrated subscription, customer and environment",
    );
  }
  const [item] = sub.items.data;
  const cycle = item?.price.recurring;
  if (
    !item ||
    !cycle ||
    sub.items.has_more ||
    sub.items.data.length !== 1 ||
    sub.metadata?.ownkey_checkout_id ||
    cycle.interval !== old.interval ||
    cycle.interval_count !== old.interval_count
  ) {
    throw new PermanentError("The Stripe subscription does not match the imported billing plan");
  }

  const mapping = sql`FROM provider_prices m WHERE m.seller_id = ${sellerId} AND m.connection_id = ${target.id}`;
  const exact = sql`m.external_price_id = ${item.price.id}`;
  const matches = sql`(${exact}) OR (m.external_product_id = ${item.price.product}
    AND NOT EXISTS (SELECT 1 ${mapping} AND ${exact}))`;
  const verifiedPlan = sql`(SELECT count(*) > 0 AND
    min(m.plan_id = ${old.plan_id} AND coalesce(m.external_product_id = ${item.price.product}, 1))
    ${mapping} AND (${matches}))`;
  if (!(await statement(ctx.d1, sql`SELECT 1 WHERE ${verifiedPlan}`).first())) {
    throw new PermanentError("Map the Stripe price or product to exactly one matching Ownkey plan");
  }
  const customerMatches = sql`NOT EXISTS (
    SELECT 1 FROM customer_accounts WHERE connection_id = ${target.id} AND external_customer_id = ${stripeCustomer}
      AND (customer_id <> ${old.customer_id} OR seller_id <> ${sellerId}))`;
  if (!(await statement(ctx.d1, sql`SELECT 1 WHERE ${customerMatches}`).first())) {
    throw new PermanentError("The Stripe customer is already linked to a different customer");
  }
  const targetStillMatches = sql`EXISTS (
    SELECT 1 FROM connections WHERE id = ${target.id} AND seller_id = ${sellerId} AND brand_id = ${brandId}
      AND mode = ${mode} AND provider = 'stripe' AND external_store_id = ${account}
      AND state <> 'closed' AND credentials = ${target.credentials})`;
  const allowed = sql`${free} AND ${eligibility.snapshotMatches} AND ${customerMatches} AND ${verifiedPlan}
    AND ${targetStillMatches} AND EXISTS (SELECT 1 ${source} AND src.id = ${old.id}
      AND l.id = ${old.license_id} AND l.customer_id = ${old.customer_id} AND l.plan_id = ${old.plan_id}
      AND pl.interval = ${old.interval} AND pl.interval_count = ${old.interval_count})`;
  const scope = { ...(await stripeScope(ctx, target)), notices: false };
  const results = await ctx.d1.batch([
    ...subscriptionWrites(scope, sub, migratedAt, sql`NULL`, allowed),
    statement(
      ctx.d1,
      sql`INSERT INTO customer_accounts (id, seller_id, connection_id, external_customer_id,
      customer_id, created_at, updated_at)
      SELECT ${newId("cac")}, ${sellerId}, ${target.id}, ${stripeCustomer}, ${old.customer_id}, ${scope.now}, ${scope.now}
      WHERE ${allowed} ON CONFLICT (connection_id, external_customer_id) DO NOTHING`,
    ),
    // The Lemon subscription's final provider snapshot is the handoff timestamp.
    statement(
      ctx.d1,
      sql`UPDATE subscriptions SET status = 'ended', cancel_at_period_end = 0,
      provider_updated_at = ${migratedAt}, updated_at = ${scope.now}
      WHERE id = ${old.id} AND ${allowed}`,
    ),
    statement(
      ctx.d1,
      sql`UPDATE subscriptions SET license_id = ${old.license_id}, migrated_from_id = ${old.id}, updated_at = ${scope.now}
      WHERE ${targetKey} AND ${allowed}`,
    ),
    marks.processed(applied),
  ]);
  if (!results.at(-1)?.meta.changes && (await marks.status()) !== "processed")
    throw new Error("The migration changed while it was being verified");
}
