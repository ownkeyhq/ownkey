import { type SQL, sql } from "drizzle-orm";
import { type Statement, statement } from "../licenses/ledger";

export class PermanentError extends Error {}

export class UnmappedPlanError extends PermanentError {}

interface Plan {
  id: string;
  productId: string;
  activationLimit: number | null;
  renewalAmount: number | null;
  currency: string | null;
}

interface Scope {
  d1: D1Database;
  sellerId: string;
  connectionId: string;
  now: string;
}

interface Snapshot {
  subscriptionId: string;
  at: string;
  fallbackLicense?: SQL;
  acceptAtSameTime?: SQL;
  isUnchanged?: () => Promise<boolean>;
}

export async function planChangeRecords(
  s: Scope,
  {
    subscriptionId,
    at,
    fallbackLicense = sql`NULL`,
    acceptAtSameTime = sql`0`,
    isUnchanged,
  }: Snapshot,
  target: string,
  findPlan: (currentPlanId: string) => Promise<Plan | null>,
): Promise<Statement[]> {
  const license = sql`SELECT coalesce(sub.license_id, ${fallbackLicense})
    FROM (SELECT 1) LEFT JOIN subscriptions sub
      ON sub.connection_id = ${s.connectionId} AND sub.external_subscription_id = ${subscriptionId}
      AND sub.seller_id = ${s.sellerId}
    WHERE sub.provider_updated_at IS NULL OR sub.provider_updated_at < ${at}
      OR (sub.provider_updated_at = ${at} AND ${acceptAtSameTime})`;
  const current = await statement(
    s.d1,
    sql`SELECT plan_id FROM licenses WHERE id = (${license}) AND seller_id = ${s.sellerId}`,
  ).first<{ plan_id: string }>();
  if (!current) return [];
  const plan = await findPlan(current.plan_id);
  if (plan === null) {
    if (isUnchanged && (await isUnchanged())) return [];
    throw new UnmappedPlanError(`${target} has no plan in Ownkey`);
  }
  return [
    statement(
      s.d1,
      sql`UPDATE licenses SET product_id = ${plan.productId}, plan_id = ${plan.id},
        activation_limit = ${plan.activationLimit}, locked_renewal_amount = ${plan.renewalAmount},
        locked_renewal_currency = ${plan.currency}, updated_at = ${s.now}
        WHERE id = (${license}) AND seller_id = ${s.sellerId} AND plan_id <> ${plan.id}`,
    ),
  ];
}
