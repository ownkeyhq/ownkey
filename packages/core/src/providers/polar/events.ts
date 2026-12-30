import { and, desc, eq, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { hasCheckoutOffers } from "../../billing/checkout-offers";
import { recordMailingOptIn } from "../../billing/mailing-opt-in";
import { recordRefundCancellation } from "../../billing/refund-cancellation";
import { subscriptionLinkEligibility } from "../../billing/subscription-link";
import {
  type CheckoutOffer,
  type ConnectionRow,
  checkoutOffers,
  checkouts,
  customers,
  plans,
  products,
  providerPrices,
} from "../../db/schema";
import { cancellationNotice } from "../../emails/reminders";
import { newId } from "../../ids";
import { normalizeKey } from "../../licenses/access";
import { addInterval, isoOf } from "../../licenses/dates";
import { newLicenseKey } from "../../licenses/keys";
import {
  type ChargedPeriod,
  hasPaymentMoneyColumns,
  insertPayment,
  insertRefund,
  isTrialPayment,
  licenseOfSubscription,
  type NewPayment,
  type NewRefund,
  recordChargebackPeriod,
  type Statement,
  settle,
  statement,
} from "../../licenses/ledger";
import { keepsSalesOnly, salesOnlyPlanId } from "../../licenses/sales-only";
import {
  type GraceSnapshotColumns,
  graceSnapshotColumns,
  graceSnapshotWrite,
} from "../../licenses/subscription-grace";
import {
  noticesReady,
  paymentNotice,
  refundNotice,
  subscriptionNotices,
} from "../../notifications/notices";
import { polarFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { withProductFields } from "../../ops/shared";
import { countryCode, fillCustomerCountry, linkedCustomerId } from "../customer-country";
import { email } from "../lemonsqueezy/records";
import { currencyCode, minorUnits, type TaxBehavior } from "../money";
import { PermanentError, planChangeRecords, UnmappedPlanError } from "../plan-changes";
import { polarChargeback } from "./disputes";
import { polarPaymentMoney } from "./money";

const time = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "a date");
const metadata = z.record(z.string(), z.unknown()).default({});
export const checkoutOffersMetadataKey = "ownkey_checkout_offers";
const ownkeyCheckoutId = z.string().regex(/^chk_[0-9a-z]{1,40}$/);
const billingAddress = z.object({ country: countryCode }).nullish().catch(undefined);

const polarCustomer = z.object({
  id: z.string().min(1).max(100),
  email: z.string().max(320).nullable().optional(),
  name: z.string().max(300).nullable().optional(),
  external_id: z.string().max(200).nullable().optional(),
  billing_address: billingAddress,
});

export const polarSubscription = z.object({
  id: z.string().min(1).max(100),
  status: z.string().max(40),
  amount: z.number().int(),
  currency: z.string().min(3).max(3),
  current_period_end: time.nullable(),
  trial_start: time.nullable().optional(),
  trial_end: time.nullable().optional(),
  cancel_at_period_end: z.boolean(),
  ended_at: time.nullable().optional(),
  created_at: time,
  modified_at: time.nullable().optional(),
  product_id: z.string().max(100),
  checkout_id: z.string().max(100).nullable().optional(),
  metadata,
});
export type PolarSubscription = z.output<typeof polarSubscription>;

export const polarOrder = z.object({
  id: z.string().min(1).max(100),
  created_at: time,
  modified_at: time.nullable().optional(),
  status: z.string().max(40),
  paid: z.boolean(),
  net_amount: z.number().int(),
  tax_amount: z.unknown().optional(),
  platform_fee_amount: z.unknown().optional(),
  platform_fee_currency: z.unknown().optional(),
  applied_balance_amount: z.unknown().optional(),
  billing_address: billingAddress,
  refunded_amount: z.number().int(),
  currency: z.string().min(3).max(3),
  billing_reason: z.string().max(60),
  product_id: z.string().max(100).nullable(),
  subscription_id: z.string().max(100).nullable(),
  checkout_id: z.string().max(100).nullable().optional(),
  metadata,
  custom_field_data: z.record(z.string(), z.unknown()).nullish().catch(undefined),
  customer: polarCustomer,
  subscription: polarSubscription.nullable().optional(),
});
type PolarOrder = z.output<typeof polarOrder>;

export interface PolarWebhook {
  type: string;
  timestamp?: string;
  data: Record<string, unknown>;
  provider?: string;
  provider_subscription_id?: string;
}

export function parsePolarWebhook(raw: string): PolarWebhook | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  const b = body as Partial<PolarWebhook> | null;
  if (
    typeof b !== "object" ||
    b === null ||
    typeof b.type !== "string" ||
    b.type.length > 100 ||
    typeof b.data !== "object" ||
    b.data === null
  ) {
    return null;
  }
  return b as PolarWebhook;
}

interface Scope {
  d1: D1Database;
  sellerId: string;
  connectionId: string;
  now: string;
  notices?: boolean;
  graceColumns?: GraceSnapshotColumns;
  salesOnly?: boolean;
  /** The customer whose checkout or license the order pays for. */
  buyer?: SQL;
}

interface PlanRef {
  id: string;
  productId: string;
  brandId: string;
  keyPrefix: string | null;
  activationLimit: number | null;
  renewalAmount: number | null;
  currency: string | null;
  interval: "month" | "year" | null;
  intervalCount: number;
  supportInterval: "month" | "year" | null;
  supportIntervalCount: number | null;
  salesOnly: boolean;
}

async function planRef(ctx: OpContext, where: SQL): Promise<PlanRef | null> {
  const [row] = await withProductFields(({ salesOnly }) =>
    ctx.db
      .select({
        id: plans.id,
        productId: plans.productId,
        brandId: products.brandId,
        keyPrefix: products.keyPrefix,
        activationLimit: plans.activationLimit,
        renewalAmount: plans.renewalAmount,
        currency: plans.currency,
        interval: plans.interval,
        intervalCount: plans.intervalCount,
        supportInterval: plans.supportInterval,
        supportIntervalCount: plans.supportIntervalCount,
        salesOnly,
      })
      .from(plans)
      .innerJoin(products, eq(products.id, plans.productId))
      .where(where)
      .limit(1),
  );
  return row ?? null;
}

async function planOfPolarProduct(
  ctx: OpContext,
  connectionId: string,
  productId: string,
  currentPlanId?: string,
): Promise<(PlanRef & { fromEarlierProduct: boolean }) | null> {
  const query = ctx.db
    .select({ planId: providerPrices.planId, kind: providerPrices.kind })
    .from(providerPrices)
    .where(
      and(
        eq(providerPrices.connectionId, connectionId),
        currentPlanId === undefined
          ? eq(providerPrices.kind, "new")
          : or(
              eq(providerPrices.kind, "new"),
              and(eq(providerPrices.kind, "renewal"), eq(providerPrices.planId, currentPlanId)),
            ),
        eq(providerPrices.externalProductId, productId),
      ),
    );
  const [price, alternative] =
    currentPlanId === undefined
      ? await query.limit(1)
      : await query
          .groupBy(providerPrices.planId, providerPrices.kind)
          .orderBy(
            desc(eq(providerPrices.planId, currentPlanId)),
            desc(eq(providerPrices.kind, "new")),
          )
          .limit(2);
  if (alternative && price?.planId !== currentPlanId) {
    throw new UnmappedPlanError(`Polar product ${productId} maps to more than one plan in Ownkey`);
  }
  if (!price) return null;
  const plan = await planRef(ctx, eq(plans.id, price.planId));
  return plan && { ...plan, fromEarlierProduct: price.kind === "renewal" };
}

