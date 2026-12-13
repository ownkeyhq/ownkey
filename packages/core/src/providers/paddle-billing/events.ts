import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { afterOrder } from "../../billing/follow-up";
import {
  enqueueRefundCancellations,
  type QueuedEventRow,
  recordRefundCancellation,
} from "../../billing/refund-cancellation";
import type { ConnectionRow } from "../../db/schema";
import {
  checkoutOffers,
  checkouts,
  payments,
  plans,
  products,
  subscriptions,
} from "../../db/schema";
import { newId } from "../../ids";
import { normalizeKey } from "../../licenses/access";
import { addInterval, type Interval } from "../../licenses/dates";
import { newLicenseKey } from "../../licenses/keys";
import {
  insertPayment,
  insertRefund,
  licenseOfSubscription,
  type NewRefund,
  recordChargebackPeriod,
  type Statement,
  settle,
  statement,
} from "../../licenses/ledger";
import { paymentNotice, refundNotice } from "../../notifications/notices";
import { paddleBillingFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import type { EventMarks } from "../adapter";
import { countryCode, fillCustomerCountry, linkedCustomerId } from "../customer-country";
import { PermanentError } from "../plan-changes";
import { paddleCustomerId, paddleSubscriptionId } from "./client";
import { paddleMigrationWrites } from "./migration";
import {
  getPaddleSubscription,
  type PaddleScope,
  paddleScope,
  paddleSubscriptionWrites,
} from "./subscription";
import { type PaddleAdjustment, type PaddleTransaction, parsePaddleEvent } from "./webhook";

function subscriptionOf(ctx: OpContext, s: PaddleScope, id: string) {
  return ctx.db
    .select({ licenseId: subscriptions.licenseId })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.sellerId, s.sellerId),
        eq(subscriptions.connectionId, s.connectionId),
        eq(subscriptions.externalSubscriptionId, id),
      ),
    )
    .get();
}

function saleOf(ctx: OpContext, s: PaddleScope, id: string) {
  return ctx.db
    .select({
      checkout: checkouts,
      plan: plans,
      keyPrefix: products.keyPrefix,
      offers: checkoutOffers.offers,
    })
    .from(checkouts)
    .innerJoin(plans, and(eq(plans.id, checkouts.planId), eq(plans.sellerId, s.sellerId)))
    .innerJoin(
      products,
      and(eq(products.id, plans.productId), eq(products.brandId, checkouts.brandId)),
    )
    .leftJoin(
      checkoutOffers,
      and(eq(checkoutOffers.id, checkouts.id), eq(checkoutOffers.sellerId, s.sellerId)),
    )
    .where(
      and(
        eq(checkouts.id, id),
        eq(checkouts.sellerId, s.sellerId),
        eq(checkouts.connectionId, s.connectionId),
      ),
    )
    .get();
}

function paymentOf(ctx: OpContext, s: PaddleScope, id: string) {
  return ctx.db
    .select({
      licenseId: payments.licenseId,
      amount: payments.amount,
      currency: payments.currency,
      subscriptionId: payments.externalSubscriptionId,
    })
    .from(payments)
    .where(
      and(
        eq(payments.sellerId, s.sellerId),
        eq(payments.connectionId, s.connectionId),
        eq(payments.externalPaymentId, id),
      ),
    )
    .get();
}

async function isClassicMigration(
  ctx: OpContext,
  connection: ConnectionRow,
  subscriptionId: string,
) {
  const paddle = await paddleBillingFor(ctx, connection);
  return (
    (await getPaddleSubscription(paddle, subscriptionId)).import_meta?.imported_from ===
    "paddle_classic"
  );
}

