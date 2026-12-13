import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { customerAccounts } from "../../db/schema";
import { paddleBillingFor } from "../../ops/connections";
import { Refusal } from "../../ops/registry";
import type { ProviderAdapter } from "../adapter";
import { PermanentError } from "../plan-changes";
import { createPaddleCheckout, paddleRenewalState, replacePaddleCheckout } from "./checkout";
import {
  httpsUrl,
  PaddleBillingError,
  paddleCustomerId,
  paddleSubscriptionId,
  paddleTransactionId,
} from "./client";
import { applyPaddleEvent } from "./events";
import { cancelPaddleSubscription, getPaddleSubscription, movePaddleCharge } from "./subscription";
import { acceptPaddleWebhook } from "./webhook";

export const paddleBillingAdapter: ProviderAdapter = {
  webhook: {
    path: "paddle-billing",
    mediaType: { type: "application/json", refusal: "Paddle Billing sends JSON webhooks" },
    accept: acceptPaddleWebhook,
    apply: applyPaddleEvent,
  },
  checkout: {
    kinds: ["new", "renewal"],
    price: (amount, currency) => ({ amount, currency }),
    reserveRenewals: true,
    create: createPaddleCheckout,
    renewalState: paddleRenewalState,
    canReplace: replacePaddleCheckout,
  },
  cancelAtPeriodEnd: (ctx, connection, id) => cancelPaddleSubscription(ctx, connection, id, false),
  cancelAfterRefund: (ctx, connection, target) => {
    if (!("subscriptionId" in target))
      throw new PermanentError("Missing Paddle Billing subscription ID");
    return cancelPaddleSubscription(ctx, connection, target.subscriptionId, true);
  },
  moveNextCharge: (ctx, connection, { externalSubscriptionId, at }) =>
    movePaddleCharge(ctx, connection, externalSubscriptionId, at),
  manage: {
    pages: (sub, connection) =>
      sub.status === "ended" || connection.state === "closed" ? [] : ["portal"],
    link: async (ctx, connection, { sub, customerId }) => {
      const paddle = await paddleBillingFor(ctx, connection);
      const subscription = await getPaddleSubscription(paddle, sub.externalSubscriptionId);
      const [linked] = await ctx.db
        .select({ id: customerAccounts.id })
        .from(customerAccounts)
        .where(
          and(
            eq(customerAccounts.sellerId, connection.sellerId),
            eq(customerAccounts.connectionId, connection.id),
            eq(customerAccounts.customerId, customerId),
            eq(customerAccounts.externalCustomerId, subscription.customer_id),
          ),
        );
      if (!linked)
        throw new Refusal(
          "not_found",
          "No Paddle Billing customer is linked to this subscription",
          404,
        );
      const portal = await paddle.request(
        "POST",
        `customers/${subscription.customer_id}/portal-sessions`,
        z.object({
          customer_id: paddleCustomerId,
          urls: z.object({
            subscriptions: z.array(
              z.object({ id: paddleSubscriptionId, view_subscription: z.string() }),
            ),
          }),
        }),
        { subscription_ids: [subscription.id] },
      );
      const link = portal.urls.subscriptions.find(({ id }) => id === subscription.id);
      const url = link && httpsUrl(link.view_subscription);
      const host =
        connection.mode === "sandbox"
          ? "sandbox-customer-portal.paddle.com"
          : "customer-portal.paddle.com";
      if (portal.customer_id !== subscription.customer_id || !url || url.host !== host)
        throw new Refusal(
          "provider_error",
          "Paddle Billing returned an unexpected portal link",
          502,
        );
      return url.href;
    },
  },
  receipt: {
    available: ({ externalPaymentId }) => paddleTransactionId.safeParse(externalPaymentId).success,
    fetch: async (ctx, connection, { externalPaymentId: id }) => {
      const unavailable = () =>
        new Refusal("not_found", "No invoice is available for this Paddle Billing payment", 404);
      if (!paddleTransactionId.safeParse(id).success) throw unavailable();
      const paddle = await paddleBillingFor(ctx, connection);
      try {
        const invoice = await paddle.request(
          "GET",
          `transactions/${id}/invoice`,
          z.object({ url: z.string() }),
        );
        const url = httpsUrl(invoice.url);
        const sandbox = connection.mode === "sandbox";
        const bucket = sandbox
          ? "paddle-sandbox-invoice-service-pdfs"
          : "paddle-production-invoice-service-pdfs";
        const bucketHost =
          url?.host === `${bucket}.s3.amazonaws.com` && url.pathname.startsWith("/invoices/");
        const sandboxPath =
          sandbox &&
          url?.host === "s3.us-east-1.amazonaws.com" &&
          url.pathname.startsWith(`/${bucket}/invoices/`);
        if (!url || (!bucketHost && !sandboxPath))
          throw new Refusal(
            "provider_error",
            "Paddle Billing returned an unexpected invoice link",
            502,
          );
        return { url: url.href };
      } catch (error) {
        if (!(error instanceof PaddleBillingError)) throw error;
        if (error.providerStatus === 404) throw unavailable();
        if (error.providerStatus === 409)
          throw new Refusal(
            "receipt_pending",
            "Paddle Billing is preparing the invoice. Try again in a minute.",
            409,
          );
        throw error;
      }
    },
  },
  priceKey: "product",
  subscriptionRules: { cancelHoldMs: 0, pastDueEndsAtClose: false },
};