/** The billing period of a Polar product, or null when its plans have none or do not agree on one. */
async function productPeriod(ctx: OpContext, connectionId: string, productId: string | null) {
  if (productId === null) return null;
  const periods = await ctx.db
    .selectDistinct({ interval: plans.interval, intervalCount: plans.intervalCount })
    .from(providerPrices)
    .innerJoin(plans, eq(plans.id, providerPrices.planId))
    .where(
      and(
        eq(providerPrices.connectionId, connectionId),
        eq(providerPrices.externalProductId, productId),
      ),
    )
    .limit(2);
  return periods.length === 1 && periods[0]?.interval ? periods[0] : null;
}

interface Sold {
  /** Without a mapping, the sales-only plan the subscription paid for last. */
  plan: PlanRef | null;
  unmapped: boolean;
  /** The order was recorded before. */
  recorded: boolean;
  /** The subscription paid before, for a sales-only plan or a key it left, and renews no key. */
  withoutLicense: boolean;
}

/** What an order or a subscription update sells, by its own record, its history and the mapping. */
async function soldPlan(
  ctx: OpContext,
  s: Scope,
  sold: {
    subscriptionId: string | null;
    productId: string | null;
    order?: { id: string; paidAt: string };
  },
): Promise<Sold | null> {
  if (!s.salesOnly) return null;
  const paidAt = sold.order?.paidAt ?? null;
  const payment = sql`SELECT p.id FROM payments p WHERE p.connection_id = ${s.connectionId}
    AND p.external_subscription_id = ${sold.subscriptionId} AND p.id IS NOT own.id`;
  const planOfLicense = (license: string) =>
    sql`(SELECT plan_id FROM licenses WHERE id = ${sql.raw(license)})`;
  const history = await statement(
    s.d1,
    sql`SELECT own.plan_id AS ownPlanId, ${planOfLicense("own.license_id")} AS ownKeyPlanId,
        previous.plan_id AS salePlanId,
        coalesce(previous.plan_id, ${planOfLicense("sub.license_id")},
          ${planOfLicense("previous.license_id")}, ${planOfLicense("keyed.license_id")}) AS currentPlanId,
        sub.license_id IS NULL
          AND (previous.plan_id IS NOT NULL OR (sub.id IS NOT NULL AND keyed.id IS NOT NULL)) AS withoutLicense
      FROM (SELECT 1)
      LEFT JOIN payments own ON own.connection_id = ${s.connectionId}
        AND own.external_payment_id = ${sold.order?.id ?? null}
      LEFT JOIN payments previous ON previous.id = (${payment}
        AND (p.plan_id IS NOT NULL OR p.license_id IS NOT NULL)
        AND (${paidAt} IS NULL OR p.paid_at <= ${paidAt}) ORDER BY p.paid_at DESC, p.id DESC LIMIT 1)
      LEFT JOIN payments keyed ON keyed.id = (${payment}
        AND p.license_id IS NOT NULL ORDER BY p.paid_at DESC, p.id DESC LIMIT 1)
      LEFT JOIN subscriptions sub ON sub.connection_id = ${s.connectionId}
        AND sub.external_subscription_id = ${sold.subscriptionId}`,
  ).first<{
    ownPlanId: string | null;
    ownKeyPlanId: string | null;
    salePlanId: string | null;
    currentPlanId: string | null;
    withoutLicense: number;
  }>();
  if (!history) throw new Error("no answer about the subscription's payments");
  const { ownPlanId, ownKeyPlanId, salePlanId, currentPlanId } = history;
  // A recorded order keeps its plan, whatever its Polar product sells now.
  const recordedPlanId = ownPlanId ?? ownKeyPlanId;
  if (recordedPlanId !== null) {
    const plan = await planRef(ctx, eq(plans.id, recordedPlanId));
    return {
      plan: plan && { ...plan, salesOnly: ownPlanId !== null },
      unmapped: false,
      recorded: true,
      withoutLicense: false,
    };
  }
  const mapped =
    sold.productId === null
      ? null
      : await planOfPolarProduct(
          ctx,
          s.connectionId,
          sold.productId,
          currentPlanId ?? undefined,
        ).catch((error: unknown) => {
          if (!(error instanceof UnmappedPlanError)) throw error;
          return null;
        });
  return {
    plan: mapped ?? (salePlanId === null ? null : await planRef(ctx, eq(plans.id, salePlanId))),
    unmapped: mapped === null && sold.productId !== null,
    recorded: false,
    withoutLicense: history.withoutLicense === 1,
  };
}

/** The key this subscription paid for on a plan, also after it moved to another product. */
function keyOfPlan(s: Scope, subscriptionId: string, planId: string, paidAt: string): SQL {
  return sql`(SELECT p.license_id FROM payments p JOIN licenses l ON l.id = p.license_id
    WHERE p.connection_id = ${s.connectionId} AND p.external_subscription_id = ${subscriptionId}
      AND l.plan_id = ${planId}
    ORDER BY p.paid_at > ${paidAt}, p.paid_at DESC, p.id DESC LIMIT 1)`;
}

/** Whether a sales-only order came after this one, so this one's key no longer renews with it. */
function soldOnLater(s: Scope, subscriptionId: string, paidAt: string): SQL {
  if (!s.salesOnly) return sql`0`;
  return sql`EXISTS (SELECT 1 FROM payments p WHERE p.connection_id = ${s.connectionId}
    AND p.external_subscription_id = ${subscriptionId} AND p.plan_id IS NOT NULL AND p.paid_at > ${paidAt})`;
}

/** The sales-only plan of an order's embedded snapshot, which may be on another product by now. */
function planOfSnapshot(order: PolarOrder, sub: PolarSubscription, planId: string): string | null {
  return order.product_id === null || order.product_id === sub.product_id ? planId : null;
}

type CheckoutRow = typeof checkouts.$inferSelect;

