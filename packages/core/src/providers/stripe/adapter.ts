import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { customerAccounts } from "../../db/schema";
import { stripeFor } from "../../ops/connections";
import { Refusal } from "../../ops/registry";
import type { ProviderAdapter } from "../adapter";
import { PermanentError } from "../plan-changes";
import { createStripeCheckout } from "./checkout";
import { StripeError, stripeUrl } from "./client";
import { applyStripeEvent } from "./events";
import { cancelStripeSubscription, moveStripeCharge, retrieveSubscription } from "./subscription";
import { acceptStripeWebhook } from "./webhook";

const receiptPending = () =>
  new Refusal("receipt_pending", "Stripe is preparing the receipt. Try again in a minute.", 409);
const receiptMissing = () =>
  new Refusal("not_found", "No receipt is available for this payment", 404);

export const stripeAdapter: ProviderAdapter = {
  webhook: {
    path: "stripe",
    mediaType: { type: "application/json", refusal: "Stripe sends JSON webhooks" },
    accept: acceptStripeWebhook,
    apply: applyStripeEvent,
  },
  checkout: {
    kinds: ["new", "renewal"],
    reserveRenewals: true,
    price: (amount, currency) => ({ amount, currency }),
    create: createStripeCheckout,
    canReplace: async (ctx, connection, id) => {
      if (!/^cs_[A-Za-z0-9_]+$/.test(id)) return false;
      const stripe = await stripeFor(ctx, connection);
      const session = await stripe.request(
        "GET",
        `checkout/sessions/${id}`,
        z.object({
          status: z.string(),
          payment_status: z.string().optional(),
          subscription: z.object({ status: z.string() }).nullish(),
          invoice: z.object({ status: z.string() }).nullish(),
        }),
        { "expand[0]": "subscription", "expand[1]": "invoice" },
      );
      if (session.status === "open") {
        const { status } = await stripe.request(
          "POST",
          `checkout/sessions/${id}/expire`,
          z.object({ status: z.string() }),
        );
        return status === "expired";
      }
      return (
        session.status === "expired" ||
        (session.status === "complete" &&
          session.payment_status === "unpaid" &&
          session.invoice?.status === "void" &&
          (session.subscription?.status === "incomplete_expired" ||
            session.subscription?.status === "canceled"))
      );
    },
  },
  cancelAtPeriodEnd: (ctx, connection, id) => cancelStripeSubscription(ctx, connection, id, false),
  cancelAfterRefund: (ctx, connection, target) => {
    if (!("subscriptionId" in target)) throw new PermanentError("Missing Stripe subscription ID");
    return cancelStripeSubscription(ctx, connection, target.subscriptionId, true);
  },
  moveNextCharge: (ctx, connection, { externalSubscriptionId, at }) =>
    moveStripeCharge(ctx, connection, externalSubscriptionId, at),
  manage: {
    pages: (sub, connection) =>
      sub.status === "ended" || connection.state === "closed" ? [] : ["portal"],
    link: async (ctx, connection, { sub, customerId, returnUrl }) => {
      const stripe = await stripeFor(ctx, connection);
      const { customer } = await retrieveSubscription(stripe, sub.externalSubscriptionId);
      const [linked] = await ctx.db
        .select({ id: customerAccounts.id })
        .from(customerAccounts)
        .where(
          and(
            eq(customerAccounts.sellerId, connection.sellerId),
            eq(customerAccounts.connectionId, connection.id),
            eq(customerAccounts.customerId, customerId),
            eq(customerAccounts.externalCustomerId, customer),
          ),
        );
      if (!linked)
        throw new Refusal("not_found", "No Stripe customer is linked to this subscription", 404);
      const back = await returnUrl();
      const portal = await stripe.request(
        "POST",
        "billing_portal/sessions",
        z.object({ url: z.string() }),
        {
          customer,
          ...(back ? { return_url: back } : {}),
        },
      );
      const url = stripeUrl(portal.url, ["billing.stripe.com"]);
      if (!url)
        throw new Refusal(
          "provider_error",
          "The Stripe customer portal requires the default billing.stripe.com domain",
          502,
        );
      return url;
    },
  },
  receipt: {
    available: ({ externalPaymentId }) => /^(in|pi)_[A-Za-z0-9]+$/.test(externalPaymentId),
    fetch: async (ctx, connection, { externalPaymentId: id }) => {
      const stripe = await stripeFor(ctx, connection);
      try {
        if (/^in_[A-Za-z0-9]+$/.test(id)) {
          const invoice = await stripe.request(
            "GET",
            `invoices/${id}`,
            z.object({ hosted_invoice_url: z.string().nullish() }),
          );
          const url = stripeUrl(invoice.hosted_invoice_url, [
            "invoice.stripe.com",
            "pay.stripe.com",
          ]);
          if (url) return { url };
          throw receiptPending();
        }
        if (/^pi_[A-Za-z0-9]+$/.test(id)) {
          const intent = await stripe.request(
            "GET",
            `payment_intents/${id}`,
            z.object({
              latest_charge: z.object({ receipt_url: z.string().nullish() }).nullish(),
            }),
            { "expand[0]": "latest_charge" },
          );
          const url = stripeUrl(intent.latest_charge?.receipt_url, ["pay.stripe.com"]);
          if (url) return { url };
          throw receiptPending();
        }
      } catch (error) {
        if (!(error instanceof StripeError) || error.providerStatus !== 404) throw error;
      }
      throw receiptMissing();
    },
  },
  priceKey: "price",
  subscriptionRules: { cancelHoldMs: 0, pastDueEndsAtClose: false },
};