async function applyTransaction(
  ctx: OpContext,
  connection: ConnectionRow,
  s: PaddleScope,
  txn: PaddleTransaction,
  at: string,
  marks: EventMarks,
) {
  const recorded = await paymentOf(ctx, s, txn.id);
  if (recorded?.licenseId) {
    await afterOrder(ctx, connection, { orderId: txn.id, subscriptionId: recorded.subscriptionId });
    await marks.processed().run();
    return;
  }
  const checkoutId = txn.custom_data?.ownkey_checkout_id;
  const subscriptionId = txn.subscription_id;
  const initial = txn.origin === "api" || txn.origin === "web";
  const renewal = txn.origin === "subscription_recurring";
  const sale = initial && checkoutId ? await saleOf(ctx, s, checkoutId) : undefined;
  const existing = subscriptionId ? await subscriptionOf(ctx, s, subscriptionId) : undefined;
  const checkout = sale?.checkout;
  if (!checkout && !(renewal && existing?.licenseId)) {
    const imported =
      renewal && subscriptionId && !checkoutId
        ? await isClassicMigration(ctx, connection, subscriptionId)
        : false;
    if (imported || (checkoutId && (initial || renewal)))
      throw new Error(
        "Paddle Billing payment is waiting for its Ownkey checkout or subscription link",
      );
    await marks.processed().run();
    return;
  }
  const totals = txn.details.totals;
  const tax = Number(totals.tax);
  const gross = Number(totals.total);
  const amount = gross - tax;
  if (amount < 0 || txn.currency_code !== totals.currency_code)
    throw new PermanentError("Invalid Paddle Billing payment totals");
  if (Number(totals.grand_total) === 0 && amount === 0 && !checkout) {
    await marks.processed().run();
    return;
  }
  const [item] = txn.items;
  const quote = sale?.offers?.[0];
  const cycle = item?.price.billing_cycle;
  if (sale && checkout) {
    if (
      checkout.externalCheckoutId !== txn.id ||
      checkout.kind === "upgrade" ||
      quote?.billingCycle === undefined ||
      (quote.billingCycle !== null) !== (subscriptionId !== null) ||
      txn.items.length !== 1 ||
      !item ||
      item.quantity !== 1 ||
      item.price.product_id !== quote.productId ||
      cycle?.interval !== quote.billingCycle?.interval ||
      cycle?.frequency !== quote.billingCycle?.count ||
      item.price.tax_mode !== "external" ||
      Number(item.price.unit_price.amount) !== checkout.amount ||
      item.price.unit_price.currency_code !== checkout.currency ||
      txn.currency_code !== checkout.currency ||
      amount !== checkout.amount ||
      Number(totals.discount) !== 0 ||
      (existing?.licenseId &&
        existing.licenseId !== (checkout.licenseId ?? `lic_${checkout.id.slice(4)}`))
    )
      throw new PermanentError("Paddle Billing payment does not match the recorded checkout");
  }
  const period: { interval: Interval | null; count: number | null } | null =
    quote?.billingCycle === null
      ? { interval: null, count: null }
      : cycle && (cycle.interval === "month" || cycle.interval === "year")
        ? { interval: cycle.interval, count: cycle.frequency }
        : null;
  const paidAt = txn.payments
    .flatMap((payment) =>
      payment.status === "captured" && payment.captured_at
        ? [new Date(payment.captured_at).toISOString()]
        : [],
    )
    .sort()
    .at(-1);
  if (!paidAt && Number(totals.grand_total) > 0)
    throw new PermanentError("Paddle Billing payment has no capture timestamp");
  const paid = paidAt ?? new Date(at).toISOString();
  const paddle = await paddleBillingFor(ctx, connection);
  const [buyer, country, snapshot] = await Promise.all([
    paddle.request(
      "GET",
      `customers/${txn.customer_id}`,
      z.object({
        id: paddleCustomerId,
        email: z.email().max(254),
        name: z.string().max(200).nullish().catch(null),
      }),
    ),
    txn.address_id
      ? paddle.request(
          "GET",
          `customers/${txn.customer_id}/addresses/${txn.address_id}`,
          z.object({ country_code: countryCode }),
        )
      : null,
    subscriptionId ? getPaddleSubscription(paddle, subscriptionId) : null,
  ]);
  if (buyer.id !== txn.customer_id || (snapshot && snapshot.customer_id !== txn.customer_id))
    throw new PermanentError("Paddle Billing customer differs from its payment or subscription");
  const email = buyer.email.trim().toLowerCase();
  const licenseId =
    checkout?.licenseId ?? (checkout ? `lic_${checkout.id.slice(4)}` : existing?.licenseId);
  if (!licenseId) throw new PermanentError("Paddle Billing payment has no license");
  const linked = linkedCustomerId(s, buyer.id);
  const known = sql`coalesce(${checkout?.customerId ?? null}, (SELECT customer_id FROM licenses WHERE id = ${licenseId} AND seller_id = ${s.sellerId}))`;
  const byEmail = sql`(SELECT id FROM customers WHERE seller_id = ${s.sellerId} AND email = ${email})`;
  const customer = sql`coalesce(${known}, ${linked}, ${byEmail})`;
  const unused = checkout
    ? sql`EXISTS (SELECT 1 FROM checkouts WHERE id = ${checkout.id} AND external_checkout_id = ${txn.id}
    AND (status <> 'paid' OR EXISTS (SELECT 1 FROM payments WHERE checkout_id = ${checkout.id}
      AND connection_id = ${s.connectionId} AND external_payment_id = ${txn.id})))`
    : sql`1`;
  const onlyIf = sql`(${unused}) AND (${known} IS NULL OR coalesce(${linked}, ${byEmail}, '') = ${known})`;
  const license = sql`(SELECT id FROM licenses WHERE id = ${licenseId} AND seller_id = ${s.sellerId})`;
  const out: Statement[] = [];
  if (sale && checkout?.kind === "new") {
    const { plan, keyPrefix } = sale;
    const key = newLicenseKey(keyPrefix);
    const support = plan.supportInterval
      ? addInterval(paid, plan.supportInterval, plan.supportIntervalCount ?? 1)
      : null;
    out.push(
      statement(
        s.d1,
        sql`INSERT INTO customers (id, seller_id, email, name, created_at, updated_at)
        SELECT ${newId("cus")}, ${s.sellerId}, ${email}, ${buyer.name ?? null}, ${s.now}, ${s.now}
        WHERE ${onlyIf} AND ${customer} IS NULL ON CONFLICT (seller_id, email) DO NOTHING`,
      ),
      statement(
        s.d1,
        sql`INSERT INTO licenses (id, seller_id, key, key_normalized, product_id,
        plan_id, customer_id, paid_until, support_until, activation_limit, locked_renewal_amount,
        locked_renewal_currency, source, external_order_id, created_at, updated_at)
        SELECT ${licenseId}, ${s.sellerId}, ${key}, ${normalizeKey(key)}, ${plan.productId}, ${plan.id},
          ${customer}, ${paid}, ${support}, ${plan.activationLimit}, ${quote?.billingCycle ? checkout.amount : null},
          ${quote?.billingCycle ? checkout.currency : null}, 'paddle_billing', ${txn.id}, ${s.now}, ${s.now}
        WHERE ${onlyIf} AND ${customer} IS NOT NULL ON CONFLICT (id) DO NOTHING`,
      ),
      statement(
        s.d1,
        sql`INSERT INTO emails (id, seller_id, customer_id, template, "to", status,
        dedupe_key, brand_id, license_id, created_at, updated_at)
        SELECT ${newId("eml")}, ${s.sellerId}, l.customer_id, 'license_issued', c.email, 'queued',
          'license_issued:' || l.id, ${checkout.brandId}, l.id, ${s.now}, ${s.now}
        FROM licenses l JOIN customers c ON c.id = l.customer_id
        WHERE l.id = ${license} AND ${onlyIf} ON CONFLICT (seller_id, dedupe_key) DO NOTHING`,
      ),
    );
  }
  const paymentId = newId("pay");
  out.push(
    statement(
      s.d1,
      sql`INSERT INTO customer_accounts (id, seller_id, connection_id, external_customer_id, customer_id, created_at, updated_at)
      SELECT ${newId("cac")}, ${s.sellerId}, ${s.connectionId}, ${buyer.id}, ${customer}, ${s.now}, ${s.now}
      WHERE ${onlyIf} AND ${license} IS NOT NULL AND ${customer} IS NOT NULL
      ON CONFLICT (connection_id, external_customer_id) DO NOTHING`,
    ),
    ...fillCustomerCountry(s, customer, country?.country_code, onlyIf),
    insertPayment(
      s.d1,
      {
        id: paymentId,
        sellerId: s.sellerId,
        connectionId: s.connectionId,
        customerId: customer,
        license,
        checkoutId: checkout?.id ?? null,
        externalPaymentId: txn.id,
        externalOrderId: txn.id,
        externalSubscriptionId: subscriptionId,
        kind: checkout?.kind === "new" ? "new" : "renewal",
        paidAt: paid,
        importedAt: null,
        amount,
        currency: txn.currency_code,
        money: {
          amount,
          currency: txn.currency_code,
          taxAmount: tax,
          feeAmount: totals.fee === null ? null : Number(totals.fee),
          netAmount: totals.earnings === null ? null : Number(totals.earnings),
          taxBehavior: checkout ? "exclusive" : null,
        },
        onlyIf: sql`(${onlyIf}) AND ${license} IS NOT NULL`,
      },
      s.now,
    ),
    ...paymentNotice(s, txn.id),
  );
  if (snapshot) out.push(...paddleSubscriptionWrites(s, snapshot, license, onlyIf));
  if (checkout?.kind === "renewal") {
    out.push(
      statement(
        s.d1,
        sql`
      UPDATE licenses SET locked_renewal_amount = coalesce(locked_renewal_amount, ${checkout.amount}),
        locked_renewal_currency = coalesce(locked_renewal_currency, ${checkout.currency}), updated_at = ${s.now}
      WHERE id = ${license} AND (${onlyIf})
        AND (locked_renewal_amount IS NULL OR locked_renewal_currency IS NULL)`,
      ),
    );
  }
  if (checkout)
    out.push(
      statement(
        s.d1,
        sql`
    UPDATE checkouts SET status = 'paid', license_id = ${license}, customer_id = coalesce(customer_id, ${customer}), updated_at = ${s.now}
    WHERE id = ${checkout.id} AND ${license} IS NOT NULL AND status <> 'paid' AND ${onlyIf}`,
      ),
    );
  out.push(...settle(s.d1, license, s.now, period ? { paymentId, ...period } : undefined));
  await ctx.d1.batch(out);
  if (!(await paymentOf(ctx, s, txn.id))?.licenseId)
    throw new PermanentError("Paddle Billing payment has no matching buyer and license");
  await afterOrder(ctx, connection, { orderId: txn.id, subscriptionId });
  await marks.processed().run();
}

