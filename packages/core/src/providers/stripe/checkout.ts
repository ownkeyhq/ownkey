import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  type CheckoutOffer,
  type ConnectionRow,
  connections,
  customerAccounts,
  plans,
  providerPrices,
} from "../../db/schema";
import { stripeFor, stripeModeOf } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import type { CheckoutRequest } from "../adapter";
import {
  currencyFactor,
  type Stripe,
  StripeError,
  stripeAmount,
  stripeCurrency,
  stripeDate,
  stripeId,
  stripeReference,
  stripeUrl,
} from "./client";

const price = z.object({
  id: stripeId,
  active: z.boolean(),
  product: stripeReference,
  unit_amount: stripeAmount.nullable(),
  currency: stripeCurrency,
  tax_behavior: z.enum(["exclusive", "inclusive", "unspecified"]).nullable(),
  recurring: z.object({ interval: z.string(), interval_count: z.int() }).nullable(),
});
const checkoutSession = z.object({
  id: stripeId,
  url: z.string().nullable(),
  expires_at: stripeDate,
});

async function stripeCustomerId(ctx: OpContext, connection: ConnectionRow, customerId: string) {
  const accounts = await ctx.db
    .select({ id: customerAccounts.externalCustomerId })
    .from(customerAccounts)
    .where(
      and(
        eq(customerAccounts.sellerId, connection.sellerId),
        eq(customerAccounts.connectionId, connection.id),
        eq(customerAccounts.customerId, customerId),
      ),
    )
    .orderBy(desc(customerAccounts.createdAt), desc(customerAccounts.id))
    .limit(1);
  return accounts[0]?.id ?? null;
}

