import { sql } from "drizzle-orm";
import { type Statement, statement } from "../licenses/ledger";

export class PermanentError extends Error {}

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

export async function planChangeRecords(
  s: Scope,
  subscriptionId: string,
  at: string,
  target: string,
  findPlan: () => Promise<Plan | null>,
): Promise<Statement[]> {
  const license = sql`SELECT license_id FROM subscriptions
    WHERE connection_id = ${s.connectionId} AND external_subscription_id = ${subscriptionId}
      AND seller_id = ${s.sellerId} AND (provider_updated_at IS NULL OR provider_updated_at < ${at})`;
  const plan = await findPlan();
  if (plan === null) {
    const eligible = await statement(
      s.d1,
      sql`SELECT 1 FROM licenses WHERE id = (${license}) AND seller_id = ${s.sellerId}`,
    ).first();
    if (eligible) throw new PermanentError(`${target} has no plan in Ownkey`);
    return [];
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
