import { type SQL, sql } from "drizzle-orm";
import { closeRenewalCheckout } from "../billing/checkouts";
import { isTestPayment, type Statement, statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";

export class PermanentError extends Error {}

export class UnmappedPlanError extends PermanentError {}

interface Plan {
  id: string;
  productId: string;
  activationLimit: number | null;
  renewalAmount: number | null;
  currency: string | null;
  preserveCurrentPlanWhen?: SQL;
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
  applicable?: SQL;
}

export async function planChangeRecords(
  ctx: OpContext,
  s: Scope,
  {
    subscriptionId,
    at,
    fallbackLicense = sql`NULL`,
    acceptAtSameTime = sql`0`,
    applicable = sql`1`,
  }: Snapshot,
  target: string,
  findPlan: (currentPlanId: string) => Promise<Plan | null | undefined>,
): Promise<Statement[]> {
  const license = sql`SELECT coalesce(sub.license_id, ${fallbackLicense})
    FROM (SELECT 1) LEFT JOIN subscriptions sub
      ON sub.connection_id = ${s.connectionId} AND sub.external_subscription_id = ${subscriptionId}
      AND sub.seller_id = ${s.sellerId}
    WHERE ${applicable} AND (sub.provider_updated_at IS NULL OR sub.provider_updated_at < ${at}
      OR (sub.provider_updated_at = ${at} AND ${acceptAtSameTime}))`;
  const current = await statement(
    s.d1,
    sql`SELECT plan_id FROM licenses WHERE id = (${license}) AND seller_id = ${s.sellerId}`,
  ).first<{ plan_id: string }>();
  if (!current) return [];
  const plan = await findPlan(current.plan_id);
  // In production, a sandbox subscription cannot move a license that also has live time.
  const testPlanOfLiveLicense =
    ctx.keyMode !== "live"
      ? sql`0`
      : sql`EXISTS (SELECT 1 FROM connections
      WHERE id = ${s.connectionId} AND mode = 'sandbox')
    AND EXISTS (SELECT 1 FROM license_periods p
      WHERE p.license_id = licenses.id AND NOT ${isTestPayment(sql`p.payment_id`)})`;
  if (plan === undefined) return [];
  if (plan === null) throw new UnmappedPlanError(`${target} has no plan in Ownkey`);
  const changes = sql`id = (${license}) AND seller_id = ${s.sellerId} AND plan_id <> ${plan.id}
    AND NOT (${testPlanOfLiveLicense})
    ${plan.preserveCurrentPlanWhen ? sql`AND NOT (${plan.preserveCurrentPlanWhen})` : sql``}`;
  const moved = await statement(s.d1, sql`SELECT id FROM licenses WHERE ${changes}`).first<{
    id: string;
  }>();
  if (moved) await closeRenewalCheckout(ctx, s.sellerId, moved.id, plan.id);
  return [
    statement(
      s.d1,
      sql`UPDATE licenses SET product_id = ${plan.productId}, plan_id = ${plan.id},
        activation_limit = ${plan.activationLimit}, locked_renewal_amount = ${plan.renewalAmount},
        locked_renewal_currency = ${plan.currency}, updated_at = ${s.now}
        WHERE ${changes}`,
    ),
  ];
}