async function checkoutOf(
  ctx: OpContext,
  connection: ConnectionRow,
  meta: Record<string, unknown>,
  providerCheckoutId: string | null | undefined,
): Promise<CheckoutRow | null> {
  const byId = ownkeyCheckoutId.safeParse(meta.ownkey_checkout_id).data ?? null;
  if (byId === null && !providerCheckoutId) return null;
  const [row] = await ctx.db
    .select()
    .from(checkouts)
    .where(
      and(
        byId !== null
          ? eq(checkouts.id, byId)
          : eq(checkouts.externalCheckoutId, providerCheckoutId as string),
        eq(checkouts.sellerId, connection.sellerId),
        eq(checkouts.connectionId, connection.id),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function paidCheckout(
  ctx: OpContext,
  connection: ConnectionRow,
  order: PolarOrder,
): Promise<{ checkout: CheckoutRow | null; offer: CheckoutOffer | null }> {
  const initial =
    order.billing_reason === "purchase" || order.billing_reason === "subscription_create";
  const metadata =
    initial && order.metadata.ownkey_checkout_id === undefined
      ? (order.subscription?.metadata ?? order.metadata)
      : order.metadata;
  const providerId = order.checkout_id ?? (initial ? order.subscription?.checkout_id : null);
  let checkout = await checkoutOf(ctx, connection, metadata, providerId);
  if (!initial) {
    return { checkout, offer: null };
  }

  const localId = metadata.ownkey_checkout_id;
  const marked =
    Object.hasOwn(order.metadata, checkoutOffersMetadataKey) ||
    Object.hasOwn(order.subscription?.metadata ?? {}, checkoutOffersMetadataKey);
  const validLocalId = ownkeyCheckoutId.safeParse(localId).data;
  if (providerId && localId !== undefined && providerId !== checkout?.externalCheckoutId) {
    const byProvider = await checkoutOf(ctx, connection, {}, providerId);
    if (byProvider?.id === localId) checkout = byProvider;
    else if (byProvider && byProvider.kind !== "upgrade") {
      throw new PermanentError("Paid order checkout identities disagree");
    }
  }
  if (!checkout) {
    if (marked && !validLocalId && !providerId) {
      throw new PermanentError("Paid offer has no checkout identity");
    }
    if (marked || validLocalId) throw new Error("Paid order checkout is not available yet");
    return { checkout, offer: null };
  }
  if (checkout.kind === "upgrade") {
    if (marked) {
      throw new PermanentError("Paid offer did not match a purchase or renewal checkout");
    }
    return { checkout, offer: null };
  }
  if (
    (localId !== undefined && localId !== checkout.id) ||
    (providerId != null && providerId !== checkout.externalCheckoutId)
  ) {
    throw new PermanentError("Paid order checkout identities disagree");
  }

  const snapshot = await checkoutOfferSnapshot(ctx, checkout);
  if (!snapshot) {
    if (marked) throw new Error("Paid checkout offers are not available yet");
    return { checkout, offer: null };
  }
  const productId =
    checkout.kind === "renewal"
      ? (order.product_id ?? order.subscription?.product_id ?? null)
      : order.product_id;
  const offer =
    productId === null && checkout.kind === "new" && snapshot.offers.length === 1
      ? snapshot.offers[0]
      : snapshot.offers.find((offered) => offered.productId === productId);
  if (!offer || offer.currency !== currencyCode(order.currency)) {
    throw new PermanentError("Paid order did not select an offered product and currency");
  }
  if (checkout.status === "paid" && offer.planId !== checkout.planId) {
    throw new PermanentError("Paid order selection differs from the recorded plan");
  }
  return { checkout, offer };
}

async function checkoutOfferSnapshot(ctx: OpContext, checkout: CheckoutRow) {
  if (!(await hasCheckoutOffers(ctx.d1))) return undefined;
  const [snapshot] = await ctx.db
    .select()
    .from(checkoutOffers)
    .where(and(eq(checkoutOffers.id, checkout.id), eq(checkoutOffers.sellerId, checkout.sellerId)));
  return snapshot;
}

async function renewalKeepsPlan(
  s: Scope,
  sub: PolarSubscription,
  checkout: CheckoutRow | null,
  planId: string,
) {
  if (!(await hasCheckoutOffers(s.d1))) return false;
  const knownCheckout = checkout?.kind === "renewal" ? checkout.id : null;
  const match = await statement(
    s.d1,
    sql`SELECT 1 FROM checkout_offers o JOIN checkouts c ON c.id = o.id
      WHERE c.id IN (
        SELECT ${knownCheckout}
        UNION ALL
        SELECT p.checkout_id FROM payments p
        WHERE p.connection_id = ${s.connectionId} AND p.external_subscription_id = ${sub.id}
          AND p.seller_id = ${s.sellerId} AND p.checkout_id IS NOT NULL
      )
        AND c.seller_id = ${s.sellerId} AND c.connection_id = ${s.connectionId}
        AND c.kind = 'renewal' AND c.plan_id = ${planId}
        AND json_extract(o.offers, '$[0].productId') = ${sub.product_id}
      LIMIT 1`,
  ).first();
  return match !== null;
}

function statusOf(sub: PolarSubscription): "active" | "past_due" | "canceled" | "ended" {
  switch (sub.status) {
    case "past_due":
    case "unpaid":
    case "paused":
    case "incomplete":
      return "past_due";
    case "canceled":
    case "incomplete_expired":
      return "ended";
    default:
      return sub.cancel_at_period_end ? "canceled" : "active";
  }
}

function snapshotTime(sub: PolarSubscription): string {
  return isoOf(sub.modified_at ?? sub.created_at);
}

function polarSubscriptionNotices(s: Scope, sub: PolarSubscription, onlyIf?: SQL) {
  return subscriptionNotices(
    s,
    sub.id,
    {
      canceled: sub.cancel_at_period_end || sub.status === "canceled",
      failed: sub.status === "past_due" || sub.status === "unpaid",
    },
    snapshotTime(sub),
    onlyIf,
  );
}

function subscriptionSnapshot(
  s: Scope,
  sub: PolarSubscription,
  license: SQL,
  onlyIf: SQL,
  salesOnlyPlanId: string | null = null,
): Statement[] {
  const plan = s.salesOnly
    ? {
        column: sql`, plan_id`,
        value: sql`, ${salesOnlyPlanId}`,
        update: sql`, plan_id = excluded.plan_id`,
      }
    : { column: sql``, value: sql``, update: sql`` };
  const status = statusOf(sub);
  const at = snapshotTime(sub);
  const grace = graceSnapshotWrite(
    s,
    sub.id,
    at,
    status !== "active" && sub.status !== "past_due",
    onlyIf,
  );
  return [
    ...grace.before,
    statement(
      s.d1,
      sql`INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id,
          status, cancel_at_period_end, amount, currency, current_period_end, provider_updated_at,
          created_at, updated_at ${grace.columns}${plan.column})
        SELECT ${newId("sub")}, ${s.sellerId}, ${license}, ${s.connectionId}, ${sub.id}, ${status},
          ${sub.cancel_at_period_end ? 1 : 0}, ${sub.amount}, ${sub.currency.toUpperCase()},
          ${sub.current_period_end === null ? null : isoOf(sub.current_period_end)},
          ${at}, ${s.now}, ${s.now} ${grace.values}${plan.value}
        WHERE ${onlyIf}
        ON CONFLICT (connection_id, external_subscription_id) DO UPDATE SET
          status = excluded.status,
          cancel_at_period_end = excluded.cancel_at_period_end,
          amount = excluded.amount,
          currency = excluded.currency,
          current_period_end = excluded.current_period_end,
          provider_updated_at = excluded.provider_updated_at,
          license_id = coalesce(subscriptions.license_id, excluded.license_id),
          updated_at = excluded.updated_at${plan.update}
        WHERE subscriptions.provider_updated_at IS NULL
          OR subscriptions.provider_updated_at < excluded.provider_updated_at
          OR (subscriptions.provider_updated_at = excluded.provider_updated_at
            AND excluded.status = 'ended' AND subscriptions.status <> 'ended')`,
    ),
  ];
}

export function subscriptionRecords(
  s: Scope,
  sub: PolarSubscription,
  license: SQL,
  onlyIf: SQL = sql`1`,
  charged?: ChargedPeriod,
): Statement[] {
  return [
    ...subscriptionSnapshot(s, sub, license, onlyIf),
    ...subscriptionLinkRecords(s, sub.id, license, onlyIf, charged),
  ];
}

export function subscriptionLinkRecords(
  s: Scope,
  externalId: string,
  license: SQL,
  onlyIf: SQL = sql`1`,
  charged?: ChargedPeriod,
): Statement[] {
  const attachedLicense = sql`(SELECT ${licenseOfSubscription(s.connectionId, externalId)} WHERE ${onlyIf})`;
  // The newest snapshot decides: an older one cannot tie a key to a subscription that left it.
  const licensed = s.salesOnly ? sql`plan_id IS NULL` : sql`1`;
  return [
    statement(
      s.d1,
      sql`UPDATE subscriptions SET license_id = ${license}, updated_at = ${s.now}
        WHERE connection_id = ${s.connectionId} AND external_subscription_id = ${externalId}
          AND license_id IS NULL AND ${license} IS NOT NULL AND ${licensed} AND ${onlyIf}`,
    ),
    statement(
      s.d1,
      sql`UPDATE payments SET license_id = ${attachedLicense},
          customer_id = (SELECT customer_id FROM licenses WHERE id = ${attachedLicense}),
          updated_at = ${s.now}
        WHERE connection_id = ${s.connectionId} AND license_id IS NULL
          AND external_subscription_id = ${externalId}
          AND ${salesOnlyPlanId()} IS NULL
          AND ${attachedLicense} IS NOT NULL`,
    ),
    ...settle(s.d1, attachedLicense, s.now, charged),
  ];
}

/**
 * Records a subscription to a sales-only product. A key it paid for before keeps its paid time and
 * no longer renews with it.
 */
function salesOnlySubscriptionRecords(
  s: Scope,
  sub: PolarSubscription,
  planId: string,
): Statement[] {
  return [
    statement(
      s.d1,
      sql`UPDATE subscriptions SET license_id = NULL, plan_id = ${planId}, updated_at = ${s.now}
        WHERE connection_id = ${s.connectionId} AND external_subscription_id = ${sub.id}
          AND (license_id IS NOT NULL OR plan_id IS NOT ${planId})
          AND (provider_updated_at IS NULL OR provider_updated_at <= ${snapshotTime(sub)})`,
    ),
    ...subscriptionSnapshot(s, sub, sql`NULL`, sql`1`, planId),
  ];
}

/**
 * The external ID names who opened the checkout that created this Polar customer. Polar reuses it
 * for everyone who types its email, so the email of the order decides when it has one.
 */
function customerOf(s: Scope, c: z.output<typeof polarCustomer>): SQL {
  const mail = email(c.email);
  const external = c.external_id && /^cus_[0-9a-z]{1,40}$/.test(c.external_id);
  const byExternal = external
    ? sql`(SELECT id FROM customers WHERE seller_id = ${s.sellerId} AND id = ${c.external_id})`
    : sql`NULL`;
  const byAccount = linkedCustomerId(s, c.id);
  const byEmail = sql`(SELECT id FROM customers WHERE seller_id = ${s.sellerId} AND email = ${mail})`;
  const found = external && mail !== null ? byEmail : sql`${byAccount}, ${byExternal}, ${byEmail}`;
  return sql`coalesce(${s.buyer ?? sql`NULL`}, ${found})`;
}

async function resolveHostedRecipient(
  ctx: OpContext,
  connection: ConnectionRow,
  s: Scope,
  customer: z.output<typeof polarCustomer>,
) {
  const [linked] = await ctx.db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.sellerId, s.sellerId), eq(customers.id, customerOf(s, customer))))
    .limit(1);
  if (linked) return customer;

  const polar = await polarFor(ctx, connection);
  const profile = polarCustomer.parse(
    await polar.request("GET", `/v1/customers/${encodeURIComponent(customer.id)}`),
  );
  if (profile.id !== customer.id || email(profile.email) === null) {
    throw new PermanentError("Paid checkout has no buyer email");
  }
  return {
    ...customer,
    email: profile.email,
    billing_address: customer.billing_address?.country
      ? customer.billing_address
      : profile.billing_address,
  };
}

