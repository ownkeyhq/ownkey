import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { recordRefundCancellation } from "../../billing/refund-cancellation";
import { newId } from "../../ids";
import { normalizeKey } from "../../licenses/access";
import { addInterval, addIntervalSql, isoOf } from "../../licenses/dates";
import {
  insertPayment,
  insertRefund,
  licenseOfOrder,
  licenseOfSubscription,
  recordChargebackPeriod,
  type Statement,
  settle,
  statement,
} from "../../licenses/ledger";
import {
  type GraceSnapshotColumns,
  graceInvoiceFloor,
  graceSnapshotWrite,
} from "../../licenses/subscription-grace";
import { paymentNotice, refundNotice, subscriptionNotices } from "../../notifications/notices";
import { countryCode, fillCustomerCountry, linkedCustomerId } from "../customer-country";
import { optionalReceiptUrl } from "../receipt-url";
import { lemonSqueezyPaymentMoney } from "./money";
import { stripeCutover } from "./successor";

const int = z.number().int();
const time = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "a date");
const id = z.union([z.string(), int]).transform(String);

export const lsOrder = z.object({
  id,
  customer_id: int.nullable(),
  user_email: z.string().nullable(),
  user_name: z.string().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.string(),
  total: int,
  tax: int,
  tax_inclusive: z.unknown().optional(),
  refunded_amount: int,
  refunded_at: time.nullable(),
  created_at: time,
  updated_at: time,
  first_order_item: z.object({ id: int, variant_id: int }).nullable().optional(),
  urls: z.object({ receipt: optionalReceiptUrl }).optional().catch(undefined),
});
export type LsOrder = z.output<typeof lsOrder>;

