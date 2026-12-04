import { and, asc, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import { connectionColumns, connections, payments } from "../../db/schema";
import { hasPaymentMoneyColumns } from "../../licenses/ledger";
import { log } from "../../log";
import { polarFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { polarOrder } from "./events";
import { polarPaymentMoney } from "./money";

const cursorKey = "ops/polar-payment-money-cursor";
const batchSize = 40;
const moneyOrder = polarOrder.pick({
  id: true,
  paid: true,
  currency: true,
  net_amount: true,
  tax_amount: true,
  platform_fee_amount: true,
  platform_fee_currency: true,
  applied_balance_amount: true,
});

export async function reconcilePolarPaymentMoney(ctx: OpContext, mode?: "sandbox"): Promise<void> {
  if (!(await hasPaymentMoneyColumns(ctx.d1))) return;
  const connection = and(
    eq(connections.id, payments.connectionId),
    eq(connections.sellerId, payments.sellerId),
    eq(connections.provider, "polar"),
    mode === undefined ? undefined : eq(connections.mode, mode),
    ne(connections.state, "closed"),
  );
  const read = (cursor?: string) =>
    ctx.db
      .select({
        id: payments.id,
        orderId: payments.externalPaymentId,
        amount: payments.amount,
        currency: payments.currency,
        connection: connectionColumns,
      })
      .from(payments)
      .innerJoin(connections, connection)
      .where(
        and(isNull(payments.netAmount), cursor === undefined ? undefined : gt(payments.id, cursor)),
      )
      .orderBy(asc(payments.id))
      .limit(batchSize);
  const cursor = (await ctx.files.head(cursorKey))?.customMetadata?.paymentId;
  const resumed = await read(cursor);
  const batch = cursor !== undefined && resumed.length === 0 ? await read() : resumed;

  for (const payment of batch) {
    try {
      const polar = await polarFor(ctx, payment.connection);
      const response = await polar.requestResponse(
        "GET",
        `/v1/orders/${encodeURIComponent(payment.orderId)}`,
        undefined,
        AbortSignal.timeout(5000),
      );
      if (!response.ok) {
        await response.body?.cancel();
        log("warn", "Polar payment money read failed", {
          connectionId: payment.connection.id,
          status: response.status,
        });
        continue;
      }
      const order = moneyOrder.safeParse(await response.json());
      if (!order.success || !order.data.paid || order.data.id !== payment.orderId) continue;
      const money = polarPaymentMoney(order.data);
      if (
        money.amount !== payment.amount ||
        money.currency !== payment.currency ||
        money.feeAmount === null ||
        money.netAmount === null
      ) {
        continue;
      }
      await ctx.db
        .update(payments)
        .set({
          feeAmount: money.feeAmount,
          netAmount: money.netAmount,
          taxAmount: sql`coalesce(${payments.taxAmount}, ${money.taxAmount})`,
          updatedAt: ctx.now().toISOString(),
        })
        .where(
          and(
            eq(payments.id, payment.id),
            eq(payments.connectionId, payment.connection.id),
            eq(payments.sellerId, payment.connection.sellerId),
            eq(payments.externalPaymentId, payment.orderId),
            eq(payments.currency, payment.currency),
            eq(payments.amount, payment.amount),
            or(isNull(payments.feeAmount), eq(payments.feeAmount, money.feeAmount)),
            isNull(payments.netAmount),
          ),
        );
    } catch {
      log("warn", "Polar payment money refresh failed", { connectionId: payment.connection.id });
    }
  }

  const last = batch.at(-1);
  if (batch.length === batchSize && last) {
    await ctx.files.put(cursorKey, "", { customMetadata: { paymentId: last.id } });
  } else if (cursor !== undefined) {
    await ctx.files.delete(cursorKey);
  }
}
