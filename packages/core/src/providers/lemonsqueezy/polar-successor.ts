import { type SQL, sql } from "drizzle-orm";

export function hasPolarSuccessor(
  scope: { sellerId: string; id: string },
  predecessor: { subscription: SQL } | { license: SQL },
): SQL {
  const match =
    "subscription" in predecessor
      ? sql`lemon_old.connection_id = ${scope.id} AND lemon_old.external_subscription_id = ${predecessor.subscription}`
      : sql`lemon_old.license_id = ${predecessor.license}`;
  return sql`EXISTS (
    SELECT 1 FROM subscriptions lemon_old
    JOIN connections lemon_connection ON lemon_connection.id = lemon_old.connection_id
      AND lemon_connection.provider = 'lemonsqueezy' AND lemon_connection.seller_id = lemon_old.seller_id
    JOIN subscriptions polar_next ON polar_next.migrated_from_id = lemon_old.id
      AND polar_next.license_id = lemon_old.license_id AND polar_next.seller_id = lemon_old.seller_id
    JOIN connections polar_connection ON polar_connection.id = polar_next.connection_id
      AND polar_connection.provider = 'polar' AND polar_connection.seller_id = lemon_old.seller_id
    WHERE lemon_old.seller_id = ${scope.sellerId} AND ${match}
  )`;
}