function customerRecords(
  s: Scope,
  c: z.output<typeof polarCustomer>,
  country: string | undefined,
): Statement[] {
  const mail = email(c.email);
  const customerId = customerOf(s, c);
  const out: Statement[] = [];
  if (mail !== null) {
    out.push(
      statement(
        s.d1,
        sql`INSERT INTO customers (id, seller_id, email, name, country, created_at, updated_at)
          SELECT ${newId("cus")}, ${s.sellerId}, ${mail}, ${c.name ?? null},
            ${country ?? null}, ${s.now}, ${s.now}
          WHERE ${customerId} IS NULL
          ON CONFLICT (seller_id, email) DO NOTHING`,
      ),
    );
  }
  out.push(
    statement(
      s.d1,
      sql`INSERT INTO customer_accounts (id, seller_id, customer_id, connection_id, external_customer_id, created_at, updated_at)
        SELECT ${newId("cac")}, ${s.sellerId}, id, ${s.connectionId}, ${c.id}, ${s.now}, ${s.now}
        FROM customers WHERE seller_id = ${s.sellerId} AND id = ${customerId}
          AND (${mail} IS NULL OR email = ${mail} OR id = ${c.external_id ?? null})
        ON CONFLICT (connection_id, external_customer_id) DO UPDATE
          SET customer_id = excluded.customer_id, updated_at = excluded.updated_at
          WHERE customer_accounts.customer_id = ${c.external_id ?? null}
            AND customer_accounts.customer_id <> excluded.customer_id
            AND EXISTS (SELECT 1 FROM customers WHERE id = excluded.customer_id AND email = ${mail})`,
    ),
    ...fillCustomerCountry(
      s,
      customerId,
      country,
      sql`${customerId} = ${linkedCustomerId(s, c.id)}`,
    ),
  );
  return out;
}

function licenseOfPolarOrder(sellerId: string, orderId: string): SQL {
  return sql`(SELECT id FROM licenses WHERE seller_id = ${sellerId} AND source = 'polar' AND external_order_id = ${orderId} ORDER BY created_at, id LIMIT 1)`;
}

function issueLicense(
  s: Scope,
  order: PolarOrder,
  plan: PlanRef,
  paidAt: string,
  unless: SQL = sql`NULL`,
): Statement[] {
  const key = newLicenseKey(plan.keyPrefix);
  const support =
    plan.supportInterval === null
      ? null
      : addInterval(paidAt, plan.supportInterval, plan.supportIntervalCount ?? 1);
  const license = licenseOfPolarOrder(s.sellerId, order.id);
  return [
    statement(
      s.d1,
      sql`INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id,
          paid_until, support_until, activation_limit, locked_renewal_amount, locked_renewal_currency,
          source, external_order_id, created_at, updated_at)
        SELECT ${newId("lic")}, ${s.sellerId}, ${key}, ${normalizeKey(key)}, ${plan.productId}, ${plan.id},
          ${customerOf(s, order.customer)}, ${paidAt}, ${support}, ${plan.activationLimit},
          ${plan.renewalAmount}, ${plan.currency}, 'polar', ${order.id}, ${s.now}, ${s.now}
        WHERE ${customerOf(s, order.customer)} IS NOT NULL AND ${license} IS NULL
          AND ${unless} IS NULL`,
    ),
    statement(
      s.d1,
      sql`INSERT INTO emails (id, seller_id, customer_id, template, "to", status, dedupe_key, brand_id,
          license_id, created_at, updated_at)
        SELECT ${newId("eml")}, l.seller_id, l.customer_id, 'license_issued', c.email, 'queued',
          'license_issued:' || l.id, ${plan.brandId}, l.id, ${s.now}, ${s.now}
        FROM licenses l JOIN customers c ON c.id = l.customer_id
        WHERE l.id = ${license}
        ON CONFLICT (seller_id, dedupe_key) DO NOTHING`,
    ),
  ];
}

export interface OrderFollowUp {
  orderId: string;
  subscriptionId: string | null;
}

export interface AppliedEvent {
  statements: Statement[];
  followUp: OrderFollowUp | null;
  failure?: string;
  processedWhen?: SQL | undefined;
}

const paymentKinds = new Map<string, NewPayment["kind"]>([
  ["purchase", "new"],
  ["subscription_create", "new"],
  ["subscription_cycle", "renewal"],
  ["subscription_meter_cycle", "renewal"],
  ["subscription_update", "upgrade"],
]);

function orderPayment(
  s: Scope,
  order: PolarOrder,
  money: ReturnType<typeof polarPaymentMoney>,
  p: Pick<NewPayment, "license" | "kind" | "importedAt" | "salesOnlyPlanId" | "checkoutId">,
  moneyColumns = true,
): Statement {
  return insertPayment(
    s.d1,
    {
      ...p,
      id: newId("pay"),
      sellerId: s.sellerId,
      connectionId: s.connectionId,
      customerId: customerOf(s, order.customer),
      externalPaymentId: order.id,
      externalSubscriptionId: order.subscription_id,
      externalOrderId: order.id,
      amount: money.amount ?? order.net_amount,
      currency: money.currency ?? order.currency.toUpperCase(),
      money: moneyColumns ? money : null,
      paidAt: isoOf(order.created_at),
    },
    s.now,
  );
}

