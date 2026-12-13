import { sql } from "drizzle-orm";
import { subscriptionLinkEligibility } from "../../billing/subscription-link";
import type { ConnectionRow } from "../../db/schema";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import type { OpContext } from "../../ops/context";
import { linkedCustomerId } from "../customer-country";
import { classicSubscriptionId } from "../paddle-classic/events";
import { type PaddleScope, paddleSubscriptionWrites } from "./subscription";
import type { PaddleSubscription } from "./webhook";

export async function paddleMigrationWrites(
  ctx: OpContext,
  connection: ConnectionRow,
  s: PaddleScope,
  sub: PaddleSubscription,
) {
  const from = sub.import_meta;
  if (from?.imported_from !== "paddle_classic") return [];
  const oldId = classicSubscriptionId.safeParse(from.external_id).data ?? "";
  const source = sql`FROM subscriptions src JOIN connections c ON c.id = src.connection_id
    JOIN licenses l ON l.id = src.license_id
    WHERE src.seller_id = ${s.sellerId} AND c.seller_id = ${s.sellerId} AND l.seller_id = ${s.sellerId}
      AND c.provider = 'paddle_classic' AND c.mode = ${connection.mode}
      AND src.external_subscription_id = ${oldId}`;
  const candidates = await ctx.db.all<{ id: string; license_id: string; customer_id: string }>(sql`
    SELECT src.id, l.id AS license_id, l.customer_id ${source} ORDER BY src.id`);
  const [old] = candidates;
  const target = sql`connection_id = ${s.connectionId} AND external_subscription_id = ${sub.id}`;
  const queued = sql`EXISTS (SELECT 1 FROM match_queue WHERE ${target})`;
  const isOpen = sql`EXISTS (SELECT 1 FROM match_queue WHERE ${target} AND resolved_at IS NULL)`;
  const unlinked = sql`NOT EXISTS (SELECT 1 FROM subscriptions WHERE ${target} AND license_id IS NOT NULL)`;
  const queueMatch = (reason: string, allowed = sql`1`) =>
    statement(
      s.d1,
      sql`
    INSERT INTO match_queue (id, seller_id, connection_id, external_subscription_id, payload, reason, candidates, created_at, updated_at)
    SELECT ${newId("mtq")}, ${s.sellerId}, ${s.connectionId}, ${sub.id},
      ${JSON.stringify({ provider: "paddle_classic", provider_subscription_id: oldId })}, ${reason},
      ${JSON.stringify([...new Set(candidates.map(({ license_id }) => license_id))])}, ${s.now}, ${s.now}
    WHERE NOT ${queued} AND ${unlinked} AND (${allowed})`,
    );
  const hold = () => paddleSubscriptionWrites(s, sub, sql`NULL`, sql`${isOpen} AND ${unlinked}`);
  if (!old || candidates.length !== 1)
    return [queueMatch(old ? "several_matches" : "no_match"), ...hold()];
  const { renewable, snapshotMatches } = await subscriptionLinkEligibility(
    ctx,
    s.sellerId,
    old.license_id,
    sql`subscriptions.connection_id = ${s.connectionId} AND subscriptions.external_subscription_id = ${sub.id}`,
    old.id,
  );
  const linked = linkedCustomerId(s, sub.customer_id);
  const alreadyLinked = sql`EXISTS (SELECT 1 FROM subscriptions WHERE ${target} AND license_id = ${old.license_id} AND migrated_from_id = ${old.id})`;
  const recurringProducts = sub.items
    .filter(({ price }) => price.billing_cycle !== null)
    .map(({ price }) => price.product_id);
  // A shared Classic vendor can port subscriptions for several Ownkey brands into one Paddle account.
  // Recurring add-ons can appear alongside the product that renews the license.
  const productMatches = sql`COALESCE((
    SELECT MAX(matches_license) FROM (
      SELECT MIN(mapped_plan.product_id = l.product_id) AS matches_license
      FROM provider_prices mapping
      JOIN plans mapped_plan ON mapped_plan.id = mapping.plan_id AND mapped_plan.seller_id = mapping.seller_id
      WHERE mapping.connection_id = ${s.connectionId} AND mapping.seller_id = ${s.sellerId}
        AND mapping.external_product_id IN (SELECT value FROM json_each(${JSON.stringify(recurringProducts)}))
      GROUP BY mapping.external_product_id
    )
  ), EXISTS (
    SELECT 1 FROM products p JOIN connections dest ON dest.brand_id = p.brand_id
    WHERE p.id = l.product_id AND p.seller_id = l.seller_id
      AND dest.id = ${s.connectionId} AND dest.seller_id = l.seller_id
  ))`;
  const oldStillMatches = sql`EXISTS (SELECT 1 ${source} AND src.id = ${old.id}
    AND l.id = ${old.license_id} AND l.customer_id = ${old.customer_id}
    AND (${alreadyLinked} OR ${productMatches}))
    AND NOT EXISTS (SELECT 1 ${source} AND src.id <> ${old.id})`;
  const allowed = sql`(${oldStillMatches}) AND ${snapshotMatches} AND (${linked} IS NULL OR ${linked} = ${old.customer_id})`;
  const targetConflict = sql`EXISTS (SELECT 1 FROM subscriptions WHERE ${target}
    AND (license_id <> ${old.license_id} OR migrated_from_id <> ${old.id}))`;
  const attach = sql`NOT ${queued} AND (${allowed}) AND NOT ${targetConflict}`;
  return [
    queueMatch("subscription_conflict", renewable ? sql`NOT (${allowed})` : sql`1`),
    ...hold(),
    ...(renewable
      ? [
          ...paddleSubscriptionWrites(s, sub, sql`${old.license_id}`, attach),
          statement(
            s.d1,
            sql`UPDATE subscriptions SET license_id = ${old.license_id}, migrated_from_id = ${old.id}, updated_at = ${s.now}
        WHERE ${target} AND migrated_from_id IS NULL AND (license_id IS NULL OR license_id = ${old.license_id}) AND ${attach}`,
          ),
          statement(
            s.d1,
            sql`INSERT INTO customer_accounts (id, seller_id, connection_id, external_customer_id, customer_id, created_at, updated_at)
        SELECT ${newId("cac")}, ${s.sellerId}, ${s.connectionId}, ${sub.customer_id}, ${old.customer_id}, ${s.now}, ${s.now}
        WHERE ${alreadyLinked} AND (${allowed}) ON CONFLICT (connection_id, external_customer_id) DO NOTHING`,
          ),
        ]
      : []),
  ];
}