async function adjustmentWrites(
  ctx: OpContext,
  connection: ConnectionRow,
  s: PaddleScope,
  adjustment: PaddleAdjustment,
) {
  const chargeback = adjustment.action === "chargeback";
  const { totals } = adjustment;
  if (
    !(adjustment.action === "refund" || chargeback) ||
    adjustment.status !== "approved" ||
    (!chargeback && Number(totals.subtotal) === 0)
  )
    return [];
  const payment = await paymentOf(ctx, s, adjustment.transaction_id);
  if (!payment) {
    const paddle = await paddleBillingFor(ctx, connection);
    const txn = await paddle.request(
      "GET",
      `transactions/${adjustment.transaction_id}`,
      z.object({
        origin: z.string(),
        subscription_id: paddleSubscriptionId.nullable(),
        custom_data: z.object({ ownkey_checkout_id: z.string().optional() }).nullish(),
      }),
    );
    if (
      ((txn.origin === "api" || txn.origin === "web") && txn.custom_data?.ownkey_checkout_id) ||
      (txn.origin === "subscription_recurring" &&
        txn.subscription_id &&
        ((await subscriptionOf(ctx, s, txn.subscription_id))?.licenseId ||
          (await isClassicMigration(ctx, connection, txn.subscription_id))))
    ) {
      throw new Error("Paddle Billing adjustment is waiting for its original payment");
    }
    return [];
  }
  if (payment.currency !== adjustment.currency_code || payment.currency !== totals.currency_code)
    throw new PermanentError(
      "Paddle Billing adjustment uses a different currency from its payment",
    );
  const refund: NewRefund = {
    id: newId("ref"),
    sellerId: s.sellerId,
    connectionId: s.connectionId,
    externalPaymentId: adjustment.transaction_id,
    externalRefundId: adjustment.id,
    kind: chargeback ? "chargeback" : "refund",
    refunded: Number(totals.subtotal),
    providerTotal: payment.amount,
    refundedAt: new Date(adjustment.updated_at).toISOString(),
    evidence: {
      taxAmount: Number(totals.tax),
      feeAmount: totals.fee === undefined ? null : Number(totals.fee),
    },
  };
  return [
    insertRefund(s.d1, refund, s.now),
    ...refundNotice(s, refund.externalRefundId),
    ...recordChargebackPeriod(s.d1, refund),
    ...settle(s.d1, sql`${payment.licenseId}`, s.now),
    ...recordRefundCancellation(s.d1, refund, s.now),
  ];
}