/** A sales-only order from before Ownkey heard of it: recorded without a sale notification. */
export function pastSaleRecords(
  s: Scope,
  order: PolarOrder,
  planId: string,
  /** The sales-only plan of the embedded subscription, when it may be on another Polar product. */
  currentPlanId?: string,
): Statement[] {
  const kind = paymentKinds.get(order.billing_reason);
  if (!kind) throw new PermanentError(`order ${order.id}: billing reason ${order.billing_reason}`);
  const sub = order.subscription;
  return [
    ...customerRecords(
      s,
      order.customer,
      order.customer.billing_address?.country ?? order.billing_address?.country,
    ),
    orderPayment(s, order, polarPaymentMoney(order), {
      license: sql`NULL`,
      kind,
      importedAt: s.now,
      salesOnlyPlanId: planId,
    }),
    // A stored subscription stays as its events left it, so none of their notifications is lost.
    ...(sub
      ? subscriptionSnapshot(
          s,
          sub,
          sql`NULL`,
          sql`NOT EXISTS (SELECT 1 FROM subscriptions WHERE connection_id = ${s.connectionId}
            AND external_subscription_id = ${sub.id})`,
          currentPlanId ?? planOfSnapshot(order, sub, planId),
        )
      : []),
  ];
}

/** Null without a refund. The provider reports the total refunded so far. */
export function orderRefund(s: Scope, order: PolarOrder): NewRefund | null {
  if (order.refunded_amount <= 0) return null;
  return {
    id: newId("ref"),
    sellerId: s.sellerId,
    connectionId: s.connectionId,
    externalPaymentId: order.id,
    externalRefundId: `order:${order.id}:refunded:${order.refunded_amount}`,
    kind: "refund",
    refunded: order.refunded_amount,
    providerTotal: order.net_amount,
    refundedAt: isoOf(order.modified_at ?? order.created_at),
  };
}

const checkoutTax = z.object({
  id: z.uuid(),
  status: z.literal("succeeded"),
  tax_behavior: z.enum(["exclusive", "inclusive"]),
  net_amount: z.int().nonnegative(),
  tax_amount: z.int().nonnegative(),
  currency: z.string().regex(/^[A-Za-z]{3}$/),
});

async function checkoutTaxBehavior(
  ctx: OpContext,
  connection: ConnectionRow,
  order: PolarOrder,
): Promise<TaxBehavior | null> {
  if (order.billing_reason !== "purchase" && order.billing_reason !== "subscription_create") {
    return null;
  }
  const id = checkoutTax.shape.id.safeParse(order.checkout_id);
  if (!id.success || minorUnits(order.tax_amount) === null) return null;

  try {
    const polar = await polarFor(ctx, connection);
    const checkout = checkoutTax.safeParse(
      await polar.request("GET", `/v1/checkouts/${id.data}`, undefined, AbortSignal.timeout(2000)),
    );
    if (
      checkout.success &&
      checkout.data.id === id.data &&
      checkout.data.net_amount === order.net_amount &&
      checkout.data.tax_amount === order.tax_amount &&
      currencyCode(checkout.data.currency) === currencyCode(order.currency)
    ) {
      return checkout.data.tax_behavior;
    }
  } catch {
    return null;
  }
  return null;
}

