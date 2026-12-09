import { type SQL, sql } from "drizzle-orm";
import { type Statement, statement } from "./ledger";

export async function hasGraceSnapshotColumn(d1: D1Database) {
  const { results } = await d1.prepare("PRAGMA table_info(subscriptions)").all<{ name: string }>();
  return results.some((column) => column.name === "grace_snapshot_at");
}

export function recordGraceSnapshot(
  s: { d1: D1Database; connectionId: string; sellerId: string; hasGraceSnapshotColumn?: boolean },
  subscriptionId: string,
  at: string,
  blocked: boolean,
  onlyIf: SQL = sql`1`,
): Statement[] {
  if (!s.hasGraceSnapshotColumn) return [];
  // Invoice events can move provider_updated_at without supplying a subscription snapshot.
  return [
    statement(
      s.d1,
      sql`UPDATE subscriptions SET grace_blocked = ${blocked ? 1 : 0}, grace_snapshot_at = ${at}
        WHERE connection_id = ${s.connectionId} AND seller_id = ${s.sellerId}
          AND external_subscription_id = ${subscriptionId} AND (${onlyIf})
          AND (grace_snapshot_at IS NULL OR grace_snapshot_at < ${at})`,
    ),
  ];
}
