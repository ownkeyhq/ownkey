import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { type ConnectionRow, payments, plans, providerPrices } from "../../db/schema";
import { insertRefund, type Statement } from "../../licenses/ledger";
import { polarFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { orderRefund, pastSaleRecords, polarOrder } from "./events";

const pageSize = 50;
// A younger order may still be on its way as an event, which notifies the seller.
const settledAfterMs = 10 * 60 * 1000;
const orderPage = z.object({
  items: z.array(polarOrder),
  pagination: z.object({ max_page: z.int().nonnegative() }),
});

/** Records one page of a sales-only product's past Polar orders, oldest first. Safe to repeat. */
export async function importPolarSales(
  ctx: OpContext,
  connection: ConnectionRow,
  productId: string,
  page: number,
): Promise<{ imported: number; nextPage: number | null }> {
  const mappings = await ctx.db
    .select({
      planId: providerPrices.planId,
      productId: plans.productId,
      kind: providerPrices.kind,
      polarProduct: providerPrices.externalProductId,
    })
    .from(providerPrices)
    .innerJoin(plans, eq(plans.id, providerPrices.planId))
    .where(
      and(
        eq(providerPrices.connectionId, connection.id),
        inArray(providerPrices.kind, ["new", "renewal"]),
        isNotNull(providerPrices.externalProductId),
      ),
    )
    // A current mapping wins over one kept from an earlier Polar product.
    .orderBy(eq(providerPrices.kind, "new"), providerPrices.id);
  const planOf = new Map(
    mappings
      .filter((mapping) => mapping.productId === productId)
      .map(({ planId, polarProduct }) => [polarProduct, planId]),
  );
  const shared = new Set<string | null>();
  for (const mapping of mappings) {
    if (mapping.productId === productId) continue;
    // Another product sells it now, so its orders are not this product's.
    if (mapping.kind === "new") planOf.delete(mapping.polarProduct);
    else shared.add(mapping.polarProduct);
  }
  if (planOf.size === 0) {
    throw new Refusal(
      "plan_not_mapped",
      "Map a plan of this product to a Polar product first",
      409,
    );
  }

  const query = new URLSearchParams({
    organization_id: connection.externalStoreId ?? "",
    page: String(page),
    limit: String(pageSize),
    sorting: "created_at",
  });
  for (const polarProduct of planOf.keys()) query.append("product_id", String(polarProduct));
  const polar = await polarFor(ctx, connection);
  const orderData = await polar.request("GET", `/v1/orders/?${query}`).catch((error: unknown) => {
    if (!(error instanceof Refusal) || error.code !== "provider_unauthorized") throw error;
    // The dashboard shows the reason of a 4xx only, and the seller can fix this one.
    throw new Refusal(
      "provider_unauthorized",
      "Polar refused the organization token. Check that it is active and has the orders:read scope",
      409,
    );
  });
  const answer = orderPage.safeParse(orderData);
  if (!answer.success) {
    throw new Refusal("provider_error", "Polar returned orders Ownkey cannot read", 502);
  }

  const s = {
    d1: ctx.d1,
    sellerId: connection.sellerId,
    connectionId: connection.id,
    now: ctx.now().toISOString(),
    salesOnly: true,
  };
  const settledBefore = ctx.now().getTime() - settledAfterMs;
  const settled = answer.data.items.filter(
    (order) => order.paid && Date.parse(order.created_at) < settledBefore,
  );
  const keyed = await ctx.db.all<{ id: string }>(
    sql`WITH ids AS (SELECT value AS id FROM json_each(${JSON.stringify(settled.map((order) => order.subscription_id))}))
      SELECT id FROM ids WHERE EXISTS (SELECT 1 FROM subscriptions s
          WHERE s.connection_id = ${connection.id} AND s.external_subscription_id = ids.id
            AND s.license_id IS NOT NULL)
        OR EXISTS (SELECT 1 FROM payments p
          WHERE p.connection_id = ${connection.id} AND p.external_subscription_id = ids.id
            AND p.license_id IS NOT NULL)`,
  );
  const paidForKey = new Set(keyed.map(({ id }) => id));
  const orders = settled.filter(
    // Keys sold before the Polar product changed hands renew with it, so its order may be theirs.
    ({ product_id, subscription_id }) =>
      !shared.has(product_id) || subscription_id === null || !paidForKey.has(subscription_id),
  );
  const known = await ctx.db
    .select({ id: payments.externalPaymentId })
    .from(payments)
    .where(
      and(
        eq(payments.connectionId, connection.id),
        sql`${payments.externalPaymentId} IN (SELECT value FROM json_each(${JSON.stringify(orders.map(({ id }) => id))}))`,
      ),
    );
  const statements = orders.flatMap((order): Statement[] => {
    const planId = planOf.get(order.product_id);
    if (!planId) return [];
    const refund = orderRefund(s, order);
    return [
      ...pastSaleRecords(s, order, planId, planOf.get(order.subscription?.product_id ?? null)),
      ...(refund ? [insertRefund(s.d1, refund, s.now)] : []),
    ];
  });
  if (statements.length > 0) await ctx.d1.batch(statements);
  return {
    imported: orders.length - known.length,
    nextPage: page < answer.data.pagination.max_page ? page + 1 : null,
  };
}
