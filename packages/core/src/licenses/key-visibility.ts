import { missingProductColumn } from "../ops/shared";

export async function hiddenBuyerPlans(d1: D1Database, planIds: readonly string[]) {
  if (!planIds.length) return new Set<string>();
  try {
    const { results } = await d1
      .prepare(
        `SELECT plan_grants.plan_id AS plan_id
         FROM plan_grants JOIN products ON products.id = plan_grants.product_id
           AND products.seller_id = plan_grants.seller_id
         WHERE plan_grants.plan_id IN (SELECT value FROM json_each(?))
         GROUP BY plan_grants.plan_id
         HAVING max(products.key_visible) = 0`,
      )
      .bind(JSON.stringify([...new Set(planIds)]))
      .all<{ plan_id: string }>();
    return new Set(results.map(({ plan_id }) => plan_id));
  } catch (error) {
    if (missingProductColumn(error) !== "keyVisible") throw error;
    return new Set<string>();
  }
}

export async function buyerKeyVisible(d1: D1Database, planId: string): Promise<boolean> {
  return !(await hiddenBuyerPlans(d1, [planId])).has(planId);
}
