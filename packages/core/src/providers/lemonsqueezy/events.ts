import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type ConnectionRow,
  payments,
  plans,
  providerPrices,
  subscriptions,
} from "../../db/schema";
import { cancellationNotice } from "../../emails/reminders";
import { toHex } from "../../encoding";
import { normalizeKey } from "../../licenses/access";
import { isoOf } from "../../licenses/dates";
import {
  hasPaymentMoneyColumns,
  hasPaymentReceiptColumn,
  type Statement,
  statement,
} from "../../licenses/ledger";
import { graceSnapshotColumns } from "../../licenses/subscription-grace";
import { noticesReady, subscriptionNotices } from "../../notifications/notices";
import type { OpContext } from "../../ops/context";
import { countryCode, fillCustomerCountry, linkedCustomerId } from "../customer-country";
import { PermanentError, planChangeRecords } from "../plan-changes";
import type { LemonSqueezy } from "./client";
import {
  invoiceRecords,
  type LsLicenseKey,
  licenseRecords,
  lsInvoice,
  lsLicenseKey,
  lsOrder,
  lsSubscription,
  orderRecords,
  type PlanRow,
  pastDueRecords,
  type Scope,
  subscriptionRecords,
} from "./records";
import { hasPolarSuccessor, stripeCutover } from "./successor";

export interface LsWebhook {
  meta: { event_name: string; test_mode?: boolean; migration?: { migrated_at?: unknown } };
  data: { type: string; id: string; attributes: Record<string, unknown> };
}

export function parseWebhook(raw: string): LsWebhook | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  const b = body as Partial<LsWebhook> | null;
  if (
    typeof b !== "object" ||
    b === null ||
    typeof b.meta?.event_name !== "string" ||
    b.meta.event_name.length > 100 ||
    typeof b.data !== "object" ||
    b.data === null ||
    typeof b.data.id !== "string" ||
    typeof b.data.attributes !== "object" ||
    b.data.attributes === null
  ) {
    return null;
  }
  return b as LsWebhook;
}

// X-Signature is the hex HMAC-SHA256 of the raw body with the webhook's secret.
export async function verifySignature(
  secret: string,
  raw: string,
  signature: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const mac = new Uint8Array(32);
  for (let i = 0; i < 32; i++) mac[i] = Number.parseInt(signature.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.verify("HMAC", key, mac, new TextEncoder().encode(raw));
}

// Lemon Squeezy sends no event id. A redelivery repeats the body byte for byte, so the body's
// hash identifies the event.
export async function eventIdOf(raw: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)));
}

export async function planOfVariant(
  ctx: OpContext,
  connectionId: string,
  variantId: string,
): Promise<PlanRow | null> {
  const [row] = await ctx.db
    .select({
      id: plans.id,
      productId: plans.productId,
      activationLimit: plans.activationLimit,
      renewalAmount: plans.renewalAmount,
      currency: plans.currency,
      supportInterval: plans.supportInterval,
      supportIntervalCount: plans.supportIntervalCount,
      interval: plans.interval,
      intervalCount: plans.intervalCount,
    })
    .from(providerPrices)
    .innerJoin(plans, eq(plans.id, providerPrices.planId))
    .where(
      and(
        eq(providerPrices.connectionId, connectionId),
        eq(providerPrices.kind, "new"),
        eq(providerPrices.externalPriceId, variantId),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function planOfKey(
  ctx: OpContext,
  client: LemonSqueezy,
  connectionId: string,
  key: LsLicenseKey,
): Promise<PlanRow> {
  const item = await client.get<{ data: { attributes: { variant_id: number } } }>(
    `/v1/order-items/${key.order_item_id}`,
  );
  const variantId = String(item.data.attributes.variant_id);
  const plan = await planOfVariant(ctx, connectionId, variantId);
  if (plan === null) throw new PermanentError(`variant ${variantId} has no plan in Ownkey`);
  return plan;
}

async function orderOfSubscription(
  ctx: OpContext,
  connectionId: string,
  subscriptionId: string,
): Promise<string> {
  const [row] = await ctx.db
    .select({ orderId: subscriptions.externalOrderId })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.connectionId, connectionId),
        eq(subscriptions.externalSubscriptionId, subscriptionId),
      ),
    )
    .limit(1);
  if (!row?.orderId) throw new Error(`subscription ${subscriptionId} is not known yet`);
  const [payment] = await ctx.db
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(eq(payments.connectionId, connectionId), eq(payments.externalPaymentId, row.orderId)),
    )
    .limit(1);
  if (!payment) throw new Error(`the payment of order ${row.orderId} is not known yet`);
  return row.orderId;
}

const subscriptionEvents = new Set([
  "subscription_created",
  "subscription_updated",
  "subscription_cancelled",
  "subscription_resumed",
  "subscription_expired",
  "subscription_paused",
  "subscription_unpaused",
  "subscription_plan_changed",
]);

const expiredSubscription = lsSubscription.extend({
  status: z.literal("expired"),
  order_id: z.null(),
  order_item_id: z.null(),
  product_id: z.null(),
  variant_id: z.null(),
  first_subscription_item: z.null().optional(),
});

const invoiceEvents = new Set([
  "subscription_payment_success",
  "subscription_payment_recovered",
  "subscription_payment_refunded",
]);

