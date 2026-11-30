import { and, eq, gte, inArray, lte, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { connections, historicalPaddleAdjustments, payments, refunds } from "../db/schema";
import { hasPaymentMoneyColumns } from "../licenses/ledger";
import { hasHistoricalPaddleAdjustments } from "../providers/paddle-classic/history";
import type { OpContext } from "./context";

export const reportBasis = z.enum(["sales", "net", "revenue"]);
export type ReportBasis = z.infer<typeof reportBasis>;

function rollup(value: SQL, confirmed: SQL = value) {
  return {
    amount: sql<number>`coalesce(sum(${value}), 0)`,
    known: sql<number>`count(${confirmed})`,
    missing: sql<number>`count(*) - count(${confirmed})`,
  };
}

export async function revenueScope(
  { db, d1, auth: { sellerId } }: OpContext,
  brand?: string,
  provider?: string,
  basis: ReportBasis | "legacy" = "net",
) {
  const net = basis === "net";
  const provisional = basis === "revenue";
  const [money, archived] = await Promise.all([
    (net || provisional) && hasPaymentMoneyColumns(d1),
    basis !== "legacy" && hasHistoricalPaddleAdjustments(d1),
  ]);
  const noAmount = sql<number | null>`NULL`;
  const recordedPayment = sql`${payments.amount}`;
  const netPayment = money ? sql`${payments.netAmount}` : noAmount;
  const paymentAmount = net
    ? netPayment
    : provisional && money
      ? sql`coalesce(${netPayment}, ${recordedPayment})`
      : recordedPayment;
  const paymentConfirmed = provisional ? netPayment : paymentAmount;
  const netRefund = money ? sql`${refunds.netAmount}` : noAmount;
  let refundAmount = sql`${refunds.amount}`;
  if (net) {
    refundAmount = netRefund;
  } else if (archived) {
    refundAmount = sql`coalesce((
      SELECT min(refunds.amount, max(0, p.amount - sum(h.amount) - coalesce((
        SELECT sum(older.amount)
        FROM refunds older INDEXED BY refunds_payment_idx
        WHERE older.payment_id = refunds.payment_id AND older.seller_id = refunds.seller_id
          AND (older.refunded_at, older.id) < (refunds.refunded_at, refunds.id)
      ), 0)))
      FROM historical_paddle_adjustments h
      JOIN payments p ON p.id = h.payment_id AND p.seller_id = h.seller_id
      WHERE h.payment_id = refunds.payment_id AND h.seller_id = refunds.seller_id
      GROUP BY p.id
    ), refunds.amount)`;
  }
  if (provisional && money) refundAmount = sql`coalesce(${netRefund}, ${refundAmount})`;
  const archiveAmount = net ? noAmount : sql`${historicalPaddleAdjustments.amount}`;
  const adjustmentRows = (paymentId?: SQL) => {
    const live = db
      .select({
        paymentId: refunds.paymentId,
        connectionId: refunds.connectionId,
        currency: refunds.currency,
        refundedAt: refunds.refundedAt,
        debit: refundAmount.as("debit"),
        confirmed: (provisional ? netRefund : refundAmount).as("confirmed"),
      })
      .from(refunds)
      .where(and(eq(refunds.sellerId, sellerId), paymentId && eq(refunds.paymentId, paymentId)));
    if (!archived) return live;
    return live.unionAll(
      db
        .select({
          paymentId: historicalPaddleAdjustments.paymentId,
          connectionId: historicalPaddleAdjustments.connectionId,
          currency: historicalPaddleAdjustments.currency,
          refundedAt: historicalPaddleAdjustments.refundedAt,
          debit: archiveAmount.as("debit"),
          confirmed: (provisional ? noAmount : archiveAmount).as("confirmed"),
        })
        .from(historicalPaddleAdjustments)
        .where(
          and(
            eq(historicalPaddleAdjustments.sellerId, sellerId),
            paymentId
              ? eq(historicalPaddleAdjustments.paymentId, paymentId)
              : inArray(
                  historicalPaddleAdjustments.connectionId,
                  db
                    .select({ id: connections.id })
                    .from(connections)
                    .where(eq(connections.sellerId, sellerId)),
                ),
          ),
        ),
    );
  };
  const adjustments = db.$with("revenue_debits").as(adjustmentRows());
  const connectionFilters = and(
    brand === undefined ? undefined : eq(connections.brandId, brand),
    provider === undefined ? undefined : eq(connections.provider, provider),
  );
  const adjustmentFilters =
    basis !== "legacy" && (brand !== undefined || provider !== undefined)
      ? sql`EXISTS (
        SELECT 1 FROM payments sale JOIN connections sale_connection
          ON sale_connection.id = sale.connection_id AND sale_connection.seller_id = sale.seller_id
        WHERE sale.id = ${adjustments.paymentId} AND sale.seller_id = ${sellerId}
          ${brand === undefined ? sql.empty() : sql`AND sale_connection.brand_id = ${brand}`}
          ${provider === undefined ? sql.empty() : sql`AND sale_connection.provider = ${provider}`}
      )`
      : connectionFilters;
  return {
    adjustmentRows,
    adjustments,
    paymentAmount,
    paymentConfirmed,
    paymentTotals: rollup(paymentAmount, paymentConfirmed),
    refundTotals: rollup(sql`-${adjustments.debit}`, sql`${adjustments.confirmed}`),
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
      and(gte(adjustments.refundedAt, start), lte(adjustments.refundedAt, end), adjustmentFilters),
  };
}
