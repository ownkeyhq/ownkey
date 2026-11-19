import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { matchQueue, payments, refunds } from "../db/schema";
import type { OpContext } from "./context";
import { findCustomer } from "./customers";
import { defineOp, Refusal } from "./registry";
import { id, timestamps } from "./shared";

const refundOut = z.object({
  id: z.string(),
  payment_id: z.string(),
  connection_id: z.string(),
  external_refund_id: z.string(),
  kind: z.enum(["refund", "chargeback"]),
  amount: z.int(),
  currency: z.string(),
  refunded_at: z.string(),
  ...timestamps,
});

const paymentOut = z.object({
  id: z.string(),
  customer_id: z.string().nullable(),
  license_id: z.string().nullable(),
  connection_id: z.string(),
  external_payment_id: z.string(),
  external_subscription_id: z.string().nullable(),
  external_order_id: z.string().nullable(),
  kind: z.enum(["new", "renewal", "upgrade"]),
  amount: z.int().describe("before tax, in minor units"),
  currency: z.string(),
  paid_at: z.string(),
  imported_at: z.string().nullable(),
  refunds: z.array(refundOut),
  ...timestamps,
});

const matchOut = z.object({
  id: z.string(),
  connection_id: z.string(),
  external_subscription_id: z.string(),
  payload: z.unknown(),
  reason: z.string(),
  candidates: z.array(z.string()).describe("ids of licenses that could be the match"),
  resolved_license_id: z.string().nullable(),
  resolved_at: z.string().nullable(),
  ...timestamps,
});

const {
  taxAmount,
  feeAmount,
  netAmount,
  taxBehavior: _paymentTaxBehavior,
  ...paymentColumns
} = getTableColumns(payments);
const paymentMoneyColumns = { ...paymentColumns, taxAmount, feeAmount, netAmount };
const paymentMoneyOut = z.object({
  payments: z.array(
    paymentOut.extend({
      tax_amount: z.int().nullable(),
      fee_amount: z.int().nullable(),
      net_amount: z.int().nullable(),
    }),
  ),
});
type PaymentRow = Pick<typeof payments.$inferSelect, keyof typeof paymentColumns> &
  Partial<Pick<typeof payments.$inferSelect, "taxAmount" | "feeAmount" | "netAmount">>;
const {
  taxAmount: _refundTax,
  feeAmount: _refundFee,
  netAmount: _refundNet,
  taxBehavior: _refundTaxBehavior,
  ...refundColumns
} = getTableColumns(refunds);