export async function applyWebhook(
  ctx: OpContext,
  connection: ConnectionRow,
  client: () => Promise<LemonSqueezy>,
  event: LsWebhook,
): Promise<Statement[]> {
  if (event.meta.test_mode === true && connection.mode === "live") return [];
  const s: Scope = {
    d1: ctx.d1,
    sellerId: connection.sellerId,
    connectionId: connection.id,
    now: ctx.now().toISOString(),
    importedAt: null,
    notices: await noticesReady(ctx.d1),
    graceColumns:
      subscriptionEvents.has(event.meta.event_name) ||
      event.meta.event_name === "subscription_payment_failed"
        ? await graceSnapshotColumns(ctx.d1)
        : null,
  };
  const name = event.meta.event_name;
  if (name === "customer_updated" && event.data.type === "customers") {
    const { store_id: storeId, test_mode: testMode, country } = event.data.attributes;
    if (typeof storeId !== "number" || String(storeId) !== connection.externalStoreId) return [];
    if (testMode === true && connection.mode === "live") return [];
    return fillCustomerCountry(s, linkedCustomerId(s, event.data.id), countryCode.parse(country));
  }
  const attributes = { ...event.data.attributes, id: event.data.id };
  const parse = <T extends z.ZodType>(schema: T): z.output<T> => {
    const parsed = schema.safeParse(attributes);
    if (!parsed.success) throw new PermanentError(`${name}: ${parsed.error.issues[0]?.message}`);
    return parsed.data;
  };
  if (name === "order_created" || name === "order_refunded") {
    const order = parse(lsOrder);
    const [paymentMoneyColumns, paymentReceiptColumn] = await Promise.all([
      hasPaymentMoneyColumns(s.d1),
      order.urls?.receipt !== undefined && hasPaymentReceiptColumn(s.d1),
    ]);
    return orderRecords({ ...s, paymentMoneyColumns, paymentReceiptColumn }, order);
  }
  if (subscriptionEvents.has(name)) {
    if (event.data.type !== "subscriptions") {
      throw new PermanentError(`${name}: expected a subscription object`);
    }
    const sub =
      (name === "subscription_expired" || name === "subscription_updated") &&
      event.data.attributes.status === "expired" &&
      event.data.attributes.order_id === null
        ? parse(expiredSubscription)
        : parse(lsSubscription);
    const { order_id: orderId, variant_id: variantId } = sub;
    const terminal = sub.cancelled || sub.status === "cancelled" || sub.status === "expired";
    const predecessor = { subscription: sql`${sub.id}` };
    const applicable = sql`${stripeCutover(connection, predecessor)} IS NULL
      AND ${terminal ? sql`NOT ${hasPolarSuccessor(connection, predecessor)}` : sql`1`}`;
    const planChange =
      orderId !== null &&
      variantId !== null &&
      (name === "subscription_updated" || name === "subscription_plan_changed")
        ? await planChangeRecords(
            ctx,
            s,
            {
              subscriptionId: sub.id,
              applicable,
              at: isoOf(sub.updated_at),
              fallbackLicense: sql`(SELECT license_id FROM payments
                WHERE connection_id = ${s.connectionId} AND external_payment_id = ${String(orderId)}
                  AND kind = 'new')`,
            },
            `Lemon Squeezy variant ${variantId}`,
            () => planOfVariant(ctx, connection.id, String(variantId)),
          )
        : [];
    const cancellation =
      sub.status === "cancelled" || sub.cancelled
        ? await cancellationNotice(
            ctx,
            connection.id,
            sub.id,
            isoOf(sub.updated_at),
            sub.status === "expired",
            applicable,
          )
        : [];
    return [
      ...planChange,
      ...cancellation,
      ...subscriptionNotices(
        s,
        sub.id,
        {
          canceled: sub.cancelled || sub.status === "cancelled",
          failed: sub.status === "past_due" || sub.status === "unpaid",
        },
        isoOf(sub.updated_at),
        applicable,
      ),
      ...subscriptionRecords(s, sub, null, applicable),
    ];
  }
  if (invoiceEvents.has(name)) {
    const invoice = parse(lsInvoice);
    const paymentReceiptColumn =
      invoice.urls?.invoice_url !== undefined && (await hasPaymentReceiptColumn(s.d1));
    const orderId =
      invoice.billing_reason === "initial" && invoice.refunded_amount > 0
        ? await orderOfSubscription(ctx, connection.id, String(invoice.subscription_id))
        : null;
    const paymentMoneyColumns =
      invoice.billing_reason !== "initial" && (await hasPaymentMoneyColumns(s.d1));
    return invoiceRecords({ ...s, paymentMoneyColumns, paymentReceiptColumn }, invoice, orderId);
  }
  if (name === "subscription_payment_failed") {
    return pastDueRecords(s, parse(lsInvoice));
  }
  if (name === "license_key_created" || name === "license_key_updated") {
    const key = parse(lsLicenseKey);
    const terminal =
      name === "license_key_updated" &&
      (key.disabled || key.status === "disabled" || key.status === "expired");
    const applicable = sql`${stripeCutover(connection, { order: sql`${String(key.order_id)}` })} IS NULL
      AND ${
        terminal
          ? sql`NOT ${hasPolarSuccessor(connection, {
              license: sql`(SELECT id FROM licenses
            WHERE seller_id = ${s.sellerId} AND key_normalized = ${normalizeKey(key.key)})`,
            })}`
          : sql`1`
      }`;
    if (!(await statement(s.d1, sql`SELECT 1 WHERE ${applicable}`).first())) return [];
    return licenseRecords(
      s,
      key,
      await planOfKey(ctx, await client(), connection.id, key),
      null,
      applicable,
    );
  }
  return [];
}
