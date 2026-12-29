import { and, eq, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { afterOrder } from "../../billing/follow-up";
import {
  enqueueRefundCancellations,
  type QueuedEventRow,
  recordRefundCancellation,
} from "../../billing/refund-cancellation";
import { type ConnectionRow, checkouts, plans, products, subscriptions } from "../../db/schema";
import { newId } from "../../ids";
import { normalizeKey } from "../../licenses/access";
import { addInterval } from "../../licenses/dates";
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
import { stripeFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import type { EventMarks } from "../adapter";
import { fillCustomerCountry, linkedCustomerId } from "../customer-country";
import type { ProviderMoney } from "../money";
import { PermanentError } from "../plan-changes";
import {
  currencyFactor,
  stripeAmount as providerAmount,
  stripeId,
  stripeReference,
} from "./client";
import {
  retrieveSubscription,
  type StripeScope,
  stripeScope,
  subscriptionWrites,
} from "./subscription";
import {
  charge,
  parseStripeEvent,
  type StripeCharge,
  type StripeCheckout,
  type StripeDispute,
  type StripeInvoice,
  stripeInvoiceParent,
  stripePayload,
} from "./webhook";

interface Paid {
  id: string;
  at: string;
  checkoutId?: string | undefined;
  sessionId?: string | undefined;
  subscriptionId: string | null;
  customerId: string | null;
  email?: string | null | undefined;
  name?: string | null | undefined;
  country?: string | undefined;
  kind: "new" | "renewal" | "upgrade";
  amount: number;
  total: number;
  currency: string;
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const stripeAmount = (value: number, currency: string) =>
  Math.round(value / currencyFactor(currency));
const invoicePaymentsList = z.object({
  data: z.array(
    z.object({ id: stripeId, invoice: stripeReference, amount_paid: providerAmount.nullable() }),
  ),
});

function isBillable(invoice: { total: number; subtotal: number }) {
  return invoice.total > 0 || (invoice.total === 0 && invoice.subtotal > 0);
}

function paidInvoice(invoice: StripeInvoice): Paid | null {
  const details = invoice.parent?.subscription_details;
  const at = invoice.status_transitions.paid_at;
  if (!details || invoice.status !== "paid" || at == null || !isBillable(invoice)) return null;
  const kind =
    invoice.billing_reason === "subscription_create"
      ? "new"
      : invoice.billing_reason === "subscription_cycle"
        ? "renewal"
        : invoice.billing_reason === "subscription_update" && invoice.total > 0
          ? "upgrade"
          : null;
  if (!kind) return null;
  return {
    id: invoice.id,
    at: iso(at),
    checkoutId: details.metadata?.ownkey_checkout_id,
    subscriptionId: details.subscription,
    customerId: invoice.customer ?? null,
    email: invoice.customer_email,
    name: invoice.customer_name,
    country: invoice.customer_address?.country,
    kind,
    amount: Math.max(0, invoice.total_excluding_tax ?? invoice.total),
    total: invoice.total,
    currency: invoice.currency.toUpperCase(),
  };
}

function paidCheckout(session: StripeCheckout, at: string): Paid | null {
  if (
    session.mode !== "payment" ||
    !session.metadata?.ownkey_checkout_id ||
    !session.currency ||
    session.amount_total == null ||
    session.payment_status === "unpaid"
  )
    return null;
  return {
    id: session.payment_intent ?? session.id,
    at,
    sessionId: session.id,
    checkoutId: session.metadata.ownkey_checkout_id,
    subscriptionId: null,
    customerId: session.customer ?? null,
    email: session.customer_details?.email,
    name: session.customer_details?.name,
    country: session.customer_details?.address?.country,
    kind: "new",
    amount: session.amount_total - (session.total_details?.amount_tax ?? 0),
    total: session.amount_total,
    currency: session.currency.toUpperCase(),
  };
}

async function checkoutOf(ctx: OpContext, s: StripeScope, id: string) {
  const [checkout] = await ctx.db
    .select({ checkout: checkouts, plan: plans, keyPrefix: products.keyPrefix })
    .from(checkouts)
    .innerJoin(plans, eq(plans.id, checkouts.planId))
    .innerJoin(
      products,
      and(eq(products.id, plans.productId), eq(products.brandId, checkouts.brandId)),
    )
    .where(
      and(
        eq(checkouts.id, id),
        eq(checkouts.sellerId, s.sellerId),
        eq(checkouts.connectionId, s.connectionId),
      ),
    );
  return checkout;
}

function subscriptionOf(ctx: OpContext, s: StripeScope, id: string) {
  return ctx.db
    .select({
      licenseId: subscriptions.licenseId,
      lemonCutover: sql<string | null>`(
        SELECT original.provider_updated_at FROM subscriptions original JOIN connections c ON c.id = original.connection_id
        WHERE original.id = subscriptions.migrated_from_id AND original.seller_id = ${s.sellerId}
          AND c.seller_id = ${s.sellerId} AND c.provider = 'lemonsqueezy'
      )`,
    })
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

function customerWrites(s: StripeScope, paid: Paid, knownId: SQL, onlyIf: SQL) {
  const email = paid.email?.trim().toLowerCase();
  const linked = paid.customerId ? linkedCustomerId(s, paid.customerId) : sql`NULL`;
  const byEmail = email
    ? sql`(SELECT id FROM customers WHERE seller_id = ${s.sellerId} AND email = ${email})`
    : sql`NULL`;
  const customerId = sql`coalesce(${knownId}, ${linked}, ${byEmail})`;
  const out: Statement[] = [];
  if (email)
    out.push(
      statement(
        s.d1,
        sql`
    INSERT INTO customers (id, seller_id, email, name, country, created_at, updated_at)
    SELECT ${newId("cus")}, ${s.sellerId}, ${email}, ${paid.name ?? null}, ${paid.country ?? null}, ${s.now}, ${s.now}
    WHERE ${onlyIf} AND ${customerId} IS NULL ON CONFLICT (seller_id, email) DO NOTHING`,
      ),
    );
  if (paid.customerId)
    out.push(
      statement(
        s.d1,
        sql`
    INSERT INTO customer_accounts (id, seller_id, connection_id, external_customer_id, customer_id, created_at, updated_at)
    SELECT ${newId("cac")}, ${s.sellerId}, ${s.connectionId}, ${paid.customerId}, ${customerId}, ${s.now}, ${s.now}
    WHERE ${onlyIf} AND ${customerId} IS NOT NULL ON CONFLICT (connection_id, external_customer_id) DO NOTHING`,
      ),
    );
  out.push(
    ...fillCustomerCountry(
      s,
      customerId,
      paid.country,
      sql`${onlyIf} AND (${linked} IS NULL OR ${linked} = ${customerId})`,
    ),
  );
  return { customerId, out };
}

async function applyPaid(
  ctx: OpContext,
  connection: ConnectionRow,
  s: StripeScope,
  paid: Paid,
  at: string,
  marks: EventMarks,
) {
  const existing = paid.subscriptionId
    ? await subscriptionOf(ctx, s, paid.subscriptionId)
    : undefined;
  const lemonCutover = existing?.lemonCutover;
  if (lemonCutover && (paid.kind === "new" || paid.at < lemonCutover)) {
    await marks.processed().run();
    return;
  }
  const possibleFirstCharge =
    paid.kind === "renewal" && !existing?.licenseId && paid.subscriptionId !== null;
  const sale =
    (paid.kind === "new" || possibleFirstCharge) && paid.checkoutId
      ? await checkoutOf(ctx, s, paid.checkoutId)
      : undefined;
  if (paid.kind === "new" && paid.checkoutId && !sale)
    throw new Error("The Stripe checkout is not available yet");
  if (sale && paid.sessionId && sale.checkout.externalCheckoutId !== paid.sessionId) {
    throw new PermanentError("The Stripe Checkout Session does not match the recorded checkout");
  }
  if (
    sale &&
    (sale.checkout.kind === "upgrade" ||
      (sale.plan.interval !== null) !== (paid.subscriptionId !== null))
  ) {
    throw new PermanentError("The Stripe payment does not match the checkout plan");
  }
  if (sale && possibleFirstCharge && paid.subscriptionId) {
    const stripe = await stripeFor(ctx, connection);
    const sessions = await stripe.request(
      "GET",
      "checkout/sessions",
      z.object({
        data: z.array(
          z.object({
            id: stripeId,
            invoice: z
              .object({ status: z.string().nullable(), total: z.int(), subtotal: z.int() })
              .nullish(),
          }),
        ),
      }),
      { subscription: paid.subscriptionId, "expand[0]": "data.invoice", limit: "1" },
    );
    const [session] = sessions.data;
    if (
      !session ||
      session.id !== sale.checkout.externalCheckoutId ||
      session.invoice?.status !== "paid" ||
      session.invoice.total !== 0 ||
      session.invoice.subtotal > 0
    ) {
      throw new Error("The Stripe subscription is awaiting its first paid invoice");
    }
    const history = await stripe.request(
      "GET",
      "invoices",
      z.object({
        has_more: z.boolean(),
        data: z.array(
          z.object({
            id: stripeId,
            created: z.int(),
            billing_reason: z.string().nullish(),
            total: z.int(),
            subtotal: z.int(),
            status_transitions: z.object({ paid_at: z.int().nullish() }),
          }),
        ),
      }),
      {
        subscription: paid.subscriptionId,
        status: "paid",
        limit: "100",
        "created[lte]": String(Date.parse(paid.at) / 1000),
      },
    );
    const first = history.data
      .flatMap((invoice) => {
        const { paid_at: paidAt } = invoice.status_transitions;
        return paidAt != null &&
          isBillable(invoice) &&
          (invoice.billing_reason === "subscription_create" ||
            invoice.billing_reason === "subscription_cycle")
          ? [{ ...invoice, paidAt }]
          : [];
      })
      .sort((a, b) => a.paidAt - b.paidAt || a.created - b.created || a.id.localeCompare(b.id))[0];
    if (history.has_more || first?.id !== paid.id) {
      throw new Error("The first billable Stripe invoice has not been applied yet");
    }
  }
  if (
    sale &&
    existing?.licenseId &&
    existing.licenseId !== (sale.checkout.licenseId ?? `lic_${sale.checkout.id.slice(4)}`)
  ) {
    throw new PermanentError("The Stripe subscription belongs to a different license");
  }
  if (!sale && !existing?.licenseId) {
    if (paid.checkoutId)
      throw new Error("The Stripe subscription is awaiting its first paid invoice");
    await marks.processed().run();
    return;
  }
  if (!sale && paid.kind === "new") paid.kind = "renewal";
  const checkout = sale?.checkout;
  const unpaid = checkout
    ? sql`EXISTS (SELECT 1 FROM checkouts WHERE id = ${checkout.id}
    AND (status <> 'paid' OR EXISTS (SELECT 1 FROM payments WHERE checkout_id = ${checkout.id}
      AND connection_id = ${s.connectionId} AND external_payment_id = ${paid.id})))`
    : sql`1`;
  const license = checkout
    ? sql`(SELECT id FROM licenses WHERE seller_id = ${s.sellerId} AND id = ${checkout.licenseId ?? `lic_${checkout.id.slice(4)}`})`
    : licenseOfSubscription(s.connectionId, paid.subscriptionId ?? "");
  const known = sql`coalesce(${checkout?.customerId ?? null}, (SELECT customer_id FROM licenses WHERE id = ${license}))`;
  const linked = paid.customerId ? linkedCustomerId(s, paid.customerId) : sql`NULL`;
  const checkoutMatchesSubscription =
    checkout && paid.subscriptionId
      ? sql`NOT EXISTS (
      SELECT 1 FROM subscriptions WHERE connection_id = ${s.connectionId} AND external_subscription_id = ${paid.subscriptionId}
        AND (migrated_from_id IS NOT NULL OR (license_id IS NOT NULL
          AND license_id <> ${checkout.licenseId ?? `lic_${checkout.id.slice(4)}`}))
    )`
      : sql`1`;
  const customerMatches = lemonCutover
    ? sql`${known} = ${linked}`
    : sql`(${known} IS NULL OR ${linked} IS NULL OR ${known} = ${linked})`;
  const onlyIf = sql`(${unpaid}) AND (${customerMatches}) AND (${checkoutMatchesSubscription})`;
  const { customerId, out } = customerWrites(s, paid, known, onlyIf);
  if (sale && checkout?.kind === "new") {
    const { plan, keyPrefix } = sale;
    const key = newLicenseKey(keyPrefix);
    const support = plan.supportInterval
      ? addInterval(paid.at, plan.supportInterval, plan.supportIntervalCount ?? 1)
      : null;
    out.push(
      statement(
        s.d1,
        sql`INSERT INTO licenses (id, seller_id, key, key_normalized, product_id,
          plan_id, customer_id, paid_until, support_until, activation_limit, locked_renewal_amount,
          locked_renewal_currency, source, external_order_id, created_at, updated_at)
        SELECT ${`lic_${checkout.id.slice(4)}`}, ${s.sellerId}, ${key}, ${normalizeKey(key)}, ${plan.productId},
          ${plan.id}, ${customerId}, ${paid.at}, ${support}, ${plan.activationLimit},
          ${plan.interval ? checkout.amount : null}, ${plan.interval ? checkout.currency : null},
          'stripe', ${paid.id}, ${s.now}, ${s.now}
        WHERE ${onlyIf} AND ${customerId} IS NOT NULL ON CONFLICT (id) DO NOTHING`,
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
  const amount = stripeAmount(paid.amount, paid.currency);
  const money: ProviderMoney = {
    amount,
    currency: paid.currency,
    taxAmount: stripeAmount(paid.total, paid.currency) - amount,
    feeAmount: null,
    netAmount: null,
    taxBehavior: null,
  };
  out.push(
    insertPayment(
      s.d1,
      {
        id: newId("pay"),
        sellerId: s.sellerId,
        connectionId: s.connectionId,
        customerId,
        license,
        checkoutId: checkout?.id ?? null,
        externalPaymentId: paid.id,
        externalSubscriptionId: paid.subscriptionId,
        externalOrderId: paid.id,
        kind: checkout?.kind === "new" || checkout?.kind === "renewal" ? checkout.kind : paid.kind,
        amount,
        currency: paid.currency,
        money,
        paidAt: paid.at,
        importedAt: null,
        onlyIf: sql`${onlyIf} AND ${license} IS NOT NULL`,
      },
      s.now,
    ),
    ...paymentNotice(s, paid.id),
  );
  // The license may have moved to a plan with another period since the buyer chose this one.
  let period = sale && { interval: sale.plan.interval, count: sale.plan.intervalCount };
  if (paid.subscriptionId) {
    const sub = await retrieveSubscription(await stripeFor(ctx, connection), paid.subscriptionId);
    if (paid.customerId && sub.customer !== paid.customerId)
      throw new PermanentError("Stripe invoice customer differs from its subscription");
    out.push(...subscriptionWrites(s, sub, at, license, sql`${onlyIf} AND ${license} IS NOT NULL`));
    // A new price with another period is invoiced at once, so an earlier invoice was for the old one.
    const recurring =
      sub.latest_invoice === paid.id && sub.items.data.length === 1
        ? sub.items.data[0]?.price.recurring
        : null;
    if (recurring?.interval === "month" || recurring?.interval === "year") {
      period = { interval: recurring.interval, count: recurring.interval_count };
    }
  }
  if (checkout)
    out.push(
      statement(
        s.d1,
        sql`UPDATE checkouts SET status = 'paid', license_id = ${license},
    customer_id = coalesce(customer_id, ${customerId}), updated_at = ${s.now}
    WHERE id = ${checkout.id} AND ${license} IS NOT NULL AND status <> 'paid' AND ${onlyIf}`,
      ),
    );
  const charged = period && {
    ...period,
    paymentId: sql`(SELECT id FROM payments WHERE connection_id = ${s.connectionId}
      AND external_payment_id = ${paid.id})`,
  };
  out.push(...settle(s.d1, license, s.now, charged));
  // Preserve the applied payment if the provider is temporarily unavailable during follow-up.
  await ctx.d1.batch(out);
  const payment = await s.d1
    .prepare("SELECT id FROM payments WHERE connection_id = ? AND external_payment_id = ?")
    .bind(s.connectionId, paid.id)
    .first();
  if (!payment)
    throw new PermanentError(
      "The Stripe payment has no matching customer and license, or the checkout already paid",
    );
  if (paid.kind !== "upgrade")
    await afterOrder(ctx, connection, { orderId: paid.id, subscriptionId: paid.subscriptionId });
  await marks.processed().run();
}

async function adjustmentWrites(
  ctx: OpContext,
  connection: ConnectionRow,
  s: StripeScope,
  object: StripeCharge | StripeDispute,
  at: string,
) {
  const dispute = "charge" in object ? object : null;
  if (
    dispute?.status.startsWith("warning_") ||
    dispute?.status === "won" ||
    dispute?.status === "prevented"
  )
    return [];
  const stripe = await stripeFor(ctx, connection);
  const charged =
    "charge" in object ? await stripe.request("GET", `charges/${object.charge}`, charge) : object;
  if (!charged.payment_intent || charged.amount === 0) return [];
  const refunded = dispute?.amount ?? charged.amount_refunded;
  if (refunded <= 0) return [];
  const { payment_intent: intent } = charged;
  const query = s.d1.prepare(
    "SELECT external_payment_id, license_id, currency, amount + coalesce(tax_amount, 0) AS gross FROM payments WHERE connection_id = ? AND external_payment_id = ?",
  );
  const findPayment = (id: string) =>
    query.bind(s.connectionId, id).first<{
      external_payment_id: string;
      license_id: string;
      currency: string;
      gross: number;
    }>();
  const oneTime = await findPayment(intent);
  const invoicePayments = oneTime
    ? null
    : await stripe.request("GET", "invoice_payments", invoicePaymentsList, {
        "payment[type]": "payment_intent",
        "payment[payment_intent]": intent,
        status: "paid",
        limit: "2",
      });
  if (invoicePayments && invoicePayments.data.length > 1)
    throw new PermanentError("The Stripe charge belongs to more than one invoice");
  const allocation = invoicePayments?.data[0];
  const invoiceId = allocation?.invoice;
  const payment = oneTime ?? (invoiceId ? await findPayment(invoiceId) : null);
  if (!payment) {
    const sessions = await stripe.request(
      "GET",
      "checkout/sessions",
      z.object({
        data: z.array(
          z.object({ metadata: z.object({ ownkey_checkout_id: z.string().optional() }).nullish() }),
        ),
      }),
      { payment_intent: intent, limit: "1" },
    );
    if (sessions.data[0]?.metadata?.ownkey_checkout_id) {
      throw new Error("The Stripe Checkout payment of this adjustment is not recorded yet");
    }
    if (invoiceId) {
      const { parent, billing_reason, status_transitions } = await stripe.request(
        "GET",
        `invoices/${invoiceId}`,
        stripeInvoiceParent,
      );
      const details = parent?.subscription_details;
      if (details) {
        const sub = await subscriptionOf(ctx, s, details.subscription);
        const paidAt = status_transitions?.paid_at;
        if (
          sub?.lemonCutover &&
          (billing_reason === "subscription_create" ||
            (paidAt != null && iso(paidAt) < sub.lemonCutover))
        )
          return [];
        if (sub?.licenseId || details.metadata?.ownkey_checkout_id) {
          throw new Error("The Stripe invoice payment of this adjustment is not recorded yet");
        }
      }
    }
    return [];
  }
  if (
    payment.currency !== charged.currency.toUpperCase() ||
    (dispute && dispute.currency !== charged.currency)
  ) {
    throw new PermanentError("Stripe adjustment currency differs from the original payment");
  }
  const providerTotal = allocation
    ? payment.gross * currencyFactor(payment.currency)
    : charged.amount;
  if (allocation && (allocation.amount_paid !== charged.amount || charged.amount > providerTotal)) {
    throw new PermanentError("The Stripe charge amount does not match the invoice allocation");
  }
  if (allocation && charged.amount < providerTotal) {
    const applied = await stripe.request("GET", "invoice_payments", invoicePaymentsList, {
      invoice: allocation.invoice,
      status: "paid",
      limit: "2",
    });
    if (applied.data.length !== 1 || applied.data[0]?.id !== allocation.id) {
      throw new PermanentError(
        "The Stripe invoice has multiple payments. Review the adjustment in Stripe.",
      );
    }
  }
  const refund: NewRefund = {
    id: newId("ref"),
    sellerId: s.sellerId,
    connectionId: s.connectionId,
    externalPaymentId: payment.external_payment_id,
    externalRefundId: dispute?.id ?? `stripe-refund:${charged.id}:${refunded}`,
    kind: dispute ? "chargeback" : "refund",
    amountMode: "delta",
    refunded,
    providerTotal,
    refundedAt: at,
  };
  return [
    insertRefund(s.d1, refund, s.now),
    ...refundNotice(s, refund.externalRefundId),
    ...recordChargebackPeriod(s.d1, refund),
    ...settle(s.d1, sql`${payment.license_id}`, s.now),
    ...recordRefundCancellation(s.d1, refund, s.now),
  ];
}

export async function applyStripeEvent(
  ctx: OpContext,
  connection: ConnectionRow,
  raw: string | null,
  marks: EventMarks,
) {
  const event = parseStripeEvent(raw ?? "");
  const payload = event && stripePayload(event.type, event.data.object);
  if (!event || !payload || event.livemode !== (connection.mode === "live"))
    throw new PermanentError("Invalid stored Stripe event");
  const s = await stripeScope(ctx, connection);
  const at = iso(event.created);
  let out: Statement[] = [];
  switch (payload.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const paid = paidCheckout(payload.object, at);
      if (paid) return applyPaid(ctx, connection, s, paid, at, marks);
      break;
    }
    case "invoice.paid": {
      const paid = paidInvoice(payload.object);
      if (paid) return applyPaid(ctx, connection, s, paid, at, marks);
      break;
    }
    case "invoice.payment_failed":
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      const details =
        payload.type === "invoice.payment_failed"
          ? payload.object.parent?.subscription_details
          : null;
      const id =
        payload.type === "invoice.payment_failed" ? details?.subscription : payload.object.id;
      const metadata =
        payload.type === "invoice.payment_failed" ? details?.metadata : payload.object.metadata;
      if (!id) break;
      const existing = await subscriptionOf(ctx, s, id);
      if (
        !existing &&
        (!metadata?.ownkey_checkout_id || !(await checkoutOf(ctx, s, metadata.ownkey_checkout_id)))
      )
        break;
      const sub = await retrieveSubscription(await stripeFor(ctx, connection), id);
      out = subscriptionWrites(s, sub, at, sql`${existing?.licenseId ?? null}`);
      break;
    }
    case "customer.updated":
      out = fillCustomerCountry(
        s,
        linkedCustomerId(s, payload.object.id),
        payload.object.address?.country,
      );
      break;
    case "charge.refunded":
    case "charge.dispute.created":
    case "charge.dispute.funds_withdrawn":
      out = await adjustmentWrites(ctx, connection, s, payload.object, at);
      break;
  }
  const results = await ctx.d1.batch<QueuedEventRow>([...out, marks.processed()]);
  await enqueueRefundCancellations(ctx, results);
}
