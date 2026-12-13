import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { ConnectionRow } from "../../db/schema";
import { customerAccounts, plans } from "../../db/schema";
import { paddleBillingFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import type { CheckoutRequest } from "../adapter";
import {
  httpsUrl,
  type PaddleBilling,
  PaddleBillingError,
  paddleCustomerId,
  paddleProductId,
  paddleTransactionId,
} from "./client";

const transactionState = z.object({ status: z.string() });
const createdTransaction = z.object({
  id: paddleTransactionId,
  checkout: z.object({ url: z.string() }),
});
const customerId = z.object({ id: paddleCustomerId });

async function checkoutPage(paddle: PaddleBilling, currency: string) {
  const [link, features, conversions] = await Promise.all([
    paddle.request(
      "GET",
      "settings/checkout-url",
      z.object({ default_url: z.string().nullable() }),
    ),
    paddle.request(
      "GET",
      "settings/checkout-features",
      z.object({ discounts_enabled: z.boolean() }),
    ),
    paddle.request(
      "GET",
      "settings/currency-conversions",
      z.record(z.string(), z.object({ enabled: z.boolean() })),
    ),
  ]);
  const page = link.default_url && httpsUrl(link.default_url);
  if (!page)
    throw new Refusal(
      "paddle_checkout_setup",
      "Set the default HTTPS payment link in Paddle Billing",
      409,
    );
  if (features.discounts_enabled) {
    throw new Refusal(
      "paddle_checkout_setup",
      "Turn off buyer discount codes in Paddle Billing",
      409,
    );
  }
  if (Object.entries(conversions).some(([code, value]) => code !== currency && value.enabled)) {
    throw new Refusal(
      "paddle_checkout_setup",
      "Turn off automatic currency conversion to preserve the Paddle Billing checkout price",
      409,
    );
  }
  return page;
}

async function checkoutCustomer(
  ctx: OpContext,
  paddle: PaddleBilling,
  connection: ConnectionRow,
  buyer: NonNullable<CheckoutRequest["customer"]>,
) {
  const linked = await ctx.db
    .select({ id: customerAccounts.externalCustomerId })
    .from(customerAccounts)
    .where(
      and(
        eq(customerAccounts.sellerId, connection.sellerId),
        eq(customerAccounts.connectionId, connection.id),
        eq(customerAccounts.customerId, buyer.id),
      ),
    )
    .limit(2);
  if (linked.length === 1) return paddleCustomerId.parse(linked[0]?.id);
  if (linked.length > 1)
    throw new Refusal(
      "paddle_customer_conflict",
      "More than one Paddle Billing customer is linked to this buyer",
      409,
    );
  const params = new URLSearchParams({ email: buyer.email, per_page: "2" });
  const lookup = () => paddle.request("GET", `customers?${params}`, z.array(customerId));
  let found = await lookup();
  if (found.length === 0) {
    try {
      const created = await paddle.request("POST", "customers", customerId, {
        email: buyer.email,
        ...(buyer.name ? { name: buyer.name } : {}),
        custom_data: { ownkey_customer_id: buyer.id },
      });
      return created.id;
    } catch (error) {
      if (!(error instanceof PaddleBillingError) || ![400, 409].includes(error.providerStatus))
        throw error;
      found = await lookup();
      if (!found.length) throw error;
    }
  }
  if (found.length !== 1 || !found[0])
    throw new Refusal(
      "paddle_customer_conflict",
      "Could not identify one Paddle Billing customer for this buyer",
      409,
    );
  const owner = await ctx.db
    .select({ id: customerAccounts.customerId })
    .from(customerAccounts)
    .where(
      and(
        eq(customerAccounts.connectionId, connection.id),
        eq(customerAccounts.externalCustomerId, found[0].id),
      ),
    )
    .get();
  if (owner && owner.id !== buyer.id)
    throw new Refusal(
      "paddle_customer_conflict",
      "This Paddle Billing customer is linked to another buyer",
      409,
    );
  return found[0].id;
}

export async function createPaddleCheckout(
  ctx: OpContext,
  connection: ConnectionRow,
  request: CheckoutRequest,
) {
  if (!connection.webhookSecret) {
    throw new Refusal(
      "paddle_checkout_setup",
      "Set the Paddle Billing webhook secret before taking payments",
      409,
    );
  }
  if (!request.snapshot && request.kind === "new") {
    throw new Refusal(
      "checkout_offers_unavailable",
      "Checkout offers are temporarily unavailable",
      503,
    );
  }
  const [offer] = request.offers;
  if (request.offers.length !== 1 || !offer || request.discountId) {
    throw new Refusal(
      "invalid_input",
      "Paddle Billing checkout takes one plan without a promotion code",
      400,
    );
  }
  const product = paddleProductId.safeParse(offer.productId);
  if (!product.success)
    throw new Refusal(
      "invalid_provider_product",
      "Map this plan to a Paddle Billing product ID beginning with pro_",
      409,
    );
  if (offer.amount <= 0)
    throw new Refusal("no_price", "Paddle Billing requires a positive checkout price", 409);
  const plan = await ctx.db
    .select()
    .from(plans)
    .where(and(eq(plans.id, offer.planId), eq(plans.sellerId, connection.sellerId)))
    .get();
  if (!plan) throw new Refusal("not_found", "No plan is available for this checkout", 404);
  const paddle = await paddleBillingFor(ctx, connection);
  const page = await checkoutPage(paddle, offer.currency);
  const customer = request.customer
    ? await checkoutCustomer(ctx, paddle, connection, request.customer)
    : null;
  const transaction = await paddle.request("POST", "transactions", createdTransaction, {
    collection_mode: "automatic",
    currency_code: offer.currency,
    ...(customer ? { customer_id: customer } : {}),
    custom_data: {
      ...request.metadata,
      ...(request.customer ? { ownkey_customer_id: request.customer.id } : {}),
      ownkey_checkout_id: request.ownkeyCheckoutId,
    },
    items: [
      {
        quantity: 1,
        price: {
          description: plan.name,
          product_id: product.data,
          billing_cycle: offer.billingCycle
            ? { interval: offer.billingCycle.interval, frequency: offer.billingCycle.count }
            : null,
          trial_period: null,
          tax_mode: "external",
          unit_price: { amount: String(offer.amount), currency_code: offer.currency },
          quantity: { minimum: 1, maximum: 1 },
        },
      },
    ],
  });
  const url = httpsUrl(transaction.checkout.url);
  if (
    !url ||
    url.origin !== page.origin ||
    url.pathname !== page.pathname ||
    url.searchParams.get("_ptxn") !== transaction.id
  ) {
    throw new Refusal(
      "provider_error",
      "Paddle Billing returned a checkout outside the configured payment page",
      502,
    );
  }
  const success = request.returnUrl ?? request.successUrl;
  if (success) url.searchParams.set("ownkey_return", success);
  return {
    id: transaction.id,
    url: url.href,
    expiresAt: new Date(ctx.now().getTime() + 24 * 60 * 60 * 1000).toISOString(),
  };
}

export async function paddleRenewalState(ctx: OpContext, connection: ConnectionRow, id: string) {
  if (!paddleTransactionId.safeParse(id).success) return "processing";
  const paddle = await paddleBillingFor(ctx, connection);
  const { status } = await paddle.request("GET", `transactions/${id}`, transactionState);
  if (status === "canceled") return "canceled";
  return status === "draft" || status === "ready" ? "payable" : "processing";
}

export async function replacePaddleCheckout(ctx: OpContext, connection: ConnectionRow, id: string) {
  if (!paddleTransactionId.safeParse(id).success) return false;
  const paddle = await paddleBillingFor(ctx, connection);
  const path = `transactions/${id}`;
  const transaction = await paddle.request("GET", path, transactionState);
  if (transaction.status === "canceled") return true;
  if (!["draft", "ready"].includes(transaction.status)) return false;
  return (
    (await paddle.request("PATCH", path, transactionState, { status: "canceled" })).status ===
    "canceled"
  );
}
