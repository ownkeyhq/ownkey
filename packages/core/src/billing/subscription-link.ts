import { and, asc, eq, type SQL, sql } from "drizzle-orm";
import { connections, subscriptions } from "../db/schema";
import type { OpContext } from "../ops/context";
import { subscriptionRenewability } from "./checkouts";

export async function subscriptionLinkEligibility(
  ctx: Pick<OpContext, "db" | "now">,
  sellerId: string,
  licenseId: string,
  subscriptionKey: SQL,
  predecessorId: string | null,
) {
  const otherSubscriptions = and(
    eq(subscriptions.sellerId, sellerId),
    eq(subscriptions.licenseId, licenseId),
    sql`NOT (${subscriptionKey})`,
    sql`${subscriptions.id} IS NOT ${predecessorId}`,
  );
  const connectionOfSubscription = eq(connections.id, subscriptions.connectionId);
  const snapshotRow = sql<string>`json_array(${subscriptions.id}, ${subscriptions.updatedAt},
    ${subscriptions.status}, ${subscriptions.cancelAtPeriodEnd}, ${subscriptions.currentPeriodEnd},
    ${subscriptions.paymentMethod}, ${connections.provider}, ${connections.closesAt}, ${connections.state})`;
  const others = await ctx.db
    .select({
      status: subscriptions.status,
      cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
      paymentMethod: sql<
        string | null
      >`CASE WHEN ${connections.state} = 'closed' THEN ${subscriptions.paymentMethod} END`,
      provider: connections.provider,
      closesAt: connections.closesAt,
      state: connections.state,
      snapshot: snapshotRow,
    })
    .from(subscriptions)
    .innerJoin(connections, connectionOfSubscription)
    .where(otherSubscriptions)
    .orderBy(asc(subscriptions.id));
  const checkedAt = ctx.now();
  const currentSnapshot = ctx.db
    .select({
      snapshot: sql`coalesce(group_concat(${snapshotRow} ORDER BY ${subscriptions.id}), '')`,
    })
    .from(subscriptions)
    .innerJoin(connections, connectionOfSubscription)
    .where(otherSubscriptions);
  return {
    ...subscriptionRenewability(others, checkedAt),
    checkedAt,
    snapshotMatches: sql`(${currentSnapshot}) = ${others.map((sub) => sub.snapshot).join(",")}`,
  };
}
