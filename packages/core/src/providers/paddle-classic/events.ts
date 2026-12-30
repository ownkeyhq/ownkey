import { and, eq, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { trialEventLimit } from "../../billing/trial-limits";
import { type ConnectionRow, checkouts, plans, providerPrices } from "../../db/schema";
import { cancellationNotice } from "../../emails/reminders";
import { newId } from "../../ids";
import {
  hasPaymentMoneyColumns,
  hasPaymentReceiptColumn,
  importedPaymentCutoff,
  insertPayment,
  type Statement,
  settle,
  statement,
} from "../../licenses/ledger";
import {
  graceInvoiceFloor,
  graceSnapshotColumns,
  graceSnapshotWrite,
} from "../../licenses/subscription-grace";
import {
  noticesReady,
  paymentNotice,
  refundNotice,
  subscriptionNotices,
} from "../../notifications/notices";
import type { OpContext } from "../../ops/context";
import { countryCode, fillCustomerCountry } from "../customer-country";
import { eddAmountBeforeTax, eddUtcDate } from "../edd/values";
import { PermanentError, planChangeRecords } from "../plan-changes";
import type { OrderFollowUp } from "../polar/events";
import { optionalReceiptUrl } from "../receipt-url";
import { hasHistoricalPaddleAdjustments } from "./history";
import {
  confirmedRenewalRef,
  hasOneOffOrder,
  initialOrderRef,
  oneOffOrderRef,
  oneOffReceiptRef,
  renewalOrderRef,
  renewalPaymentRef,
} from "./refs";

export const classicOrderId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const classicOneOffOrderId = z.string().regex(/^[1-9][0-9]{0,79}$/);
export const classicSubscriptionId = z.string().regex(/^[1-9][0-9]{0,19}$/);

const common = {
  alert_id: classicSubscriptionId,
  event_time: z.string().max(40),
};
const subscription = {
  ...common,
  subscription_id: classicSubscriptionId,
  status: z.enum(["active", "trialing", "past_due", "paused", "deleted"]),
  next_bill_date: z.string().max(10).optional(),
};
const decimal = z.string().regex(/^[0-9]{1,19}(\.[0-9]{1,9})?$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const order = { order_id: classicOrderId, currency };
const subscriptionPayment = {
  ...order,
  initial_payment: z.enum(["0", "1"]),
  subscription_payment_id: classicSubscriptionId,
};
const passthrough = z
  .string()
  .max(1000)
  .optional()
  .catch(undefined)
  .transform((value) => checkoutIdOf(value) ?? undefined);
const ownkeyCheckoutId = z.string().regex(/^chk_[0-9a-hjkmnp-tv-z]{20}$/);
const ownkeyCheckout = z.object({ ownkey_checkout_id: ownkeyCheckoutId });
const refund = {
  refund_type: z.enum(["full", "vat", "partial"]),
  gross_refund: decimal,
  tax_refund: decimal,
};
const alert = z.discriminatedUnion("alert_name", [
  z.object({
    ...subscription,
    alert_name: z.enum(["subscription_created", "subscription_payment_failed"]),
    subscription_plan_id: classicSubscriptionId.optional().catch(undefined),
    passthrough,
  }),
  z.object({
    ...subscription,
    alert_name: z.literal("subscription_updated"),
    old_subscription_plan_id: classicSubscriptionId.optional().catch(undefined),
    subscription_plan_id: classicSubscriptionId.optional().catch(undefined),
  }),
  z.object({
    ...subscription,
    alert_name: z.literal("subscription_cancelled"),
    cancellation_effective_date: z.string().max(10),
  }),
  z.object({
    ...subscription,
    ...subscriptionPayment,
    alert_name: z.literal("subscription_payment_succeeded"),
    subscription_plan_id: classicSubscriptionId.optional().catch(undefined),
    passthrough,
    sale_gross: decimal,
    payment_tax: decimal,
    fee: decimal.optional(),
    earnings: decimal.optional(),
    payment_method: z.string().min(1).max(40).optional().catch(undefined),
    country: countryCode,
    receipt_url: optionalReceiptUrl,
  }),
  z.object({
    ...common,
    ...subscriptionPayment,
    ...refund,
    subscription_id: classicSubscriptionId,
    alert_name: z.literal("subscription_payment_refunded"),
  }),
  z.object({ ...common, ...order, ...refund, alert_name: z.literal("payment_refunded") }),
  z.object({ ...common, ...order, alert_name: z.literal("payment_dispute_created") }),
]);
type ClassicAlert = z.output<typeof alert>;
type Adjustment = Extract<
  ClassicAlert,
  { alert_name: "subscription_payment_refunded" | "payment_refunded" | "payment_dispute_created" }
>;

export function parsePaddleClassicAlert(value: unknown) {
  const parsed = alert.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const classicAlertEnvelope = z.object({
  ...common,
  alert_name: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/),
});

export function isUnrelatedPaddleClassicAlert(value: unknown) {
  const parsed = classicAlertEnvelope.safeParse(value);
  if (!parsed.success) return false;
  const name = parsed.data.alert_name;
  return !alert.options.some((option) => option.shape.alert_name.safeParse(name).success);
}

const oneOffSuccessAlert = z.object({
  ...common,
  alert_name: z.literal("payment_succeeded"),
  order_id: classicOneOffOrderId,
  currency,
  country: countryCode,
  receipt_url: optionalReceiptUrl,
});

/** False when a trial seller has no room for a receipt that is not stored yet. */
export async function savePaddleClassicOneOffReceipt(
  d1: D1Database,
  { sellerId, id: connectionId, mode }: ConnectionRow,
  fields: unknown,
  raw: string,
) {
  if (mode !== "live") return true;
  const parsed = oneOffSuccessAlert.safeParse(fields);
  if (!parsed.success) return true;
  const event = parsed.data;
  const at = new Date();
  const now = at.toISOString();
  const binding = sql`SELECT target_id FROM external_refs
    WHERE seller_id = ${sellerId} AND connection_id = ${connectionId}
      AND kind = ${oneOffOrderRef} AND external_id = ${event.order_id}`;
  const payment = sql`seller_id = ${sellerId} AND currency = ${event.currency} AND id = (${binding})`;
  const statements = fillCustomerCountry(
    { d1, sellerId, now },
    sql`(SELECT customer_id FROM payments WHERE ${payment})`,
    event.country,
  );
  const keepsReceipt = event.receipt_url !== undefined && (await hasPaymentReceiptColumn(d1));
  const limit = keepsReceipt ? await trialEventLimit(d1, sellerId, raw, at) : null;
  if (keepsReceipt) {
    const id = newId("xrf");
    statements.push(
      statement(
        d1,
        sql`INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, note, created_at, updated_at)
        SELECT ${id}, ${sellerId}, ${connectionId}, ${oneOffReceiptRef}, ${event.order_id},
          ${JSON.stringify({ currency: event.currency, url: event.receipt_url })}, ${now}, ${now}
        WHERE NOT EXISTS (${binding}) AND ${limit?.fits ?? sql`1`}
        ON CONFLICT (connection_id, kind, external_id) DO NOTHING`,
      ),
      ...(limit ? [limit.take(sql`EXISTS (SELECT 1 FROM external_refs WHERE id = ${id})`)] : []),
      statement(
        d1,
        sql`UPDATE payments SET receipt_url = ${event.receipt_url}
        WHERE ${payment} AND receipt_url IS NULL`,
      ),
    );
  }
  if (statements.length) await d1.batch(statements);
  if (limit === null) return true;
  const stored = sql`SELECT EXISTS (${binding}) OR EXISTS (SELECT 1 FROM external_refs
    WHERE connection_id = ${connectionId} AND kind = ${oneOffReceiptRef}
      AND external_id = ${event.order_id}) AS stored`;
  return (await statement(d1, stored).first("stored")) === 1;
}

function minor(total: string, tax: string, currency: string) {
  return eddAmountBeforeTax(total, tax, currency)?.amount ?? null;
}

function alertTime(value: string) {
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) {
    return eddUtcDate(value.slice(0, -1).replace("T", " "));
  }
  return eddUtcDate(value);
}

function checkoutIdOf(value: string | undefined) {
  if (value === undefined) return null;
  if (ownkeyCheckoutId.safeParse(value).success) return value;
  try {
    return ownkeyCheckout.safeParse(JSON.parse(value)).data?.ownkey_checkout_id ?? null;
  } catch {
    return null;
  }
}

export function classicPassthrough(checkoutId: string) {
  return JSON.stringify({ ownkey_checkout_id: checkoutId });
}

export function dateAtMidnight(value: string) {
  const date = eddUtcDate(`${value} 00:00:00`);
  if (!date) throw new PermanentError("Invalid Paddle Classic billing date");
  return date;
}

async function applyAdjustment(
  { d1 }: OpContext,
  { sellerId, id: connectionId }: ConnectionRow,
  event: Adjustment,
  time: string,
  now: string,
) {
  const subscriptionRefund = event.alert_name === "subscription_payment_refunded";
  const chargeback = event.alert_name === "payment_dispute_created";
  const paymentFilter = subscriptionRefund
    ? sql`p.external_order_id = ${event.order_id} AND p.external_subscription_id = ${event.subscription_id}
        AND p.external_payment_id = ${event.initial_payment === "1" ? event.order_id : event.subscription_payment_id}`
    : sql`p.external_order_id = ${event.order_id}`;
  const orderKind =
    subscriptionRefund && event.initial_payment === "1"
      ? sql`r.kind = ${initialOrderRef}`
      : sql`r.kind IN (${renewalOrderRef}${subscriptionRefund ? sql`` : sql`, ${initialOrderRef}`})`;
  const subscriptionFilter = subscriptionRefund
    ? sql`AND s.external_subscription_id = ${event.subscription_id}
        AND (${event.initial_payment} = '1' OR EXISTS (
          SELECT 1 FROM external_refs x WHERE x.connection_id = r.connection_id
            AND x.kind = ${renewalPaymentRef} AND x.external_id = ${event.subscription_payment_id}
            AND x.target_id = p.id
        ))`
    : sql``;
  const oneOffPayment =
    !subscriptionRefund && classicOneOffOrderId.safeParse(event.order_id).success
      ? sql`UNION
        SELECT p.id, p.license_id AS licenseId, p.amount, p.currency
          FROM external_refs r JOIN payments p ON p.id = r.target_id AND p.seller_id = r.seller_id
          WHERE r.seller_id = ${sellerId} AND r.connection_id = ${connectionId}
            AND r.kind = ${oneOffOrderRef} AND r.external_id = ${event.order_id}`
      : sql``;
  const result = await statement(
    d1,
    sql`
    SELECT p.id, p.license_id AS licenseId, p.amount, p.currency
      FROM payments p WHERE p.seller_id = ${sellerId} AND p.connection_id = ${connectionId}
        AND ${paymentFilter}
    UNION
    SELECT p.id, s.license_id AS licenseId, p.amount, p.currency
      FROM external_refs r JOIN payments p ON p.id = r.target_id AND p.seller_id = r.seller_id
      JOIN subscriptions s ON s.connection_id = r.connection_id AND s.license_id = p.license_id
      WHERE r.seller_id = ${sellerId} AND r.connection_id = ${connectionId}
        AND ${orderKind} AND r.external_id = ${event.order_id} ${subscriptionFilter}
    ${oneOffPayment}
    LIMIT 2`,
  ).all<{ id: string; licenseId: string | null; amount: number; currency: string }>();
  const [payment] = result.results;
  if (!payment) throw new Error("Paddle Classic adjustment is waiting for its payment");
  if (result.results.length !== 1 || !payment.licenseId || payment.currency !== event.currency) {
    throw new PermanentError("Paddle Classic adjustment has ambiguous payment evidence");
  }
  const importedOrder = sql`EXISTS (SELECT 1 FROM payments p
    WHERE p.id = ${payment.id} AND p.connection_id = ${connectionId} AND ${time} <= p.imported_at)`;
  const archivedAdjustment = (await hasHistoricalPaddleAdjustments(d1))
    ? sql`EXISTS (SELECT 1 FROM historical_paddle_adjustments h JOIN payments p ON p.id = h.payment_id
        WHERE h.seller_id = ${sellerId} AND h.external_order_id = ${event.order_id}
          AND (h.connection_id <> ${connectionId} OR h.payment_id <> ${payment.id}
            OR ${time} <= p.imported_at))`
    : sql`0`;
  const archivedOrder = sql`(${importedOrder} OR ${archivedAdjustment})`;
  const archived = await statement(d1, sql`SELECT ${archivedOrder} AS matched`).first<number>(
    "matched",
  );
  if (archived) {
    throw new PermanentError("Paddle Classic adjustment needs historical reconciliation");
  }
  const amount =
    chargeback || event.refund_type === "full"
      ? payment.amount
      : minor(event.gross_refund, event.tax_refund, event.currency);
  if (amount === null) throw new PermanentError("Invalid Paddle Classic refund amount");
  const remaining = sql`max(0, (SELECT amount FROM payments WHERE id = ${payment.id}) - coalesce((
    SELECT sum(amount) FROM refunds WHERE payment_id = ${payment.id}
  ), 0))`;
  const adjustmentAllowed = sql`NOT (${archivedOrder})`;
  const statements = [
    statement(
      d1,
      sql`
      INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id, kind,
        amount, currency, refunded_at, created_at, updated_at)
      SELECT ${newId("ref")}, ${sellerId}, ${payment.id}, ${connectionId}, ${event.alert_id},
        ${chargeback ? "chargeback" : "refund"}, min(${amount}, ${remaining}), ${payment.currency},
        ${time}, ${now}, ${now} WHERE ${chargeback || amount > 0} AND ${adjustmentAllowed}
      ON CONFLICT (connection_id, external_refund_id) DO NOTHING`,
    ),
    ...refundNotice({ d1, connectionId, now, notices: await noticesReady(d1) }, event.alert_id),
    ...settle(d1, sql`CASE WHEN ${adjustmentAllowed} THEN ${payment.licenseId} END`, now),
  ];
  return { statements, adjustmentAllowed };
}

type SubscriptionAlert = Exclude<ClassicAlert, Adjustment>;
type CheckoutAlert = Extract<
  ClassicAlert,
  | { alert_name: "subscription_created" | "subscription_payment_failed" }
  | { alert_name: "subscription_payment_succeeded" }
>;

function subscriptionStatus(event: SubscriptionAlert) {
  return event.alert_name === "subscription_cancelled"
    ? "canceled"
    : event.status === "deleted"
      ? "ended"
      : event.status === "paused"
        ? "paused"
        : event.alert_name === "subscription_payment_failed" || event.status === "past_due"
          ? "past_due"
          : "active";
}

async function applyCheckoutAlert(
  ctx: OpContext,
  connection: ConnectionRow,
  event: CheckoutAlert,
  checkoutId: string,
  time: string,
  now: string,
) {
  const { d1 } = ctx;
  const { sellerId, id: connectionId } = connection;
  const [sale] = await ctx.db
    .select({
      checkout: checkouts,
      period: { interval: plans.interval, count: plans.intervalCount },
    })
    .from(checkouts)
    .leftJoin(plans, eq(plans.id, checkouts.planId))
    .where(
      and(
        eq(checkouts.id, checkoutId),
        eq(checkouts.sellerId, sellerId),
        eq(checkouts.connectionId, connectionId),
      ),
    )
    .limit(1);
  if (!sale) throw new Error("Paddle Classic alert is waiting for its checkout");
  const { checkout, period } = sale;
  if (checkout.kind !== "renewal" || checkout.licenseId === null) {
    throw new PermanentError("Paddle Classic alert names a checkout that renews no license");
  }
  // The buyer's browser can open any Paddle plan with this checkout's passthrough.
  const planId = event.subscription_plan_id;
  if (planId !== undefined) {
    const [mapped] = await ctx.db
      .select({ id: providerPrices.id })
      .from(providerPrices)
      .where(
        and(
          eq(providerPrices.connectionId, connectionId),
          eq(providerPrices.kind, "new"),
          eq(providerPrices.planId, checkout.planId),
          eq(providerPrices.externalPriceId, planId),
        ),
      )
      .limit(1);
    if (!mapped) {
      throw new PermanentError(`Paddle Classic plan ${planId} is not the plan of its checkout`);
    }
  }
  const license = sql`(SELECT id FROM licenses WHERE seller_id = ${sellerId} AND id = ${checkout.licenseId})`;
  const paid = event.alert_name === "subscription_payment_succeeded";
  const status = subscriptionStatus(event);
  const periodEnd =
    event.next_bill_date && status !== "paused" ? dateAtMidnight(event.next_bill_date) : null;
  const fresher = sql`(subscriptions.provider_updated_at IS NULL OR subscriptions.provider_updated_at < excluded.provider_updated_at)`;
  const subscription = statement(
    d1,
    sql`
    INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id,
      external_order_id, status, cancel_at_period_end, amount, currency, current_period_end,
      provider_updated_at, created_at, updated_at)
    SELECT ${newId("sub")}, ${sellerId}, ${license}, ${connectionId}, ${event.subscription_id},
      ${paid ? event.order_id : null}, ${status}, 0, ${checkout.amount}, ${checkout.currency},
      ${periodEnd}, ${time}, ${now}, ${now}
    WHERE ${license} IS NOT NULL
    ON CONFLICT (connection_id, external_subscription_id) DO UPDATE SET
      external_order_id = coalesce(subscriptions.external_order_id, excluded.external_order_id),
      status = CASE WHEN ${fresher} THEN excluded.status ELSE subscriptions.status END,
      current_period_end = CASE WHEN ${fresher} THEN coalesce(excluded.current_period_end, subscriptions.current_period_end) ELSE subscriptions.current_period_end END,
      provider_updated_at = CASE WHEN ${fresher} THEN excluded.provider_updated_at ELSE subscriptions.provider_updated_at END,
      updated_at = excluded.updated_at
    WHERE subscriptions.license_id IS excluded.license_id`,
  );
  if (!paid) return { statements: [subscription] };
  const amount = minor(event.sale_gross, event.payment_tax, event.currency);
  if (amount === null) throw new PermanentError("Invalid Paddle Classic payment amount");
  const recorded = sql`EXISTS (SELECT 1 FROM payments WHERE connection_id = ${connectionId}
    AND external_payment_id = ${event.order_id})`;
  const receipt =
    event.receipt_url !== undefined && (await hasPaymentReceiptColumn(d1))
      ? event.receipt_url
      : undefined;
  const statements = [
    subscription,
    statement(
      d1,
      sql`UPDATE licenses SET locked_renewal_amount = ${checkout.amount},
        locked_renewal_currency = ${checkout.currency}, updated_at = ${now}
      WHERE seller_id = ${sellerId} AND id = ${checkout.licenseId}
        AND plan_id = ${checkout.planId} AND NOT ${recorded}`,
    ),
    insertPayment(
      d1,
      {
        id: newId("pay"),
        sellerId,
        connectionId,
        customerId: sql`(SELECT customer_id FROM licenses WHERE seller_id = ${sellerId} AND id = ${checkout.licenseId})`,
        license,
        checkoutId: checkout.id,
        externalPaymentId: event.order_id,
        externalSubscriptionId: event.subscription_id,
        externalOrderId: event.order_id,
        receiptUrl: receipt,
        kind: "renewal",
        amount,
        currency: event.currency,
        money: (await hasPaymentMoneyColumns(d1))
          ? {
              amount,
              currency: event.currency,
              taxAmount: minor(event.payment_tax, "0", event.currency),
              feeAmount: event.fee === undefined ? null : minor(event.fee, "0", event.currency),
              netAmount:
                event.earnings === undefined ? null : minor(event.earnings, "0", event.currency),
              taxBehavior: null,
            }
          : null,
        paidAt: time,
        importedAt: null,
      },
      now,
    ),
    ...paymentNotice({ d1, connectionId, now, notices: await noticesReady(d1) }, event.order_id),
    statement(
      d1,
      sql`UPDATE checkouts SET status = 'paid', updated_at = ${now}
        WHERE id = ${checkout.id} AND status <> 'paid'`,
    ),
    // The license may have moved to a plan with another period since the link was made.
    ...settle(
      d1,
      license,
      now,
      period
        ? {
            ...period,
            paymentId: sql`(SELECT id FROM payments WHERE connection_id = ${connectionId}
              AND external_payment_id = ${event.order_id})`,
          }
        : undefined,
    ),
  ];
  return {
    statements,
    followUp: { orderId: event.order_id, subscriptionId: event.subscription_id },
  };
}

export async function applyPaddleClassicAlert(
  ctx: OpContext,
  connection: ConnectionRow,
  event: ClassicAlert,
): Promise<{
  statements: Statement[];
  renewalPersisted?: SQL;
  adjustmentAllowed?: SQL;
  followUp?: OrderFollowUp;
}> {
  const { d1 } = ctx;
  const now = ctx.now().toISOString();
  const time = alertTime(event.event_time);
  if (!time) throw new PermanentError("Invalid Paddle Classic event time");
  if (
    event.alert_name === "payment_refunded" ||
    event.alert_name === "payment_dispute_created" ||
    event.alert_name === "subscription_payment_refunded"
  ) {
    return applyAdjustment(ctx, connection, event, time, now);
  }
  if (
    "passthrough" in event &&
    (event.alert_name === "subscription_created" ||
      (event.alert_name === "subscription_payment_succeeded" && event.initial_payment === "1"))
  ) {
    if (event.passthrough !== undefined) {
      return applyCheckoutAlert(ctx, connection, event, event.passthrough, time, now);
    }
  }
  const { id: connectionId, sellerId } = connection;
  const [sub] = (
    await statement(
      d1,
      sql`
    SELECT s.id, s.license_id AS licenseId, l.customer_id AS customerId, s.external_order_id AS orderId,
      ${importedPaymentCutoff(sql`l.id`, true)} AS paymentCutoff
    FROM subscriptions s JOIN licenses l ON l.id = s.license_id AND l.seller_id = s.seller_id
    WHERE s.connection_id = ${connectionId} AND s.seller_id = ${sellerId}
      AND s.external_subscription_id = ${event.subscription_id}
  `,
    ).all<{
      id: string;
      licenseId: string;
      customerId: string;
      orderId: string;
      paymentCutoff: string | null;
    }>()
  ).results;
  if (!sub) throw new Error("Paddle Classic alert is waiting for an EDD subscription binding");

  const canceled = event.alert_name === "subscription_cancelled";
  const status = subscriptionStatus(event);
  const nextBill = canceled ? event.cancellation_effective_date : event.next_bill_date;
  const periodEnd =
    status === "paused"
      ? sql`NULL`
      : sql`coalesce(${nextBill ? dateAtMidnight(nextBill) : null}, current_period_end)`;
  const graceColumns = await graceSnapshotColumns(d1);
  const invoiceAlert =
    event.alert_name === "subscription_payment_failed" ||
    event.alert_name === "subscription_payment_succeeded";
  const resumedAt =
    graceColumns && event.alert_name === "subscription_payment_succeeded" && status === "active"
      ? time
      : undefined;
  const invoiceFloor = invoiceAlert ? graceInvoiceFloor(graceColumns, resumedAt) : sql``;
  const resumedGrace = resumedAt === undefined ? sql`` : sql`, grace_blocked = 0`;
  const snapshot = (persisted: SQL = sql`1`) =>
    statement(
      d1,
      sql`
      UPDATE subscriptions SET status = ${status}, cancel_at_period_end = ${canceled ? 1 : 0},
        current_period_end = ${periodEnd}, provider_updated_at = ${time},
        payment_method = coalesce(${event.alert_name === "subscription_payment_succeeded" ? (event.payment_method ?? null) : null}, payment_method),
        updated_at = ${now} ${invoiceFloor} ${resumedGrace}
      WHERE id = ${sub.id} AND (provider_updated_at IS NULL OR provider_updated_at < ${time})
        AND (${persisted})
    `,
    );
  if (event.alert_name !== "subscription_payment_succeeded") {
    const grace =
      event.alert_name === "subscription_payment_failed"
        ? []
        : graceSnapshotWrite(
            { d1, connectionId, sellerId, graceColumns, acceptStoredTimestamp: false },
            event.subscription_id,
            time,
            status !== "active" && status !== "past_due",
          ).before;
    const notices = subscriptionNotices(
      { d1, connectionId, now, notices: await noticesReady(d1) },
      event.subscription_id,
      { canceled, failed: status === "past_due" },
      time,
    );
    if (event.alert_name !== "subscription_updated") {
      const cancellation = canceled
        ? await cancellationNotice(ctx, connectionId, event.subscription_id, time)
        : [];
      return { statements: [...cancellation, ...notices, ...grace, snapshot()] };
    }
    const { old_subscription_plan_id: oldPlanId, subscription_plan_id: planId } = event;
    if (planId === undefined || oldPlanId === undefined || planId === oldPlanId) {
      return { statements: [...notices, ...grace, snapshot()] };
    }
    const body = sql`CASE WHEN json_valid(e.body) THEN e.body END`;
    const acceptAtSameTime = sql`NOT EXISTS (
      SELECT 1 FROM provider_events e
      WHERE e.connection_id = ${connectionId} AND e.type = 'subscription_updated'
        AND e.processed_at IS NOT NULL
        AND json_extract(${body}, '$.subscription_id') = ${event.subscription_id}
        AND strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(${body}, '$.event_time')) = ${time}
        AND json_extract(${body}, '$.old_subscription_plan_id') <> json_extract(${body}, '$.subscription_plan_id')
    )`;
    const planChange = await planChangeRecords(
      ctx,
      { d1, sellerId, connectionId, now },
      { subscriptionId: event.subscription_id, at: time, acceptAtSameTime },
      `Paddle Classic plan ${planId}`,
      async () => {
        const [row] = await ctx.db
          .select({ plan: plans })
          .from(providerPrices)
          .innerJoin(plans, eq(plans.id, providerPrices.planId))
          .where(
            and(
              eq(providerPrices.connectionId, connectionId),
              eq(providerPrices.kind, "new"),
              eq(providerPrices.externalPriceId, planId),
            ),
          )
          .limit(1);
        return row?.plan ?? null;
      },
    );
    return { statements: [...planChange, ...notices, ...grace, snapshot()] };
  }
  const receipt =
    event.receipt_url !== undefined && (await hasPaymentReceiptColumn(d1))
      ? event.receipt_url
      : undefined;
  const paymentCustomer = (match: SQL) => sql`(SELECT p.customer_id FROM payments p
    JOIN licenses l ON l.id = p.license_id AND l.seller_id = p.seller_id AND l.customer_id = p.customer_id
    JOIN subscriptions s ON s.license_id = l.id AND s.seller_id = l.seller_id
    WHERE s.id = ${sub.id} AND p.seller_id = ${sellerId} AND p.currency = ${event.currency}
      AND (${match}))`;
  const scope = { d1, sellerId, now };
  if (event.initial_payment === "1") {
    if (sub.orderId !== event.order_id)
      throw new PermanentError("Paddle Classic initial order does not match the EDD binding");
    const binding = sql`SELECT target_id FROM external_refs WHERE seller_id = ${sellerId}
      AND connection_id = ${connectionId} AND kind = ${initialOrderRef}
      AND external_id = ${event.order_id}`;
    return {
      statements: [
        ...fillCustomerCountry(
          scope,
          paymentCustomer(sql`p.id = (${binding}) AND s.external_order_id = ${event.order_id}`),
          event.country,
        ),
        ...(receipt === undefined
          ? []
          : [
              statement(
                d1,
                sql`UPDATE payments SET receipt_url = ${receipt}
          WHERE seller_id = ${sellerId} AND license_id = ${sub.licenseId}
            AND kind = 'new' AND currency = ${event.currency} AND receipt_url IS NULL
            AND id = (${binding})`,
              ),
            ]),
      ],
    };
  }
  if (sub.orderId === event.order_id)
    throw new PermanentError("Paddle Classic renewal matches the initial order");
  const oneOffOrder = hasOneOffOrder(connectionId, event.order_id);
  const importedPayment = sql`SELECT p.id FROM external_refs r
    JOIN payments p ON p.id = r.target_id AND p.license_id = ${sub.licenseId}
    WHERE r.connection_id = ${connectionId} AND r.kind = ${renewalPaymentRef}
      AND r.external_id = ${event.subscription_payment_id}`;
  const nativePayment = sql`p.connection_id = ${connectionId} AND p.kind = 'renewal'
    AND p.external_payment_id = ${event.subscription_payment_id}
    AND p.external_order_id = ${event.order_id} AND p.external_subscription_id = ${event.subscription_id}`;
  const license = sql`${sub.licenseId}`;
  const cutoff = importedPaymentCutoff(license, true);
  const historicalPayment = sql`SELECT p.id FROM payments p
    WHERE p.seller_id = ${sellerId} AND p.license_id = ${license}
      AND p.imported_at IS NOT NULL AND ${nativePayment}`;
  const renewalPersisted = sql`NOT ${oneOffOrder} AND (EXISTS (${importedPayment}) OR EXISTS (
    SELECT 1 FROM payments p WHERE p.seller_id = ${sellerId} AND p.license_id = ${license}
      AND ${nativePayment} AND (p.imported_at IS NULL OR ${time} <= ${cutoff} OR EXISTS (
        SELECT 1 FROM external_refs r WHERE r.connection_id = ${connectionId}
          AND r.kind = ${confirmedRenewalRef} AND r.external_id = p.id AND r.target_id = p.id
      ))
  ))`;
  const evidence = await statement(
    d1,
    sql`SELECT EXISTS (${importedPayment}) OR EXISTS (${historicalPayment}) AS imported,
      ${oneOffOrder} AS oneOff`,
  ).first<{ imported: number; oneOff: number }>();
  if (evidence?.oneOff) throw new PermanentError("Paddle Classic renewal matches a one-off order");
  const alreadyImported = evidence?.imported;
  if (!alreadyImported && sub.paymentCutoff !== null && time <= sub.paymentCutoff) {
    throw new Error("Paddle Classic renewal is waiting for its historical EDD payment binding");
  }
  const amount = minor(event.sale_gross, event.payment_tax, event.currency);
  const confirmImported = statement(
    d1,
    sql`
    INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id, note, created_at, updated_at)
    SELECT ${newId("xrf")}, ${sellerId}, ${connectionId}, ${confirmedRenewalRef},
      p.id, p.id, CASE WHEN p.connection_id = ${connectionId} THEN ${time} END, ${now}, ${now}
    FROM payments p WHERE NOT ${oneOffOrder} AND (
      (p.id = (${importedPayment}) AND p.paid_at > ${cutoff})
      OR (p.id = (${historicalPayment}) AND p.currency = ${event.currency}
        AND p.amount = ${amount} AND NOT coalesce(${cutoff} >= ${time}, 0))
    )
    ON CONFLICT (connection_id, kind, external_id) DO NOTHING`,
  );
  const applied = [
    ...fillCustomerCountry(
      scope,
      paymentCustomer(sql`NOT ${oneOffOrder} AND (${nativePayment} OR (
        p.kind = 'renewal' AND (SELECT count(*) FROM external_refs r
          WHERE r.seller_id = ${sellerId} AND r.connection_id = ${connectionId} AND r.target_id = p.id
            AND ((r.kind = ${renewalOrderRef} AND r.external_id = ${event.order_id})
              OR (r.kind = ${renewalPaymentRef} AND r.external_id = ${event.subscription_payment_id}))) = 2
      ))`),
      event.country,
    ),
    ...(receipt === undefined
      ? []
      : [
          statement(
            d1,
            sql`UPDATE payments SET receipt_url = ${receipt}
        WHERE seller_id = ${sellerId} AND kind = 'renewal' AND currency = ${event.currency}
          AND receipt_url IS NULL AND NOT ${oneOffOrder} AND id = (${importedPayment})`,
          ),
        ]),
    confirmImported,
    snapshot(renewalPersisted),
    ...settle(d1, license, now),
  ];
  if (alreadyImported) return { statements: applied, renewalPersisted };
  if (amount === null) throw new PermanentError("Invalid Paddle Classic payment amount");
  const statements = [
    insertPayment(
      d1,
      {
        id: newId("pay"),
        sellerId,
        connectionId,
        customerId: sub.customerId,
        license,
        externalPaymentId: event.subscription_payment_id,
        externalSubscriptionId: event.subscription_id,
        externalOrderId: event.order_id,
        receiptUrl: receipt,
        kind: "renewal",
        amount,
        currency: event.currency,
        money: (await hasPaymentMoneyColumns(d1))
          ? {
              amount,
              currency: event.currency,
              taxAmount: minor(event.payment_tax, "0", event.currency),
              feeAmount: event.fee === undefined ? null : minor(event.fee, "0", event.currency),
              netAmount:
                event.earnings === undefined ? null : minor(event.earnings, "0", event.currency),
              taxBehavior: null,
            }
          : null,
        paidAt: time,
        importedAt: null,
        onlyIf: sql`NOT EXISTS (${importedPayment})
        AND NOT coalesce(${cutoff} >= ${time}, 0) AND NOT ${oneOffOrder}`,
      },
      now,
    ),
    ...paymentNotice(
      { d1, connectionId, now, notices: await noticesReady(d1) },
      event.subscription_payment_id,
    ),
    ...applied,
  ];
  return { statements, renewalPersisted };
}
