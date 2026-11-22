import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { type Renewability, subscriptionRenewability } from "../billing/checkouts";
import {
  connectionColumns,
  connections,
  licenses,
  matchQueue,
  payments,
  providerEvents,
  refunds,
  subscriptions,
} from "../db/schema";
import { statement } from "../licenses/ledger";
import { log } from "../log";
import {
  parsePolarWebhook,
  polarSubscription,
  subscriptionLinkRecords,
  subscriptionRecords,
} from "../providers/polar/events";
import { afterPolarOrder } from "../providers/polar/follow-up";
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

const migrationPayload = z.object({ provider: z.string(), provider_subscription_id: z.string() });

const subscriptionConflicts: Partial<Record<NonNullable<Renewability["reason"]>, string>> = {
  subscription_active:
    "This license already has a subscription that will charge again. Cancel it first or pick another license",
  past_due:
    "The provider is still retrying a payment on this license. Settle that subscription first or pick another license",
  subscription_paused:
    "A paused subscription on this license can still resume. Cancel it first or pick another license",
};

function toMatch(row: typeof matchQueue.$inferSelect): z.output<typeof matchOut> {
  return {
    id: row.id,
    connection_id: row.connectionId,
    external_subscription_id: row.externalSubscriptionId,
    payload: row.payload,
    reason: row.reason,
    candidates: row.candidates,
    resolved_license_id: row.resolvedLicenseId,
    resolved_at: row.resolvedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function normalizeProvider(provider: string): string {
  return provider.toLowerCase().replace(/[^a-z]/g, "");
}

async function finishMatch(ctx: OpContext, row: typeof matchQueue.$inferSelect, license: string) {
  const payment = await ctx.db
    .select({ orderId: payments.externalPaymentId, connection: connectionColumns })
    .from(payments)
    .innerJoin(connections, eq(connections.id, payments.connectionId))
    .where(
      and(
        eq(connections.sellerId, ctx.auth.sellerId),
        eq(payments.sellerId, ctx.auth.sellerId),
        eq(payments.connectionId, row.connectionId),
        eq(payments.externalSubscriptionId, row.externalSubscriptionId),
        eq(payments.licenseId, license),
      ),
    )
    .orderBy(desc(payments.paidAt), desc(payments.id))
    .get();
  if (payment) {
    await afterPolarOrder(ctx, payment.connection, {
      orderId: payment.orderId,
      subscriptionId: row.externalSubscriptionId,
    });
  }
}

async function resolveMatch(ctx: OpContext, { item, license }: { item: string; license: string }) {
  const sellerId = ctx.auth.sellerId;
  const matchKey = and(eq(matchQueue.sellerId, sellerId), eq(matchQueue.id, item));
  const readItem = () => ctx.db.select().from(matchQueue).where(matchKey).get();
  const row = await readItem();
  if (!row) throw new Refusal("not_found", `No match item "${item}"`, 404);

  const resolvedElsewhere = "This subscription is already linked to another license";
  if (row.resolvedAt !== null) {
    if (row.resolvedLicenseId === license) return toMatch(row);
    throw new Refusal("conflict", resolvedElsewhere, 409);
  }

  const selectedLicense = await ctx.db
    .select({ id: licenses.id })
    .from(licenses)
    .where(and(eq(licenses.sellerId, sellerId), eq(licenses.id, license)))
    .get();
  if (!selectedLicense) throw new Refusal("not_found", `No license "${license}"`, 404);

  const { connectionId, externalSubscriptionId } = row;
  const subscriptionKey = sql`${subscriptions.connectionId} = ${connectionId} AND ${subscriptions.externalSubscriptionId} = ${externalSubscriptionId}`;
  const existing = await ctx.db
    .select({ licenseId: subscriptions.licenseId })
    .from(subscriptions)
    .where(subscriptionKey)
    .get();
  const renewsElsewhere = "This subscription already renews another license";
  if (existing?.licenseId != null && existing.licenseId !== license) {
    throw new Refusal("conflict", renewsElsewhere, 409);
  }

  const payload = migrationPayload.safeParse(row.payload);
  const oldSubscriptions = payload.success
    ? await ctx.db
        .select({ id: subscriptions.id, provider: connections.provider })
        .from(subscriptions)
        .innerJoin(connections, eq(connections.id, subscriptions.connectionId))
        .where(
          and(
            eq(subscriptions.sellerId, sellerId),
            eq(subscriptions.licenseId, license),
            eq(subscriptions.externalSubscriptionId, payload.data.provider_subscription_id),
            sql`NOT (${subscriptionKey})`,
          ),
        )
        .orderBy(asc(subscriptions.id))
    : [];
  const old = payload.success
    ? oldSubscriptions.find(
        (sub) => normalizeProvider(sub.provider) === normalizeProvider(payload.data.provider),
      )
    : undefined;

  const otherSubscriptions = and(
    eq(subscriptions.sellerId, sellerId),
    eq(subscriptions.licenseId, license),
    sql`NOT (${subscriptionKey})`,
    sql`${subscriptions.id} IS NOT ${old?.id ?? null}`,
  );
  const connectionOfSubscription = eq(connections.id, subscriptions.connectionId);
  const snapshotRow = sql<string>`json_array(${subscriptions.id}, ${subscriptions.updatedAt},
    ${subscriptions.status}, ${subscriptions.cancelAtPeriodEnd}, ${subscriptions.currentPeriodEnd},
    ${subscriptions.paymentMethod}, ${connections.provider}, ${connections.closesAt}, ${connections.state})`;
  const others = await ctx.db
    .select({
      status: subscriptions.status,
      cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
      paymentMethod: sql<
        string | null
      >`CASE WHEN ${connections.state} = 'closed' THEN ${subscriptions.paymentMethod} END`,
      provider: connections.provider,
      closesAt: connections.closesAt,
      state: connections.state,
      snapshot: snapshotRow,
    })
    .from(subscriptions)
    .innerJoin(connections, connectionOfSubscription)
    .where(otherSubscriptions)
    .orderBy(asc(subscriptions.id));
  const checkedAt = ctx.now();
  const { reason } = subscriptionRenewability(others, checkedAt);
  const message = reason === null ? undefined : subscriptionConflicts[reason];
  if (message) throw new Refusal("conflict", message, 409);

  const currentSnapshot = ctx.db
    .select({
      snapshot: sql`coalesce(group_concat(${snapshotRow} ORDER BY ${subscriptions.id}), '')`,
    })
    .from(subscriptions)
    .innerJoin(connections, connectionOfSubscription)
    .where(otherSubscriptions);
  const snapshotMatches = sql`(${currentSnapshot}) = ${others.map((sub) => sub.snapshot).join(",")}`;
  const renewsAnotherLicense = sql`EXISTS (SELECT 1 FROM subscriptions
    WHERE ${subscriptionKey} AND license_id <> ${license})`;
  const now = checkedAt.toISOString();
  const scope = { d1: ctx.d1, sellerId, connectionId, now };
  const won = sql`EXISTS (SELECT 1 FROM match_queue WHERE ${matchKey}
    AND resolved_license_id = ${license} AND resolved_at = ${now}) AND ${snapshotMatches}`;
  const targetLicense = sql`${license}`;
  let linkRecords: ReturnType<typeof subscriptionRecords>;
  if (existing) {
    linkRecords = subscriptionLinkRecords(scope, externalSubscriptionId, targetLicense, won);
  } else {
    const stored = await ctx.db
      .select({ body: providerEvents.body })
      .from(providerEvents)
      .where(
        and(
          eq(providerEvents.sellerId, sellerId),
          eq(providerEvents.connectionId, connectionId),
          eq(providerEvents.type, "subscription.migrated"),
          isNotNull(providerEvents.body),
          sql`CASE WHEN json_valid(${providerEvents.body}) THEN json_extract(${providerEvents.body}, '$.data.id') END = ${externalSubscriptionId}`,
        ),
      )
      .orderBy(desc(providerEvents.receivedAt), desc(providerEvents.id))
      .get();
    const event = stored?.body ? parsePolarWebhook(stored.body) : null;
    const sub = polarSubscription.safeParse(event?.data);
    if (event?.type !== "subscription.migrated" || !sub.success) {
      throw new Refusal(
        "conflict",
        "Ownkey has no copy of this subscription yet. It can be linked after the provider sends its next update for it",
        409,
      );
    }
    linkRecords = subscriptionRecords(scope, sub.data, targetLicense, won);
  }

  const [updated] = await ctx.d1.batch([
    statement(
      ctx.d1,
      sql`UPDATE match_queue SET resolved_license_id = ${license}, resolved_at = ${now}, updated_at = ${now}
        WHERE ${matchKey} AND resolved_at IS NULL AND NOT ${renewsAnotherLicense} AND ${snapshotMatches}`,
    ),
    ...linkRecords,
    ...(old
      ? [
          statement(
            ctx.d1,
            sql`UPDATE subscriptions SET migrated_from_id = ${old.id}, updated_at = ${now}
          WHERE ${subscriptionKey} AND migrated_from_id IS NULL AND ${won}`,
          ),
        ]
      : []),
  ]);

  const resolved = await readItem();
  if (resolved?.resolvedAt === null) {
    const { moved } = await ctx.db.get<{ moved: number }>(
      sql`SELECT ${renewsAnotherLicense} AS moved`,
    );
    throw new Refusal(
      "conflict",
      moved ? renewsElsewhere : "This license changed while linking. Try again",
      409,
    );
  }
  if (resolved?.resolvedLicenseId === license) {
    if (updated?.meta.changes === 1) {
      try {
        await finishMatch(ctx, resolved, license);
      } catch (error) {
        log("error", "match follow-up failed", { connectionId, itemId: item, error });
      }
    }
    return toMatch(resolved);
  }
  throw new Refusal("conflict", resolvedElsewhere, 409);
}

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
      return { items: rows.map(toMatch) };
    },
  }),
  defineOp({
    name: "matchQueue.resolve",
    summary:
      "Link a match queue item's provider subscription to any license of the seller and mark the item resolved. Candidates are only suggestions. Repeating the same call returns the same item.",
    scope: "admin",
    input: z.object({ item: id("match item"), license: id("license") }),
    output: matchOut,
    http: { method: "POST", path: "/v1/match-queue/{item}/resolve" },
    handler: resolveMatch,
  }),
];
