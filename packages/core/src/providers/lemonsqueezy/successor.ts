import { type SQL, sql } from "drizzle-orm";

type LemonScope = { sellerId: string; id: string };
type LemonPredecessor = { subscription: SQL } | { license: SQL } | { order: SQL };

function successor(scope: LemonScope, predecessor: LemonPredecessor, provider: SQL) {
  const match =
    "subscription" in predecessor
      ? sql`lemon_old.connection_id = ${scope.id} AND lemon_old.external_subscription_id = ${predecessor.subscription}`
      : "order" in predecessor
        ? sql`lemon_old.connection_id = ${scope.id} AND lemon_old.external_order_id = ${predecessor.order}`
        : sql`lemon_old.license_id = ${predecessor.license}`;
  return sql`
    FROM subscriptions lemon_old
    JOIN connections lemon_connection ON lemon_connection.id = lemon_old.connection_id
      AND lemon_connection.provider = 'lemonsqueezy' AND lemon_connection.seller_id = lemon_old.seller_id
    JOIN subscriptions next ON next.migrated_from_id = lemon_old.id
      AND next.license_id = lemon_old.license_id AND next.seller_id = lemon_old.seller_id
    JOIN connections destination ON destination.id = next.connection_id AND destination.seller_id = lemon_old.seller_id
    WHERE lemon_old.seller_id = ${scope.sellerId} AND ${provider} AND ${match}`;
}

export function hasPolarSuccessor(scope: LemonScope, predecessor: LemonPredecessor): SQL {
  return sql`EXISTS (SELECT 1 ${successor(scope, predecessor, sql`destination.provider = 'polar'`)})`;
}

export function hasLemonSuccessor(scope: LemonScope, predecessor: LemonPredecessor): SQL {
  return sql`EXISTS (SELECT 1 ${successor(scope, predecessor, sql`destination.provider IN ('polar', 'stripe')`)})`;
}

export function stripeCutover(scope: LemonScope, predecessor: LemonPredecessor): SQL {
  return sql`(SELECT min(lemon_old.provider_updated_at)
    ${successor(scope, predecessor, sql`destination.provider = 'stripe'`)})`;
}