async function orderPaid(
  ctx: OpContext,
  connection: ConnectionRow,
  scope: Scope,
  reported: PolarOrder,
) {
  if (!reported.paid) return { statements: [], followUp: null };
  const { checkout, offer } = await paidCheckout(ctx, connection, reported);
  const order =
    checkout?.kind === "new" &&
    checkout.customerId === null &&
    email(reported.customer.email) === null
      ? {
          ...reported,
          customer: await resolveHostedRecipient(ctx, connection, scope, reported.customer),
        }
      : reported;
  const paidAt = isoOf(order.created_at);
  const renewalCheckout = checkout?.kind === "renewal" && checkout.licenseId !== null;
  const cycle = order.billing_reason === "subscription_cycle";
  const upgrade = order.billing_reason === "subscription_update";
  const metered = order.billing_reason === "subscription_meter_cycle";
  const orderKind = paymentKinds.get(order.billing_reason);
  const ofSubscription = (cycle || upgrade || metered) && order.subscription_id !== null;
  const subscriber =
    ofSubscription && order.subscription_id !== null
      ? sql`(SELECT customer_id FROM licenses
          WHERE id = ${licenseOfSubscription(connection.id, order.subscription_id)})`
      : sql`NULL`;
  const s: Scope = {
    ...scope,
    buyer: sql`coalesce((SELECT customer_id FROM payments
      WHERE connection_id = ${connection.id} AND external_payment_id = ${order.id}),
      ${subscriber}, ${checkout?.customerId ?? null})`,
  };
  const sold =
    renewalCheckout && !ofSubscription
      ? null
      : await soldPlan(ctx, s, {
          order: { id: order.id, paidAt },
          subscriptionId: order.subscription_id,
          // An Ownkey checkout sold the plan it was opened for.
          productId:
            checkout && !ofSubscription
              ? null
              : (order.product_id ?? order.subscription?.product_id ?? null),
        });
  let sale = sold?.plan?.salesOnly ? sold.plan : null;
  if (!orderKind || (metered && !sale)) {
    throw new PermanentError(`order ${order.id}: billing reason ${order.billing_reason}`);
  }
  if (sale && sold?.unmapped) {
    throw new PermanentError(`order ${order.id}: product ${order.product_id} has no plan`);
  }

  const out = customerRecords(
    s,
    order.customer,
    order.customer.billing_address?.country ?? order.billing_address?.country,
  );
  // This payment renews the key the subscription had on this plan, or issues its first one.
  const firstLicensed = ofSubscription && !sale && sold?.withoutLicense ? sold.plan : null;
  let license = sql`NULL`;
  let paidThrough: { endsAt: SQL | string | null } | null = null;
  if (sale) {
    // Nothing to issue.
  } else if (renewalCheckout && !firstLicensed) {
    license = sql`(SELECT id FROM licenses WHERE seller_id = ${s.sellerId} AND id = ${checkout.licenseId})`;
  } else if (ofSubscription && order.subscription_id !== null && !firstLicensed) {
    // The subscription may have left its key since the read above.
    license = sold?.plan
      ? sql`coalesce(${licenseOfSubscription(connection.id, order.subscription_id)},
          ${keyOfPlan(s, order.subscription_id, sold.plan.id, paidAt)})`
      : licenseOfSubscription(connection.id, order.subscription_id);
  } else {
    const plan = firstLicensed
      ? firstLicensed
      : checkout === null
        ? order.product_id === null
          ? null
          : (sold?.plan ?? (await planOfPolarProduct(ctx, connection.id, order.product_id)))
        : await planRef(
            ctx,
            and(
              eq(plans.id, offer?.planId ?? checkout.planId),
              eq(plans.sellerId, s.sellerId),
              eq(products.brandId, checkout.brandId),
            ) as SQL,
          );
    if (plan === null) {
      throw new PermanentError(`order ${order.id}: product ${order.product_id} has no plan`);
    }
    if (plan.salesOnly) {
      sale = plan;
    } else {
      const selected =
        offer && plan.interval !== null
          ? { ...plan, renewalAmount: offer.amount, currency: offer.currency }
          : plan;
      license = licenseOfPolarOrder(s.sellerId, order.id);
      if (firstLicensed && order.subscription_id !== null) {
        const existing = sql`coalesce(${licenseOfSubscription(connection.id, order.subscription_id)},
          ${keyOfPlan(s, order.subscription_id, plan.id, paidAt)})`;
        out.push(...issueLicense(s, order, selected, paidAt, existing));
        license = sql`coalesce(${existing}, ${license})`;
      } else {
        out.push(...issueLicense(s, order, selected, paidAt));
      }
      if (firstLicensed && upgrade) {
        paidThrough = { endsAt: upgradePaidThrough(order, plan, paidAt) };
      }
    }
  }

  if (
    !sale &&
    order.subscription &&
    order.billing_reason === "subscription_create" &&
    order.net_amount === 0 &&
    trialEndOf(order.subscription) !== null
  ) {
    paidThrough = { endsAt: firstTrialEnd(s, order.subscription) };
  }

  const moneyColumns = await hasPaymentMoneyColumns(s.d1);
  const money = polarPaymentMoney(
    order,
    moneyColumns ? await checkoutTaxBehavior(ctx, connection, order) : null,
  );
  const sub = order.subscription;
  if (
    !sale &&
    cycle &&
    sub &&
    sub.id === order.subscription_id &&
    sub.product_id === order.product_id
  ) {
    out.push(
      ...(await planChangeRecords(
        ctx,
        s,
        {
          subscriptionId: sub.id,
          at: snapshotTime(sub),
          acceptAtSameTime: firstPlanUpdateAt(s, sub),
        },
        `Polar product ${sub.product_id}`,
        async (currentPlanId) => {
          if (await renewalKeepsPlan(s, sub, checkout, currentPlanId)) return undefined;
          const next = await planOfPolarProduct(
            ctx,
            connection.id,
            sub.product_id,
            currentPlanId,
          ).catch((error: unknown) => {
            if (!(error instanceof UnmappedPlanError)) throw error;
            return null;
          });
          if (!next || next.interval === null || next.id === currentPlanId) return undefined;
          const current = await planRef(ctx, eq(plans.id, currentPlanId));
          return current &&
            (next.interval !== current.interval || next.intervalCount !== current.intervalCount)
            ? next
            : undefined;
        },
      )),
    );
  }
  if (order.subscription) out.push(moveTrialEnd(s, order.subscription));
  out.push(
    orderPayment(
      s,
      order,
      money,
      {
        license,
        checkoutId: renewalCheckout && (sale || firstLicensed) ? null : (checkout?.id ?? null),
        kind: renewalCheckout && !upgrade ? "renewal" : orderKind,
        importedAt: null,
        salesOnlyPlanId: sale?.id,
      },
      moneyColumns,
    ),
    ...paymentNotice(s, order.id),
  );
  if (paidThrough) {
    // The ledger gives an upgrade or a trial's free order no period of its own.
    out.push(
      statement(
        s.d1,
        sql`INSERT INTO license_periods (id, seller_id, license_id, payment_id, starts_at, ends_at, created_at, updated_at)
          SELECT ${newId("per")}, seller_id, license_id, id, paid_at, ${paidThrough.endsAt}, ${s.now}, ${s.now}
          FROM payments WHERE connection_id = ${s.connectionId} AND external_payment_id = ${order.id}
            AND license_id IS NOT NULL
          ON CONFLICT (payment_id) DO NOTHING`,
      ),
    );
  }
  // Polar copies the first answer onto every renewal order, so a renewal is not new consent.
  if (order.billing_reason === "purchase" || order.billing_reason === "subscription_create") {
    out.push(
      ...(await recordMailingOptIn(ctx, connection, {
        id: order.id,
        paidAt,
        email: email(order.customer.email),
        answers: order.custom_field_data,
      })),
    );
  }
  if (checkout !== null) {
    out.push(
      statement(
        s.d1,
        sql`UPDATE checkouts SET status = 'paid',
            ${offer ? sql`plan_id = ${offer.planId}, amount = ${offer.amount}, currency = ${offer.currency},` : sql``}
            customer_id = coalesce(customer_id, ${customerOf(s, order.customer)}),
            license_id = coalesce(license_id, ${license}),
            updated_at = ${s.now}
          WHERE id = ${checkout.id} AND status <> 'paid'`,
      ),
    );
  }
  // The license may have moved to a plan with another period since this order was paid.
  const paidPeriod =
    sale || upgrade
      ? null
      : cycle
        ? await productPeriod(ctx, connection.id, order.product_id)
        : renewalCheckout
          ? await planRef(ctx, eq(plans.id, offer?.planId ?? checkout.planId))
          : null;
  const charged: ChargedPeriod | undefined = paidPeriod
    ? {
        paymentId: sql`(SELECT id FROM payments WHERE connection_id = ${connection.id}
          AND external_payment_id = ${order.id})`,
        interval: paidPeriod.interval,
        count: paidPeriod.intervalCount,
      }
    : undefined;
  if (order.subscription) {
    // A recorded order linked its key then, and the subscription may have left it since.
    const renewed = sold?.recorded
      ? sql`NULL`
      : sql`CASE WHEN NOT ${soldOnLater(s, order.subscription.id, paidAt)} THEN ${license} END`;
    const salePlanId = sale && planOfSnapshot(order, order.subscription, sale.id);
    out.push(
      ...polarSubscriptionNotices(s, order.subscription),
      ...(salePlanId
        ? salesOnlySubscriptionRecords(s, order.subscription, salePlanId)
        : subscriptionRecords(s, order.subscription, renewed, sql`1`, charged)),
    );
  } else if (order.subscription_id !== null) {
    out.push(
      statement(
        s.d1,
        sql`UPDATE subscriptions SET license_id = ${license}, updated_at = ${s.now}
          WHERE connection_id = ${s.connectionId} AND external_subscription_id = ${order.subscription_id}
            AND license_id IS NULL AND ${license} IS NOT NULL
            ${s.salesOnly ? sql`AND plan_id IS NULL` : sql``}
            AND NOT ${soldOnLater(s, order.subscription_id, paidAt)}`,
      ),
    );
  }
  out.push(...settle(s.d1, license, s.now, charged));
  return {
    statements: out,
    followUp: { orderId: order.id, subscriptionId: order.subscription_id },
  };
}

/** Polar keeps the end of a trial after it: the first charge moves only the period. */
function trialEndOf(sub: PolarSubscription): string | null {
  const end = sub.trial_end ?? (sub.status === "trialing" ? sub.current_period_end : null);
  return end === null ? null : isoOf(end);
}

/**
 * The seller may have moved the trial's end in an event that came before the trial's order. The
 * insert reads it, so no event slips in between. A trial set after a charge has its own start.
 */
function firstTrialEnd(s: Scope, sub: PolarSubscription): SQL {
  const field = (name: string) =>
    sql`json_extract(CASE WHEN json_valid(e.body) THEN e.body END, ${sql.raw(`'$.data.${name}'`)})`;
  const at = sql`julianday(coalesce(${field("modified_at")}, ${field("created_at")}))`;
  return sql`coalesce((SELECT strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(${field("trial_end")},
        CASE ${field("status")} WHEN 'trialing' THEN ${field("current_period_end")} END))
      FROM provider_events e
      WHERE e.connection_id = ${s.connectionId} AND e.type LIKE 'subscription.%'
        AND ${field("id")} = ${sub.id}
        AND ${at} > julianday(${sub.modified_at ?? sub.created_at})
        AND julianday(${field("trial_start")}) IS julianday(${sub.trial_start ?? null})
      ORDER BY ${at} DESC LIMIT 1), ${trialEndOf(sub)})`;
}

/** A seller can move the end of a trial in Polar. A trial set after a charge starts later than its order. */
function moveTrialEnd(s: Scope, sub: PolarSubscription): Statement {
  const endsAt = trialEndOf(sub);
  return statement(
    s.d1,
    sql`UPDATE license_periods SET ends_at = ${endsAt}, updated_at = ${s.now}
      WHERE ends_at <> ${endsAt}
        AND starts_at >= ${sub.trial_start ? isoOf(sub.trial_start) : ""} AND payment_id IN (
        SELECT p.id FROM payments p
        JOIN subscriptions sub ON sub.connection_id = p.connection_id
          AND sub.external_subscription_id = p.external_subscription_id
        WHERE p.connection_id = ${s.connectionId} AND p.external_subscription_id = ${sub.id}
          AND ${isTrialPayment(sql.raw("p"))}
          AND (sub.provider_updated_at IS NULL OR sub.provider_updated_at <= ${snapshotTime(sub)}))`,
  );
}

