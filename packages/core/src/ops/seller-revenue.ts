import { and, eq, gte, lte, type SQL, sql } from "drizzle-orm";
import { connections, historicalPaddleAdjustments, payments, refunds } from "../db/schema";
import { hasPaymentMoneyColumns } from "../licenses/ledger";
import { hasHistoricalPaddleAdjustments } from "../providers/paddle-classic/history";
import type { OpContext } from "./context";

function rollup(value: SQL) {
  return {
    amount: sql<number>`coalesce(sum(${value}), 0)`,
    missing: sql<number>`count(*) - count(${value})`,
  };
}

export async function revenueScope(
  { db, d1, auth: { sellerId } }: OpContext,
  brand?: string,
  provider?: string,
  net = true,
) {
  const [money, archived] = net
    ? await Promise.all([hasPaymentMoneyColumns(d1), hasHistoricalPaddleAdjustments(d1)])
    : [false, false];
  const noAmount = sql<number | null>`NULL`;
  const paymentAmount = net
    ? money
      ? sql`${payments.netAmount}`
      : noAmount
    : sql`${payments.amount}`;
  const refundAmount = net
    ? money
      ? sql`${refunds.netAmount}`
      : noAmount
    : sql`${refunds.amount}`;
  const live = db
    .select({
      paymentId: refunds.paymentId,
      connectionId: refunds.connectionId,
      currency: refunds.currency,
      refundedAt: refunds.refundedAt,
      debit: refundAmount.as("debit"),
    })
    .from(refunds)
    .where(eq(refunds.sellerId, sellerId));
  const adjustmentRows = archived
    ? live.unionAll(
        db
          .select({
            paymentId: historicalPaddleAdjustments.paymentId,
            connectionId: historicalPaddleAdjustments.connectionId,
            currency: historicalPaddleAdjustments.currency,
            refundedAt: historicalPaddleAdjustments.refundedAt,
            debit: noAmount.as("debit"),
          })
          .from(historicalPaddleAdjustments)
          .where(eq(historicalPaddleAdjustments.sellerId, sellerId)),
      )
    : live;
  const adjustments = db.$with("revenue_debits").as(adjustmentRows);
  const connectionFilters = and(
    brand === undefined ? undefined : eq(connections.brandId, brand),
    provider === undefined ? undefined : eq(connections.provider, provider),
  );
  return {
    adjustmentRows,
    adjustments,
    paymentAmount,
    paymentTotals: rollup(paymentAmount),
    refundTotals: rollup(sql`-${adjustments.debit}`),
    refundedDay: sql<string>`substr(${adjustments.refundedAt}, 1, 10)`,
    paymentConnection: and(
      eq(connections.id, payments.connectionId),
      eq(connections.sellerId, sellerId),
    ),
    refundConnection: and(
      eq(connections.id, adjustments.connectionId),
      eq(connections.sellerId, sellerId),
    ),
    paymentWindow: (start: string, end: string) =>
      and(
        eq(payments.sellerId, sellerId),
        gte(payments.paidAt, start),
        lte(payments.paidAt, end),
        connectionFilters,
      ),
    refundWindow: (start: string, end: string) =>
      and(gte(adjustments.refundedAt, start), lte(adjustments.refundedAt, end), connectionFilters),
  };
}