export const lsInvoice = z.object({
  id,
  subscription_id: int,
  customer_id: int.nullable(),
  user_email: z.string().nullable(),
  billing_reason: z.string(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.string(),
  total: int,
  tax: int,
  tax_inclusive: z.unknown().optional(),
  refunded_amount: int,
  refunded_at: time.nullable(),
  created_at: time,
  updated_at: time,
  urls: z.object({ invoice_url: optionalReceiptUrl }).optional().catch(undefined),
});
export type LsInvoice = z.output<typeof lsInvoice>;

export const lsSubscription = z.object({
  id,
  order_id: int,
  order_item_id: int.nullable(),
  customer_id: int.nullable(),
  variant_id: int,
  status: z.string(),
  cancelled: z.boolean(),
  payment_processor: z
    .unknown()
    .optional()
    .transform((processor) =>
      processor === "paypal" || processor === "stripe" ? processor : null,
    ),
  renews_at: time.nullable(),
  ends_at: time.nullable(),
  first_subscription_item: z.object({ price_id: int, quantity: int }).nullable().optional(),
  updated_at: time,
});
export type LsSubscription = z.output<typeof lsSubscription>;

export const lsLicenseKey = z.object({
  id,
  key: z.string().min(1).max(200),
  order_id: int,
  order_item_id: int,
  customer_id: int.nullable(),
  user_email: z.string().nullable(),
  user_name: z.string().nullable(),
  activation_limit: int.nullable(),
  disabled: z.boolean(),
  status: z.string(),
  expires_at: time.nullable(),
  created_at: time,
});
export type LsLicenseKey = z.output<typeof lsLicenseKey>;

export const lsCustomer = z.object({
  id,
  email: z.string(),
  name: z.string().nullable(),
  country: countryCode,
});

export interface PlanRow {
  id: string;
  productId: string;
  activationLimit: number | null;
  renewalAmount: number | null;
  currency: string | null;
  supportInterval: "month" | "year" | null;
  supportIntervalCount: number | null;
  interval: "month" | "year" | null;
  intervalCount: number;
}

export interface Scope {
  d1: D1Database;
  sellerId: string;
  connectionId: string;
  now: string;
  importedAt: string | null;
  notices?: boolean;
  graceColumns?: GraceSnapshotColumns;
}

export type PaymentScope = Scope & { paymentMoneyColumns: boolean; paymentReceiptColumn: boolean };

const paidStatuses = new Set(["paid", "refunded", "partial_refund", "chargeback"]);

export function email(value: string | null | undefined): string | null {
  const clean = (value ?? "").trim().toLowerCase();
  return clean === "" ? null : clean;
}

function customerOf(s: Scope, externalCustomerId: number | null, mail: string | null): SQL {
  const byAccount =
    externalCustomerId === null ? sql`NULL` : linkedCustomerId(s, String(externalCustomerId));
  const byEmail =
    mail === null
      ? sql`NULL`
      : sql`(SELECT id FROM customers WHERE seller_id = ${s.sellerId} AND email = ${mail})`;
  return sql`coalesce(${byAccount}, ${byEmail})`;
}

export function upsertCustomer(
  s: Scope,
  c: {
    externalId: number | string | null;
    email: string | null;
    name: string | null;
    country?: string | undefined;
  },
  applicable = sql`1`,
): Statement[] {
  if (c.email === null) return [];
  const out = [
    statement(
      s.d1,
      sql`INSERT INTO customers (id, seller_id, email, name, created_at, updated_at)
        SELECT ${newId("cus")}, ${s.sellerId}, ${c.email}, ${c.name}, ${s.now}, ${s.now}
        WHERE ${applicable}
        ON CONFLICT (seller_id, email) DO UPDATE SET
          name = excluded.name,
          updated_at = excluded.updated_at
        WHERE customers.name IS NULL AND excluded.name IS NOT NULL`,
    ),
  ];
  if (c.externalId !== null) {
    out.push(
      statement(
        s.d1,
        sql`INSERT INTO customer_accounts (id, seller_id, customer_id, connection_id, external_customer_id, created_at, updated_at)
          SELECT ${newId("cac")}, ${s.sellerId}, id, ${s.connectionId}, ${String(c.externalId)}, ${s.now}, ${s.now}
          FROM customers WHERE seller_id = ${s.sellerId} AND email = ${c.email} AND ${applicable}
          ON CONFLICT (connection_id, external_customer_id) DO NOTHING`,
      ),
      ...fillCustomerCountry(s, linkedCustomerId(s, String(c.externalId)), c.country, applicable),
    );
  }
  return out;
}

function refundOf(
  s: Scope,
  paymentExternalId: string,
  refundKey: string,
  money: {
    status: string;
    total: number;
    tax: number;
    refunded_amount: number;
    refunded_at: string | null;
    updated_at: string;
  },
  orderId?: string,
): Statement[] {
  const kind = money.status === "chargeback" ? "chargeback" : "refund";
  const refunded =
    kind === "chargeback" && money.refunded_amount <= 0 ? money.total : money.refunded_amount;
  if (refunded <= 0 && kind === "refund") return [];
  const refund = {
    id: newId("ref"),
    sellerId: s.sellerId,
    connectionId: s.connectionId,
    externalPaymentId: paymentExternalId,
    externalRefundId: `${refundKey}:${kind}:${refunded}`,
    kind,
    refunded,
    providerTotal: money.total,
    refundedAt: isoOf(money.refunded_at ?? money.updated_at),
  } as const;
  return [
    insertRefund(s.d1, refund, s.now),
    ...refundNotice(s, refund.externalRefundId),
    ...(s.importedAt === null
      ? [
          ...recordChargebackPeriod(s.d1, refund),
          ...recordRefundCancellation(s.d1, refund, s.now, orderId),
        ]
      : []),
  ];
}

// order_created and order_refunded carry the whole order: the payment is recorded from either.
export function orderRecords(s: PaymentScope, order: LsOrder): Statement[] {
  if (!paidStatuses.has(order.status)) return [];
  const mail = email(order.user_email);
  const license = licenseOfOrder(s.sellerId, order.id);
  const money = lemonSqueezyPaymentMoney(order);
  return [
    ...upsertCustomer(s, {
      externalId: order.customer_id,
      email: mail,
      name: order.user_name,
    }),
    insertPayment(
      s.d1,
      {
        id: newId("pay"),
        sellerId: s.sellerId,
        connectionId: s.connectionId,
        customerId: customerOf(s, order.customer_id, mail),
        license,
        externalPaymentId: order.id,
        externalSubscriptionId: null,
        externalOrderId: order.id,
        kind: "new",
        amount: money.amount ?? order.total - order.tax,
        currency: money.currency ?? order.currency,
        money: s.paymentMoneyColumns ? money : null,
        receiptUrl: s.paymentReceiptColumn ? order.urls?.receipt : undefined,
        paidAt: isoOf(order.created_at),
        importedAt: s.importedAt,
      },
      s.now,
    ),
    ...paymentNotice(s, order.id),
    ...refundOf(s, order.id, `order:${order.id}`, order, order.id),
    ...settle(s.d1, licenseOfOrder(s.sellerId, order.id), s.now),
  ];
}

// An initial invoice is the order's own money; its refund is the order's refund.
export function invoiceRecords(
  s: PaymentScope,
  invoice: LsInvoice,
  orderIdOfInitial: string | null,
): Statement[] {
  if (!paidStatuses.has(invoice.status)) return [];
  const subscriptionId = String(invoice.subscription_id);
  if (invoice.billing_reason === "initial") {
    const receipt = s.paymentReceiptColumn ? invoice.urls?.invoice_url : undefined;
    const receiptStatements =
      receipt === undefined
        ? []
        : [
            statement(
              s.d1,
              sql`UPDATE payments SET receipt_url = ${receipt}
              WHERE seller_id = ${s.sellerId} AND connection_id = ${s.connectionId}
                AND external_payment_id = (SELECT external_order_id FROM subscriptions
                  WHERE seller_id = ${s.sellerId} AND connection_id = ${s.connectionId}
                    AND external_subscription_id = ${subscriptionId})
                AND kind = 'new' AND receipt_url IS NULL`,
            ),
          ];
    if (orderIdOfInitial === null) return receiptStatements;
    return [
      ...receiptStatements,
      ...refundOf(s, orderIdOfInitial, `order:${orderIdOfInitial}`, invoice, orderIdOfInitial),
      ...settle(s.d1, licenseOfOrder(s.sellerId, orderIdOfInitial), s.now),
    ];
  }
  const mail = email(invoice.user_email);
  const license = licenseOfSubscription(s.connectionId, subscriptionId);
  const money = lemonSqueezyPaymentMoney(invoice);
  const paidAt = isoOf(invoice.created_at);
  const cutover = stripeCutover(
    { sellerId: s.sellerId, id: s.connectionId },
    { subscription: sql`${subscriptionId}` },
  );
  return [
    insertPayment(
      s.d1,
      {
        id: newId("pay"),
        sellerId: s.sellerId,
        connectionId: s.connectionId,
        customerId: customerOf(s, invoice.customer_id, mail),
        license,
        externalPaymentId: `invoice:${invoice.id}`,
        externalSubscriptionId: subscriptionId,
        externalOrderId: null,
        kind: invoice.billing_reason === "renewal" ? "renewal" : "upgrade",
        amount: money.amount ?? invoice.total - invoice.tax,
        currency: money.currency ?? invoice.currency,
        money: s.paymentMoneyColumns ? money : null,
        receiptUrl: s.paymentReceiptColumn ? invoice.urls?.invoice_url : undefined,
        paidAt,
        importedAt: s.importedAt,
        onlyIf: sql`coalesce(${paidAt} < ${cutover}, 1)`,
      },
      s.now,
    ),
    ...paymentNotice(s, `invoice:${invoice.id}`),
    ...refundOf(s, `invoice:${invoice.id}`, `invoice:${invoice.id}`, invoice),
    ...settle(s.d1, licenseOfSubscription(s.connectionId, subscriptionId), s.now),
  ];
}

function statusOf(status: string): "active" | "past_due" | "canceled" | "ended" {
  switch (status) {
    case "past_due":
    case "unpaid":
      return "past_due";
    case "paused":
    case "suspended":
      return "past_due";
    case "cancelled":
      return "canceled";
    case "expired":
      return "ended";
    default:
      return "active";
  }
}

type SubscriptionSnapshot = Pick<LsSubscription, "status" | "cancelled" | "ends_at" | "renews_at">;

export function subscriptionState(sub: SubscriptionSnapshot) {
  const status = statusOf(sub.status);
  const periodEnd = sub.ends_at ?? sub.renews_at;
  return {
    status,
    cancelAtPeriodEnd: sub.cancelled || status === "canceled",
    currentPeriodEnd: periodEnd === null ? null : isoOf(periodEnd),
  };
}

export function subscriptionRecords(
  s: Scope,
  sub: SubscriptionSnapshot &
    Pick<LsSubscription, "id" | "updated_at" | "payment_processor"> & { order_id: number | null },
  amount: { amount: number; currency: string } | null,
  entitlementApplicable = sql`1`,
): Statement[] {
  const { status, cancelAtPeriodEnd, currentPeriodEnd } = subscriptionState(sub);
  const updatedAt = isoOf(sub.updated_at);
  const orderId = sub.order_id === null ? null : String(sub.order_id);
  const orderLicense = orderId === null ? sql`NULL` : licenseOfOrder(s.sellerId, orderId);
  const applicable = sql`${stripeCutover({ sellerId: s.sellerId, id: s.connectionId }, { subscription: sql`${sub.id}` })} IS NULL`;
  const license = sql`(SELECT ${licenseOfSubscription(s.connectionId, sub.id)} WHERE ${entitlementApplicable} AND ${applicable})`;
  const grace = graceSnapshotWrite(
    s,
    sub.id,
    updatedAt,
    sub.status !== "past_due" && (cancelAtPeriodEnd || status !== "active"),
    applicable,
  );
  return [
    ...grace.before,
    statement(
      s.d1,
      sql`INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id,
          status, cancel_at_period_end, amount, currency, current_period_end, provider_updated_at,
          payment_method, external_order_id, created_at, updated_at ${grace.columns})
        SELECT ${newId("sub")}, ${s.sellerId}, ${orderLicense}, ${s.connectionId},
          ${sub.id}, ${status}, ${cancelAtPeriodEnd ? 1 : 0}, ${amount?.amount ?? null},
          ${amount?.currency ?? null}, ${currentPeriodEnd}, ${updatedAt},
          ${sub.payment_processor}, ${orderId}, ${s.now}, ${s.now} ${grace.values}
        WHERE ${applicable} AND (${orderId} IS NOT NULL OR EXISTS (
          SELECT 1 FROM subscriptions
          WHERE connection_id = ${s.connectionId} AND external_subscription_id = ${sub.id}
        ))
        ON CONFLICT (connection_id, external_subscription_id) DO UPDATE SET
          status = excluded.status,
          cancel_at_period_end = excluded.cancel_at_period_end,
          amount = coalesce(excluded.amount, subscriptions.amount),
          currency = coalesce(excluded.currency, subscriptions.currency),
          current_period_end = excluded.current_period_end,
          provider_updated_at = excluded.provider_updated_at,
          payment_method = coalesce(excluded.payment_method, subscriptions.payment_method),
          external_order_id = coalesce(subscriptions.external_order_id, excluded.external_order_id),
          license_id = coalesce(subscriptions.license_id, excluded.license_id),
          updated_at = excluded.updated_at
        WHERE subscriptions.provider_updated_at IS NULL
          OR subscriptions.provider_updated_at < excluded.provider_updated_at
          OR (subscriptions.provider_updated_at = excluded.provider_updated_at
            AND excluded.status = 'ended' AND subscriptions.status <> 'ended')`,
    ),
    statement(
      s.d1,
      sql`UPDATE subscriptions SET license_id = ${orderLicense}, updated_at = ${s.now}
        WHERE connection_id = ${s.connectionId} AND external_subscription_id = ${sub.id}
          AND license_id IS NULL AND ${orderLicense} IS NOT NULL AND ${applicable}`,
    ),
    ...linkPayments(s, license),
    ...settle(s.d1, license, s.now),
  ];
}

export function pastDueRecords(s: Scope, invoice: LsInvoice): Statement[] {
  const at = isoOf(invoice.updated_at);
  const subscriptionId = String(invoice.subscription_id);
  const applicable = sql`${stripeCutover({ sellerId: s.sellerId, id: s.connectionId }, { subscription: sql`${subscriptionId}` })} IS NULL`;
  return [
    ...subscriptionNotices(s, subscriptionId, { canceled: false, failed: true }, at, applicable),
    statement(
      s.d1,
      sql`UPDATE subscriptions SET status = 'past_due', provider_updated_at = ${at}, updated_at = ${s.now}
        ${graceInvoiceFloor(s.graceColumns)}
        WHERE connection_id = ${s.connectionId} AND external_subscription_id = ${subscriptionId}
          AND status IN ('active', 'past_due') AND (provider_updated_at IS NULL OR provider_updated_at < ${at})
          AND ${applicable}`,
    ),
  ];
}

function linkPayments(s: Scope, license: SQL): Statement[] {
  return [
    statement(
      s.d1,
      sql`UPDATE payments SET license_id = ${license},
          customer_id = coalesce(customer_id, (SELECT customer_id FROM licenses WHERE id = ${license})),
          updated_at = ${s.now}
        WHERE connection_id = ${s.connectionId} AND license_id IS NULL AND ${license} IS NOT NULL
          AND external_order_id = (SELECT external_order_id FROM licenses WHERE id = ${license})`,
    ),
    statement(
      s.d1,
      sql`UPDATE payments SET license_id = ${license},
          customer_id = coalesce(customer_id, (SELECT customer_id FROM licenses WHERE id = ${license})),
          updated_at = ${s.now}
        WHERE connection_id = ${s.connectionId} AND license_id IS NULL AND ${license} IS NOT NULL
          AND external_subscription_id IN (SELECT external_subscription_id FROM subscriptions
            WHERE connection_id = ${s.connectionId} AND license_id = ${license})`,
    ),
  ];
}

function limitOf(source: number | null, plan: number | null): number | null {
  if (source === null || plan === null) return null;
  return Math.max(source, plan);
}

// readAt: when the source's date was last observed. Payments made until then are counted by it.
export type ImportedPeriod = ({ endsAt: string | null } | { fromLatestPayment: true }) & {
  readAt: string;
};

export function licenseRecords(
  s: Scope,
  key: LsLicenseKey,
  plan: PlanRow,
  imported: ImportedPeriod | null,
  entitlementApplicable = sql`1`,
): Statement[] {
  const normalized = normalizeKey(key.key);
  const mail = email(key.user_email);
  const orderId = String(key.order_id);
  const cutover = stripeCutover(
    { sellerId: s.sellerId, id: s.connectionId },
    { order: sql`${orderId}` },
  );
  const applicable = sql`(${entitlementApplicable}) AND ${cutover} IS NULL`;
  const license = sql`(SELECT id FROM licenses WHERE seller_id = ${s.sellerId} AND key_normalized = ${normalized} AND ${applicable})`;
  const createdAt = isoOf(key.created_at);
  const limit = limitOf(key.activation_limit, plan.activationLimit);
  const support =
    plan.supportInterval === null
      ? null
      : addInterval(createdAt, plan.supportInterval, plan.supportIntervalCount ?? 1);
  const locked = imported
    ? sql`coalesce((SELECT amount FROM subscriptions WHERE connection_id = ${s.connectionId} AND external_order_id = ${orderId} AND amount IS NOT NULL ORDER BY provider_updated_at DESC LIMIT 1), ${plan.renewalAmount})`
    : sql`${plan.renewalAmount}`;
  const lockedCurrency = imported
    ? sql`coalesce((SELECT currency FROM subscriptions WHERE connection_id = ${s.connectionId} AND external_order_id = ${orderId} AND amount IS NOT NULL ORDER BY provider_updated_at DESC LIMIT 1), ${plan.currency})`
    : sql`${plan.currency}`;
  const licenseId = newId("lic");
  const out: Statement[] = [
    ...upsertCustomer(
      s,
      {
        externalId: key.customer_id,
        email: mail,
        name: key.user_name,
      },
      applicable,
    ),
    statement(
      s.d1,
      sql`INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id,
          paid_until, support_until, activation_limit, external_limit, locked_renewal_amount, locked_renewal_currency,
          source, external_license_id, external_order_id, created_at, updated_at)
        SELECT ${licenseId}, ${s.sellerId}, ${key.key}, ${normalized}, ${plan.productId}, ${plan.id},
          ${customerOf(s, key.customer_id, mail)},
          ${imported ? null : createdAt}, ${support}, ${limit}, ${key.activation_limit}, ${locked}, ${lockedCurrency},
          'lemonsqueezy', ${key.id}, ${orderId}, ${createdAt}, ${s.now}
        WHERE ${customerOf(s, key.customer_id, mail)} IS NOT NULL AND ${applicable}
        ON CONFLICT (seller_id, key_normalized) DO UPDATE SET
          activation_limit = CASE WHEN licenses.external_limit IS NULL THEN licenses.activation_limit
            ELSE max(excluded.external_limit, (
              SELECT activation_limit FROM plans WHERE id = licenses.plan_id
            )) END,
          external_limit = excluded.external_limit,
          updated_at = excluded.updated_at
        WHERE licenses.external_limit IS NOT excluded.external_limit`,
    ),
  ];
  out.push(
    statement(
      s.d1,
      sql`UPDATE subscriptions SET license_id = ${license}, updated_at = ${s.now}
        WHERE connection_id = ${s.connectionId} AND external_order_id = ${orderId} AND license_id IS NULL
          AND ${license} IS NOT NULL`,
    ),
    ...linkPayments(s, license),
  );
  if (imported) {
    const counted = sql`p.license_id = l.id AND p.connection_id = ${s.connectionId} AND p.paid_at <= ${imported.readAt}`;
    const paidFor = sql`${counted} AND p.kind IN ('new', 'renewal')
      AND NOT (EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id)
        AND (SELECT sum(r.amount) FROM refunds r WHERE r.payment_id = p.id) >= p.amount)`;
    const latestPaid = sql`coalesce((SELECT max(p.paid_at) FROM payments p WHERE ${paidFor}), ${createdAt})`;
    const endsAt =
      "endsAt" in imported
        ? sql`${imported.endsAt}`
        : addIntervalSql(latestPaid, sql`${plan.interval}`, sql`${plan.intervalCount}`);
    const startsAt =
      "endsAt" in imported && imported.endsAt === null
        ? latestPaid
        : sql`min(${latestPaid}, ${endsAt})`;
    const importedPeriod = sql`(SELECT created_at FROM license_periods WHERE id = 'per_' || substr(${license}, 5))`;
    out.push(
      // A later import found payments made after the first one read the source: they chain.
      statement(
        s.d1,
        sql`UPDATE payments SET imported_at = NULL, updated_at = ${s.now}
          WHERE license_id = ${license} AND connection_id = ${s.connectionId}
            AND imported_at IS NOT NULL AND kind IN ('new', 'renewal') AND paid_at > ${importedPeriod}`,
      ),
      statement(
        s.d1,
        sql`DELETE FROM license_periods
          WHERE license_id = ${license} AND id = 'per_' || substr(payment_id, 5) AND ${importedPeriod} IS NULL
            AND payment_id IN (SELECT p.id FROM payments p JOIN licenses l ON l.id = p.license_id
              WHERE l.id = ${license} AND ${counted})`,
      ),
      statement(
        s.d1,
        sql`INSERT INTO license_periods (id, seller_id, license_id, payment_id, starts_at, ends_at, created_at, updated_at)
          SELECT 'per_' || substr(l.id, 5), l.seller_id, l.id,
            (SELECT p.id FROM payments p WHERE ${paidFor} ORDER BY p.paid_at DESC, p.id LIMIT 1),
            ${startsAt}, ${endsAt}, ${imported.readAt}, ${s.now}
          FROM licenses l WHERE l.id = ${license}
          ON CONFLICT (id) DO UPDATE SET
            starts_at = excluded.starts_at, ends_at = excluded.ends_at, payment_id = excluded.payment_id,
            created_at = excluded.created_at, updated_at = excluded.updated_at
          WHERE license_periods.voided_at IS NULL
            AND license_periods.ends_at IS NOT excluded.ends_at
            AND excluded.created_at > license_periods.created_at
            AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.license_id = license_periods.license_id
              AND p.kind IN ('new', 'renewal') AND p.paid_at > license_periods.created_at
              AND p.paid_at <= excluded.created_at)`,
      ),
    );
  }
  out.push(...settle(s.d1, license, s.now));
  if (key.disabled || key.status === "disabled") {
    out.push(
      statement(
        s.d1,
        sql`UPDATE licenses SET disabled_at = ${s.now}, disabled_reason = 'manual', updated_at = ${s.now}
          WHERE id = ${license} AND disabled_at IS NULL AND enabled_at IS NULL`,
      ),
    );
  }
  return out;
}