/** A prorated order pays for the rest of the period the subscription is in. */
function upgradePaidThrough(order: PolarOrder, plan: PlanRef, paidAt: string): string | null {
  const periodEnd = order.subscription?.current_period_end;
  if (periodEnd && isoOf(periodEnd) > paidAt) return isoOf(periodEnd);
  return plan.interval === null ? null : addInterval(paidAt, plan.interval, plan.intervalCount);
}

const orderPaidDelayMs = 24 * 60 * 60 * 1000;

async function orderRefunded(
  ctx: OpContext,
  connection: ConnectionRow,
  s: Scope,
  order: PolarOrder,
): Promise<Statement[]> {
  const refund = orderRefund(s, order);
  if (!refund) return [];
  const payment = await statement(
    ctx.d1,
    sql`SELECT ${salesOnlyPlanId()} AS planId FROM payments
      WHERE connection_id = ${s.connectionId} AND external_payment_id = ${order.id}`,
  ).first<{ planId: string | null }>();
  let salePlanId = payment?.planId ?? null;
  const before: Statement[] = [];
  if (!payment) {
    const orderedAt = Date.parse(order.created_at);
    const paidEventMissed =
      orderedAt < Date.parse(connection.createdAt) ||
      orderedAt < ctx.now().getTime() - orderPaidDelayMs;
    const sold = paidEventMissed
      ? await soldPlan(ctx, s, {
          order: { id: order.id, paidAt: isoOf(order.created_at) },
          subscriptionId: order.subscription_id,
          productId: order.product_id,
        })
      : null;
    // The refund needs its payment; the order's own order.paid may still be on its way.
    if (!sold?.plan?.salesOnly) {
      throw new Error(`the payment of order ${order.id} is not known yet`);
    }
    salePlanId = sold.plan.id;
    before.push(...pastSaleRecords(s, order, salePlanId));
  }
  const license = sql`(SELECT license_id FROM payments WHERE connection_id = ${s.connectionId} AND external_payment_id = ${order.id})`;
  return [
    ...before,
    insertRefund(s.d1, refund, s.now),
    ...refundNotice(s, refund.externalRefundId),
    ...settle(s.d1, license, s.now),
    // Ownkey records sales-only subscriptions and leaves canceling them to the seller.
    ...(salePlanId === null ? recordRefundCancellation(s.d1, refund, s.now) : []),
  ];
}

async function orderDisputed(
  ctx: OpContext,
  s: Scope,
  dispute: z.output<typeof polarChargeback>,
): Promise<Statement[]> {
  if (dispute.status === "won") return [];
  const payment = await statement(
    ctx.d1,
    sql`SELECT id, amount, currency, ${salesOnlyPlanId()} AS planId FROM payments
      WHERE connection_id = ${s.connectionId} AND external_payment_id = ${dispute.order_id}`,
  ).first<{ id: string; amount: number; currency: string; planId: string | null }>();
  if (!payment) throw new Error("the disputed Polar order is not known yet");
  if (payment.currency !== dispute.currency)
    throw new PermanentError("Polar dispute currency does not match the payment");
  const refund = {
    id: newId("ref"),
    sellerId: s.sellerId,
    connectionId: s.connectionId,
    externalPaymentId: dispute.order_id,
    externalRefundId: `polar-dispute:${dispute.id}`,
    kind: "chargeback" as const,
    amountMode: "delta" as const,
    refunded: dispute.amount,
    providerTotal: payment.amount,
    refundedAt: isoOf(dispute.recognized_at),
  };
  return [
    insertRefund(s.d1, refund, s.now),
    ...refundNotice(s, refund.externalRefundId),
    ...recordChargebackPeriod(s.d1, refund),
    ...settle(s.d1, sql`(SELECT license_id FROM payments WHERE id = ${payment.id})`, s.now),
    ...(payment.planId === null ? recordRefundCancellation(s.d1, refund, s.now) : []),
  ];
}

async function subscriptionMigrated(
  ctx: OpContext,
  s: Scope,
  event: PolarWebhook,
  sub: PolarSubscription,
): Promise<AppliedEvent> {
  const normalizedProvider = (event.provider ?? "").toLowerCase().replace(/[^a-z]/g, "");
  const provider = normalizedProvider === "paddleclassic" ? "paddle_classic" : normalizedProvider;
  const fromId = event.provider_subscription_id ?? "";
  const predecessors = sql`FROM subscriptions src JOIN connections c ON c.id = src.connection_id
    WHERE src.seller_id = ${s.sellerId} AND c.seller_id = ${s.sellerId} AND c.provider = ${provider}
      AND src.external_subscription_id = ${fromId} AND src.license_id IS NOT NULL
      AND NOT (src.connection_id = ${s.connectionId} AND src.external_subscription_id = ${sub.id})`;
  const results = await ctx.db.all<{ id: string; license_id: string }>(
    sql`SELECT src.id, src.license_id ${predecessors} ORDER BY src.id`,
  );
  const licensesFound = [...new Set(results.map((r) => r.license_id))];
  const subscriptionKey = sql`connection_id = ${s.connectionId} AND external_subscription_id = ${sub.id}`;
  const hasMatch = sql`EXISTS (SELECT 1 FROM match_queue WHERE ${subscriptionKey})`;
  const queueMatch = (reason: string, onlyIf: SQL = sql`1`) =>
    statement(
      s.d1,
      sql`INSERT INTO match_queue (id, seller_id, connection_id, external_subscription_id, payload, reason,
          candidates, created_at, updated_at)
        SELECT ${newId("mtq")}, ${s.sellerId}, ${s.connectionId}, ${sub.id},
          ${JSON.stringify({ provider: event.provider, provider_subscription_id: fromId })},
          ${reason}, ${JSON.stringify(licensesFound)}, ${s.now}, ${s.now}
        WHERE NOT ${hasMatch} AND (${onlyIf})`,
    );
  const queuedSnapshot = subscriptionSnapshot(
    s,
    sub,
    sql`NULL`,
    sql`${hasMatch} AND EXISTS (SELECT 1 FROM subscriptions WHERE ${subscriptionKey} AND license_id IS NULL)`,
  );
  const old = results[0];
  if (licensesFound.length !== 1 || old === undefined) {
    return {
      statements: [
        queueMatch(licensesFound.length === 0 ? "no_match" : "several_matches"),
        ...queuedSnapshot,
      ],
      followUp: null,
    };
  }
  const license = sql`${old.license_id}`;
  const { renewable, snapshotMatches } = await subscriptionLinkEligibility(
    ctx,
    s.sellerId,
    old.license_id,
    subscriptionKey,
    old.id,
  );
  const alreadyLinked = sql`EXISTS (SELECT 1 FROM subscriptions WHERE ${subscriptionKey}
    AND license_id = ${license} AND migrated_from_id = ${old.id})`;
  // The seller has moved the subscription to a sales-only product since.
  const movedOn = s.salesOnly
    ? sql`EXISTS (SELECT 1 FROM subscriptions WHERE ${subscriptionKey} AND plan_id IS NOT NULL)`
    : sql`0`;
  const matchStillCurrent = sql`${snapshotMatches}
      AND EXISTS (SELECT 1 ${predecessors} AND src.id = ${old.id} AND src.license_id = ${license})
      AND NOT EXISTS (SELECT 1 ${predecessors} AND src.license_id <> ${license})`;
  const targetConflict = sql`EXISTS (SELECT 1 FROM subscriptions WHERE ${subscriptionKey}
    AND (license_id <> ${license} OR migrated_from_id <> ${old.id}))`;
  const queueConflict = queueMatch(
    "subscription_conflict",
    sql`(${matchStillCurrent}) AND NOT ${alreadyLinked} AND ${renewable ? targetConflict : sql`1`}`,
  );
  const linkAllowed = sql`NOT ${hasMatch} AND (${matchStillCurrent}) AND NOT ${targetConflict}`;
  const records = renewable
    ? [
        ...subscriptionSnapshot(s, sub, license, linkAllowed),
        statement(
          s.d1,
          sql`UPDATE subscriptions SET license_id = ${license}, migrated_from_id = ${old.id}, updated_at = ${s.now}
            WHERE ${subscriptionKey} AND (license_id IS NULL OR license_id = ${license})
              AND migrated_from_id IS NULL AND NOT ${movedOn} AND (${linkAllowed})`,
        ),
        ...subscriptionLinkRecords(s, sub.id, license, sql`${alreadyLinked} AND NOT ${hasMatch}`),
      ]
    : [];
  return {
    statements: [queueConflict, ...queuedSnapshot, ...records],
    followUp: null,
    processedWhen: sql`${hasMatch} OR ${alreadyLinked} OR ${movedOn}`,
  };
}

