import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { connections, customers, matchQueue, payments, refunds } from "../db/schema";
import type { OpContext } from "./context";
import { findCustomer } from "./customers";
import { defineOp, Refusal } from "./registry";
import { chunks, id, isoTime, timestamps } from "./shared";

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
const paymentWithMoneyOut = paymentOut.extend({
  tax_amount: z.int().nullable(),
  fee_amount: z.int().nullable(),
  net_amount: z.int().nullable(),
});
const paymentMoneyOut = z.object({ payments: z.array(paymentWithMoneyOut) });
const sellerPaymentOut = paymentWithMoneyOut.extend({
  provider: z.string(),
  customer_email: z.string().nullable(),
  customer_name: z.string().nullable(),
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

function groupRefunds(rows: Parameters<typeof toRefund>[0][]) {
  const byPayment = new Map<string, z.input<typeof refundOut>[]>();
  for (const row of rows) {
    const list = byPayment.get(row.paymentId);
    if (list) list.push(toRefund(row));
    else byPayment.set(row.paymentId, [toRefund(row)]);
  }
  return byPayment;
}

function toPayment(p: PaymentRow, paymentRefunds: z.input<typeof refundOut>[]) {
  return {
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
    refunds: paymentRefunds,
    created_at: p.createdAt,
    updated_at: p.updatedAt,
  };
}

async function sellerPayments(ctx: OpContext, limit: number, filters: (SQL | undefined)[]) {
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const rows = await db
    .select({
      ...paymentMoneyColumns,
      provider: connections.provider,
      customer_email: customers.email,
      customer_name: customers.name,
    })
    .from(payments)
    .innerJoin(
      connections,
      and(eq(connections.id, payments.connectionId), eq(connections.sellerId, sellerId)),
    )
    .leftJoin(
      customers,
      and(eq(customers.id, payments.customerId), eq(customers.sellerId, sellerId)),
    )
    .where(and(eq(payments.sellerId, sellerId), ...filters))
    .orderBy(desc(payments.paidAt), desc(payments.id))
    .limit(limit);
  const refundRows = await Promise.all(
    chunks(
      rows.map((p) => p.id),
      1,
    ).map((ids) =>
      db
        .select(refundColumns)
        .from(refunds)
        .where(and(eq(refunds.sellerId, sellerId), inArray(refunds.paymentId, ids)))
        .orderBy(asc(refunds.refundedAt), asc(refunds.id)),
    ),
  );
  const byPayment = groupRefunds(refundRows.flat());
  return rows.map(({ provider, customer_email, customer_name, ...p }) => ({
    ...toPayment(p, byPayment.get(p.id) ?? []),
    provider,
    customer_email,
    customer_name,
  }));
}

function paidAtBoundary(time: string) {
  const fraction = time.split(".")[1]?.slice(0, -1) ?? "";
  return new Date(Date.parse(time) + (/[1-9]/.test(fraction.slice(3)) ? 1 : 0)).toISOString();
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
  const byPayment = groupRefunds(refundRows);
  return {
    payments: rows.map((p) => toPayment(p, byPayment.get(p.id) ?? [])),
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
    name: "payments.list",
    summary: "List the seller's payments, newest first, with money amounts and refunds.",
    scope: "read",
    input: z.object({
      brand: id("brand").optional(),
      provider: z.enum(["lemonsqueezy", "polar", "paddle_classic", "edd"]).optional(),
      from: isoTime.optional().describe("Include payments on or after this time."),
      to: isoTime.optional().describe("Include payments before this time."),
      before: id("payment").optional(),
      limit: z.int().min(1).max(200).default(50),
    }),
    output: z.object({ payments: z.array(sellerPaymentOut) }),
    http: { method: "GET", path: "/v1/payments" },
    handler: async (ctx, input) => ({
      payments: await sellerPayments(ctx, input.limit, [
        input.brand === undefined ? undefined : eq(connections.brandId, input.brand),
        input.provider === undefined ? undefined : eq(connections.provider, input.provider),
        input.from === undefined ? undefined : gte(payments.paidAt, paidAtBoundary(input.from)),
        input.to === undefined ? undefined : lt(payments.paidAt, paidAtBoundary(input.to)),
        input.before === undefined
          ? undefined
          : sql`(${payments.paidAt}, ${payments.id}) < (SELECT p.paid_at, p.id FROM payments p WHERE p.seller_id = ${ctx.auth.sellerId} AND p.id = ${input.before})`,
      ]),
    }),
  }),
  defineOp({
    name: "payments.get",
    summary: "Get one payment with its money amounts and refunds.",
    scope: "read",
    input: z.object({ payment: id("payment") }),
    output: sellerPaymentOut,
    http: { method: "GET", path: "/v1/payments/{payment}" },
    handler: async (ctx, input) => {
      const [payment] = await sellerPayments(ctx, 1, [eq(payments.id, input.payment)]);
      if (!payment) throw new Refusal("not_found", `No payment "${input.payment}"`, 404);
      return payment;
    },
  }),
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