function toRefund(
  row: Pick<typeof refunds.$inferSelect, keyof typeof refundColumns>,
): z.input<typeof refundOut> {
  return {
    id: row.id,
    payment_id: row.paymentId,
    connection_id: row.connectionId,
    external_refund_id: row.externalRefundId,
    kind: row.kind,
    amount: row.amount,
    currency: row.currency,
    refunded_at: row.refundedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

async function listCustomerPayments(
  ctx: OpContext,
  customerId: string,
  includeMoney = false,
): Promise<z.output<typeof paymentMoneyOut>> {
  const customer = await findCustomer(ctx, customerId);
  const mine = and(eq(payments.sellerId, ctx.auth.sellerId), eq(payments.customerId, customer.id));
  const [rows, refundRows] = await Promise.all([
    (includeMoney
      ? ctx.db.select(paymentMoneyColumns).from(payments)
      : ctx.db.select(paymentColumns).from(payments)
    )
      .where(mine)
      .orderBy(desc(payments.paidAt), desc(payments.id)),
    ctx.db
      .select(refundColumns)
      .from(refunds)
      .where(
        and(
          eq(refunds.sellerId, ctx.auth.sellerId),
          inArray(refunds.paymentId, ctx.db.select({ id: payments.id }).from(payments).where(mine)),
        ),
      )
      .orderBy(asc(refunds.refundedAt), asc(refunds.id)),
  ]);
  const byPayment = new Map<string, z.input<typeof refundOut>[]>();
  for (const r of refundRows) {
    byPayment.set(r.paymentId, [...(byPayment.get(r.paymentId) ?? []), toRefund(r)]);
  }
  return {
    payments: rows.map((p: PaymentRow) => ({
      id: p.id,
      customer_id: p.customerId,
      license_id: p.licenseId,
      connection_id: p.connectionId,
      external_payment_id: p.externalPaymentId,
      external_subscription_id: p.externalSubscriptionId,
      external_order_id: p.externalOrderId,
      kind: p.kind,
      amount: p.amount,
      currency: p.currency,
      tax_amount: p.taxAmount ?? null,
      fee_amount: p.feeAmount ?? null,
      net_amount: p.netAmount ?? null,
      paid_at: p.paidAt,
      imported_at: p.importedAt,
      refunds: byPayment.get(p.id) ?? [],
      created_at: p.createdAt,
      updated_at: p.updatedAt,
    })),
  };
}

export const dashboardPaymentOps = [
  defineOp({
    name: "payments.listByCustomerWithMoney",
    summary: "List a customer's payments and their recorded tax, fee, and net amounts.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: paymentMoneyOut,
    http: { method: "POST", path: "/app/ops/payments.listByCustomerWithMoney" },
    handler: (ctx, input) => listCustomerPayments(ctx, input.customer, true),
  }),
];

export const paymentOps = [
  defineOp({
    name: "payments.listByCustomer",
    summary: "List a customer's payments, newest first, each with its refunds.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: z.object({ payments: z.array(paymentOut) }),
    http: { method: "GET", path: "/v1/customers/{customer}/payments" },
    handler: (ctx, input) => listCustomerPayments(ctx, input.customer),
  }),
  defineOp({
    name: "payments.listRefunds",
    summary: "List the refunds and chargebacks of one payment, oldest first.",
    scope: "read",
    input: z.object({ payment: id("payment") }),
    output: z.object({ refunds: z.array(refundOut) }),
    http: { method: "GET", path: "/v1/payments/{payment}/refunds" },
    handler: async (ctx, input) => {
      const [payment] = await ctx.db
        .select({ id: payments.id })
        .from(payments)
        .where(and(eq(payments.sellerId, ctx.auth.sellerId), eq(payments.id, input.payment)))
        .limit(1);
      if (!payment) throw new Refusal("not_found", `No payment "${input.payment}"`, 404);
      const rows = await ctx.db
        .select(refundColumns)
        .from(refunds)
        .where(and(eq(refunds.sellerId, ctx.auth.sellerId), eq(refunds.paymentId, payment.id)))
        .orderBy(asc(refunds.refundedAt), asc(refunds.id));
      return { refunds: rows.map(toRefund) };
    },
  }),
  defineOp({
    name: "matchQueue.list",
    summary:
      "List provider subscriptions that could not be matched to a license, newest first. By default only the unresolved ones.",
    scope: "read",
    input: z.object({ resolved: z.boolean().default(false) }),
    output: z.object({ items: z.array(matchOut) }),
    http: { method: "GET", path: "/v1/match-queue" },
    handler: async (ctx, input) => {
      const rows = await ctx.db
        .select()
        .from(matchQueue)
        .where(
          and(
            eq(matchQueue.sellerId, ctx.auth.sellerId),
            input.resolved ? isNotNull(matchQueue.resolvedAt) : isNull(matchQueue.resolvedAt),
          ),
        )
        .orderBy(desc(matchQueue.createdAt), desc(matchQueue.id))
        .limit(200);
      return {
        items: rows.map((m) => ({
          id: m.id,
          connection_id: m.connectionId,
          external_subscription_id: m.externalSubscriptionId,
          payload: m.payload,
          reason: m.reason,
          candidates: m.candidates,
          resolved_license_id: m.resolvedLicenseId,
          resolved_at: m.resolvedAt,
          created_at: m.createdAt,
          updated_at: m.updatedAt,
        })),
      };
    },
  }),
];