const subscriptionEvents = new Set([
  "subscription.created",
  "subscription.active",
  "subscription.updated",
  "subscription.canceled",
  "subscription.uncanceled",
  "subscription.past_due",
  "subscription.revoked",
]);

function firstPlanUpdateAt(s: Scope, sub: PolarSubscription) {
  const body = sql`CASE WHEN json_valid(e.body) THEN e.body END`;
  return sql`NOT EXISTS (
    SELECT 1 FROM provider_events e
    WHERE e.connection_id = ${s.connectionId} AND e.type = 'subscription.updated'
      AND e.processed_at IS NOT NULL AND json_extract(${body}, '$.data.id') = ${sub.id}
      AND julianday(coalesce(json_extract(${body}, '$.data.modified_at'), json_extract(${body}, '$.data.created_at')))
        = julianday(${sub.modified_at ?? sub.created_at})
  )`;
}

export async function applyPolarEvent(
  ctx: OpContext,
  connection: ConnectionRow,
  event: PolarWebhook,
): Promise<AppliedEvent> {
  const s: Scope = {
    d1: ctx.d1,
    sellerId: connection.sellerId,
    connectionId: connection.id,
    now: ctx.now().toISOString(),
    notices: await noticesReady(ctx.d1),
    graceColumns:
      event.type === "order.paid" || event.type.startsWith("subscription.")
        ? await graceSnapshotColumns(ctx.d1)
        : null,
    salesOnly: await keepsSalesOnly(ctx.d1),
  };
  const parse = <T extends z.ZodType>(schema: T): z.output<T> => {
    const parsed = schema.safeParse(event.data);
    if (!parsed.success) {
      throw new PermanentError(`${event.type}: ${parsed.error.issues[0]?.message}`);
    }
    return parsed.data;
  };
  if (event.type === "order.paid") return orderPaid(ctx, connection, s, parse(polarOrder));
  if (event.type === "order.refunded") {
    return {
      statements: await orderRefunded(ctx, connection, s, parse(polarOrder)),
      followUp: null,
    };
  }
  if (event.type === "chargeback.created") {
    return { statements: await orderDisputed(ctx, s, parse(polarChargeback)), followUp: null };
  }
  if (event.type === "subscription.migrated" || subscriptionEvents.has(event.type)) {
    const sub = parse(polarSubscription);
    const sold = await soldPlan(ctx, s, {
      subscriptionId: sub.id,
      productId: sub.product_id,
    });
    if (sold?.plan?.salesOnly) {
      return {
        statements: [
          ...polarSubscriptionNotices(s, sub),
          ...salesOnlySubscriptionRecords(s, sub, sold.plan.id),
        ],
        followUp: null,
        ...(sold.unmapped && event.type === "subscription.updated"
          ? { failure: `Polar product ${sub.product_id} has no plan in Ownkey` }
          : {}),
      };
    }
  }
  if (event.type === "subscription.migrated") {
    return subscriptionMigrated(ctx, s, event, parse(polarSubscription));
  }
  if (subscriptionEvents.has(event.type)) {
    const sub = parse(polarSubscription);
    const checkout = await checkoutOf(ctx, connection, sub.metadata, sub.checkout_id);
    const awaitingRenewalPayment =
      checkout?.kind === "renewal" && checkout.status !== "paid"
        ? await checkoutOfferSnapshot(ctx, checkout)
        : undefined;
    if (
      awaitingRenewalPayment &&
      checkout?.status === "open" &&
      event.type === "subscription.updated" &&
      !awaitingRenewalPayment.offers.some((offer) => offer.productId === sub.product_id)
    ) {
      throw new Error("Polar product change is waiting for the renewal payment");
    }
    const license =
      checkout?.licenseId != null && !awaitingRenewalPayment
        ? sql`(SELECT id FROM licenses WHERE seller_id = ${s.sellerId} AND id = ${checkout.licenseId})`
        : sql`NULL`;
    const notices = async (onlyIf?: SQL) => [
      ...(statusOf(sub) === "canceled" || sub.status === "canceled"
        ? await cancellationNotice(
            ctx,
            connection.id,
            sub.id,
            snapshotTime(sub),
            sub.status === "canceled",
            onlyIf,
          )
        : []),
      ...polarSubscriptionNotices(s, sub, onlyIf),
    ];
    if (event.type !== "subscription.updated") {
      return {
        statements: [
          ...(await notices()),
          moveTrialEnd(s, sub),
          ...subscriptionRecords(s, sub, license),
        ],
        followUp: null,
      };
    }
    try {
      let processedWhen: SQL | undefined;
      const planChange = await planChangeRecords(
        ctx,
        s,
        {
          subscriptionId: sub.id,
          at: snapshotTime(sub),
          fallbackLicense: license,
          acceptAtSameTime: firstPlanUpdateAt(s, sub),
        },
        `Polar product ${sub.product_id}`,
        async (planId) => {
          if (await renewalKeepsPlan(s, sub, checkout, planId)) return undefined;
          const mapped = await planOfPolarProduct(ctx, connection.id, sub.product_id, planId);
          if (mapped?.fromEarlierProduct) {
            processedWhen = sql`EXISTS (
              SELECT 1 FROM licenses
              WHERE id = coalesce(${licenseOfSubscription(s.connectionId, sub.id)}, ${license})
                AND seller_id = ${s.sellerId} AND plan_id = ${mapped.id}
            )`;
            return undefined;
          }
          const imported = sql`EXISTS (
            SELECT 1 FROM subscriptions target
              JOIN subscriptions source ON source.id = target.migrated_from_id
                AND source.seller_id = target.seller_id
              JOIN connections ON connections.id = source.connection_id
              WHERE target.connection_id = ${s.connectionId}
                AND target.external_subscription_id = ${sub.id}
                AND target.seller_id = ${s.sellerId}
                AND target.license_id IS NOT NULL
                AND connections.provider = 'lemonsqueezy'
          )`;
          if (mapped === null) {
            const linked = await statement(s.d1, sql`SELECT 1 WHERE ${imported}`).first();
            return linked ? undefined : null;
          }
          return {
            ...mapped,
            preserveCurrentPlanWhen: sql`${imported} AND EXISTS (
              SELECT 1 FROM plans current_plan
              JOIN plans mapped_plan ON mapped_plan.id = ${mapped.id}
              WHERE current_plan.id = licenses.plan_id
                AND current_plan.product_id = mapped_plan.product_id
                AND lower(trim(current_plan.name)) = lower(trim(mapped_plan.name))
                AND current_plan.kind = mapped_plan.kind
                AND current_plan.interval IS mapped_plan.interval
                AND current_plan.interval_count = mapped_plan.interval_count
            )`,
          };
        },
      );
      return {
        statements: [
          ...planChange,
          moveTrialEnd(s, sub),
          ...(await notices(processedWhen)),
          ...subscriptionRecords(s, sub, license, processedWhen),
        ],
        followUp: null,
        processedWhen,
      };
    } catch (error) {
      if (!(error instanceof UnmappedPlanError)) throw error;
      return {
        statements: [...(await notices()), ...subscriptionSnapshot(s, sub, license, sql`1`)],
        followUp: null,
        failure: error.message,
      };
    }
  }
  return { statements: [], followUp: null };
}