async function catalogPrice(
  ctx: OpContext,
  stripe: Stripe,
  connection: ConnectionRow,
  offer: CheckoutOffer,
  mapped: z.output<typeof price>,
  interval: "month" | "year" | null,
  intervalCount: number | null,
  unitAmount: number,
) {
  const matches = (entry: z.output<typeof price>) =>
    entry.active &&
    entry.product === mapped.product &&
    entry.unit_amount === unitAmount &&
    entry.currency === offer.currency &&
    (entry.recurring?.interval ?? null) === interval &&
    (entry.recurring?.interval_count ?? null) === intervalCount &&
    entry.tax_behavior === mapped.tax_behavior;
  if (matches(mapped)) return mapped.id;

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        connection.id,
        offer.planId,
        mapped.product,
        offer.currency,
        unitAmount,
        interval,
        intervalCount,
        mapped.tax_behavior,
      ]),
    ),
  );
  const lookup = `ownkey_${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const id = `ppr_${lookup.slice(7, 47)}`;
  const [stored] = await ctx.db
    .select({ id: providerPrices.externalPriceId })
    .from(providerPrices)
    .where(and(eq(providerPrices.id, id), eq(providerPrices.connectionId, connection.id)));
  if (stored?.id) return stored.id;

  const find = async () =>
    (
      await stripe.request("GET", "prices", z.object({ data: z.array(price) }), {
        "lookup_keys[0]": lookup,
        limit: "1",
      })
    ).data[0];
  const params = {
    product: mapped.product,
    currency: offer.currency.toLowerCase(),
    unit_amount: String(unitAmount),
    lookup_key: lookup,
    ...(mapped.tax_behavior ? { tax_behavior: mapped.tax_behavior } : {}),
    ...(interval
      ? { "recurring[interval]": interval, "recurring[interval_count]": String(intervalCount) }
      : {}),
  };
  let locked = await find();
  if (!locked) {
    try {
      locked = await stripe.request("POST", "prices", price, params, lookup);
    } catch (error) {
      if (!(error instanceof StripeError) || ![400, 409].includes(error.providerStatus))
        throw error;
      locked = await find();
      if (!locked) throw error;
    }
  }
  if (!matches(locked))
    throw new Refusal(
      "provider_error",
      "The locked Stripe price differs from the checkout price",
      502,
    );
  await ctx.db
    .insert(providerPrices)
    .values({
      id,
      sellerId: connection.sellerId,
      connectionId: connection.id,
      planId: offer.planId,
      kind: "locked",
      amount: offer.amount,
      currency: offer.currency,
      interval,
      intervalCount,
      externalProductId: mapped.product,
      externalPriceId: locked.id,
    })
    .onConflictDoNothing();
  return locked.id;
}

export async function createStripeCheckout(
  ctx: OpContext,
  connection: ConnectionRow,
  request: CheckoutRequest,
) {
  if (connection.webhookSecret === null) {
    throw new Refusal(
      "webhook_secret_required",
      "Set the Stripe webhook signing secret before opening checkout",
      409,
    );
  }
  const [offer] = request.offers;
  if (!offer || request.offers.length !== 1 || request.discountId) {
    throw new Refusal(
      "unsupported_checkout_options",
      "Stripe Checkout takes one plan and uses Stripe promotion codes",
      400,
    );
  }
  if (!/^price_[A-Za-z0-9]+$/.test(offer.productId)) {
    throw new Refusal("plan_not_mapped", "Map the plan to a Stripe price ID", 409);
  }
  const [plan] = await ctx.db
    .select({ interval: plans.interval, intervalCount: plans.intervalCount })
    .from(plans)
    .where(and(eq(plans.sellerId, connection.sellerId), eq(plans.id, offer.planId)));
  if (!plan) throw new Refusal("not_found", "The checkout plan no longer exists", 404);
  const intervalCount = plan.interval ? (plan.intervalCount ?? 1) : null;
  const stripe = await stripeFor(ctx, connection);
  const mode = await stripeModeOf(ctx, connection);
  const managed = mode === "managed_payments";
  const mapped = await stripe.request("GET", `prices/${offer.productId}`, price);
  const unitAmount = offer.amount * currencyFactor(offer.currency);
  if (!Number.isSafeInteger(unitAmount))
    throw new Refusal("invalid_input", "Stripe price is too large", 400);
  const fields: Record<string, string> = {
    mode: plan.interval ? "subscription" : "payment",
    "managed_payments[enabled]": String(managed),
    allow_promotion_codes: String(request.kind === "new"),
    "line_items[0][quantity]": "1",
    "metadata[ownkey_checkout_id]": request.ownkeyCheckoutId,
  };
  if (managed) {
    fields["line_items[0][price]"] = await catalogPrice(
      ctx,
      stripe,
      connection,
      offer,
      mapped,
      plan.interval,
      intervalCount,
      unitAmount,
    );
  } else {
    const inline = "line_items[0][price_data]";
    fields[`${inline}[product]`] = mapped.product;
    fields[`${inline}[unit_amount]`] = String(unitAmount);
    fields[`${inline}[currency]`] = offer.currency.toLowerCase();
    if (mapped.tax_behavior && mapped.tax_behavior !== "unspecified") {
      fields[`${inline}[tax_behavior]`] = mapped.tax_behavior;
    }
    if (plan.interval) {
      fields[`${inline}[recurring][interval]`] = plan.interval;
      fields[`${inline}[recurring][interval_count]`] = String(intervalCount);
    }
  }
  if (request.successUrl) fields.success_url = request.successUrl;
  if (request.returnUrl) fields.cancel_url = request.returnUrl;
  else if (request.kind === "renewal" && request.successUrl) {
    const account = new URL(request.successUrl);
    account.searchParams.delete("checkout");
    fields.cancel_url = account.href;
  }
  if (plan.interval) {
    fields["subscription_data[metadata][ownkey_checkout_id]"] = request.ownkeyCheckoutId;
    fields["subscription_data[billing_mode][type]"] = "classic";
  }
  for (const [key, value] of Object.entries(request.metadata ?? {}))
    fields[`metadata[${key}]`] = value;
  let customer = request.customer
    ? await stripeCustomerId(ctx, connection, request.customer.id)
    : null;
  if (customer && request.kind === "renewal") {
    // A customer-level Stripe discount can carry over to a new subscription.
    const stored = await stripe.request(
      "GET",
      `customers/${encodeURIComponent(customer)}`,
      z.object({ discount: z.object({}).nullish(), deleted: z.boolean().optional() }),
    );
    if (stored.discount || stored.deleted) customer = null;
  }
  if (customer) fields.customer = customer;
  else if (request.customer) fields.customer_email = request.customer.email;
  if (!managed) {
    fields["adaptive_pricing[enabled]"] = "false";
    const [stored] = await ctx.db
      .select({ taxBehavior: connections.taxBehavior })
      .from(connections)
      .where(eq(connections.id, connection.id));
    if (stored?.taxBehavior) {
      fields["automatic_tax[enabled]"] = "true";
      if (customer) fields["customer_update[address]"] = "auto";
    }
  }
  const session = await stripe.request(
    "POST",
    "checkout/sessions",
    checkoutSession,
    fields,
    request.ownkeyCheckoutId,
  );
  const url = stripeUrl(session.url, ["checkout.stripe.com"]);
  if (!url)
    throw new Refusal(
      "provider_error",
      "Stripe Checkout requires the default checkout.stripe.com domain",
      502,
    );
  return { id: session.id, url, expiresAt: session.expires_at };
}