export async function applyPaddleEvent(
  ctx: OpContext,
  connection: ConnectionRow,
  raw: string | null,
  marks: EventMarks,
) {
  const event = parsePaddleEvent(raw ?? "");
  if (!event || event === "ignored")
    throw new PermanentError("Invalid stored Paddle Billing event");
  const s = await paddleScope(ctx, connection);
  let out: Statement[] = [];
  switch (event.event_type) {
    case "transaction.completed":
      return applyTransaction(ctx, connection, s, event.data, event.occurred_at, marks);
    case "adjustment.created":
    case "adjustment.updated":
      out = await adjustmentWrites(ctx, connection, s, event.data);
      break;
    case "subscription.imported":
      out = await paddleMigrationWrites(ctx, connection, s, event.data);
      break;
    case "address.created":
    case "address.updated":
      out = fillCustomerCountry(
        s,
        linkedCustomerId(s, event.data.customer_id),
        event.data.country_code,
      );
      break;
    default: {
      const sub = event.data;
      const existing = await subscriptionOf(ctx, s, sub.id);
      if (sub.import_meta?.imported_from === "paddle_classic" && !existing) {
        out = await paddleMigrationWrites(ctx, connection, s, sub);
        break;
      }
      const checkoutId = sub.custom_data?.ownkey_checkout_id;
      const checkout =
        checkoutId &&
        sql`EXISTS (SELECT 1 FROM checkouts WHERE id = ${checkoutId}
        AND seller_id = ${s.sellerId} AND connection_id = ${s.connectionId})`;
      const known = sql`EXISTS (SELECT 1 FROM subscriptions WHERE seller_id = ${s.sellerId}
        AND connection_id = ${s.connectionId} AND external_subscription_id = ${sub.id})`;
      out = paddleSubscriptionWrites(
        s,
        sub,
        licenseOfSubscription(s.connectionId, sub.id),
        sql`${known} OR ${checkout || sql`0`}`,
      );
    }
  }
  const results = await ctx.d1.batch<QueuedEventRow>([...out, marks.processed()]);
  await enqueueRefundCancellations(ctx, results);
}
