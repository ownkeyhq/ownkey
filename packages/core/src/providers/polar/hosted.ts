import { z } from "zod";
import {
  type HostedBillingInterval,
  type HostedTierId,
  hostedTierIds,
  hostedTierPrice,
} from "../../billing/tiers";
import { Refusal } from "../../ops/registry";
import { Polar } from "./client";
import { verifyStandardWebhook, type WebhookHeaders } from "./webhook";

const intervalSchema = z.enum(["month", "year"]);
const productsSchema = z.record(z.enum(hostedTierIds), z.record(intervalSchema, z.uuid()));
const configSchema = z.object({
  organization: z.uuid(),
  products: productsSchema.refine(
    (products) =>
      new Set(Object.values(products).flatMap(Object.values)).size === hostedTierIds.length * 2,
    "Each hosted product must have a distinct ID",
  ),
});

export function hostedPolarConfig(
  raw: string | undefined,
  token: string | undefined,
  secret: string | undefined,
  mode: "live" | "sandbox",
) {
  if (!raw || !token || !secret) return undefined;
  try {
    const config = configSchema.safeParse(JSON.parse(raw));
    if (config.success) return { ...config.data, token, secret, mode };
  } catch {
    return undefined;
  }
}

export type HostedPolarConfig = NonNullable<ReturnType<typeof hostedPolarConfig>>;

const date = z.iso.datetime({ offset: true });
const customerSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  external_id: z.string().nullable(),
});
const subscriptionSchema = z.object({
  id: z.uuid(),
  checkout_id: z.uuid().nullable(),
  created_at: date,
  modified_at: date.nullable(),
  customer: customerSchema,
  product_id: z.uuid(),
  recurring_interval: intervalSchema,
  recurring_interval_count: z.literal(1),
  status: z.enum([
    "incomplete",
    "incomplete_expired",
    "trialing",
    "active",
    "past_due",
    "canceled",
    "unpaid",
    "paused",
    "trial_ended",
  ]),
  cancel_at_period_end: z.boolean(),
  pending_update: z.unknown(),
});

export type HostedPolarSubscription = z.infer<typeof subscriptionSchema>;

const subscriptionPageSchema = z.object({
  items: z.array(z.looseObject({ checkout_id: subscriptionSchema.shape.checkout_id })),
  pagination: z.object({ max_page: z.int().nonnegative() }),
});

const polarUrl = z.url({ protocol: /^https$/, hostname: /^(?:[a-z0-9-]+\.)*polar\.sh$/ });
const checkoutSchema = z.object({
  id: z.uuid(),
  url: polarUrl,
  status: z.enum(["open", "expired", "confirmed", "succeeded", "failed"]),
  external_customer_id: z.string().nullable(),
  subscription_id: z.uuid().nullable(),
});
const productSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  recurring_interval: intervalSchema,
  recurring_interval_count: z.literal(1),
  is_archived: z.literal(false),
  prices: z.array(
    z.object({
      is_archived: z.boolean(),
      amount_type: z.string(),
      price_amount: z.int().optional(),
      price_currency: z.string().optional(),
    }),
  ),
});
const portalSchema = z.object({ customer_portal_url: polarUrl, customer: customerSchema });
const webhookSchema = z.object({ type: z.string(), data: z.unknown() });

export function hostedProduct(
  config: HostedPolarConfig,
  product: string,
  interval: HostedBillingInterval,
) {
  return hostedTierIds.find((tier) => config.products[tier][interval] === product);
}

function providerError() {
  return new Refusal(
    "provider_error",
    "Polar could not complete the billing request. Try again.",
    502,
  );
}

export class PolarHostedBilling {
  private readonly client: Polar;

  constructor(
    readonly config: HostedPolarConfig,
    fetcher: typeof fetch,
  ) {
    this.client = new Polar(config.token, config.mode, fetcher);
  }

  private async request<T>(
    schema: z.ZodType<T>,
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<T> {
    // Polar does not deduplicate checkout creation or subscription product changes on retry.
    const response = await this.client
      .requestOnce(method, path, body, AbortSignal.timeout(10_000), "2026-10")
      .catch(() => {
        throw providerError();
      });
    if (!response.ok) {
      await response.body?.cancel();
      throw providerError();
    }
    const result = schema.safeParse(await response.json().catch(() => null));
    if (!result.success) throw providerError();
    return result.data;
  }

  private async verifiedProduct(tier: HostedTierId, interval: HostedBillingInterval) {
    const id = this.config.products[tier][interval];
    const product = await this.request(productSchema, "GET", `/v1/products/${id}`);
    const prices = product.prices.filter((price) => !price.is_archived);
    if (
      product.id !== id ||
      product.organization_id !== this.config.organization ||
      product.recurring_interval !== interval ||
      prices.length !== 1 ||
      prices[0]?.amount_type !== "fixed" ||
      prices[0].price_amount !== hostedTierPrice(tier, interval) ||
      prices[0].price_currency?.toLowerCase() !== "usd"
    )
      throw providerError();
    return id;
  }

  async createCheckout(sellerId: string, tier: HostedTierId, returnUrl: string) {
    const products = await Promise.all([
      this.verifiedProduct(tier, "month"),
      this.verifiedProduct(tier, "year"),
    ]);
    const result = await this.request(checkoutSchema, "POST", "/v1/checkouts/", {
      products,
      external_customer_id: sellerId,
      success_url: `${returnUrl}?billing=return`,
      return_url: returnUrl,
      allow_trial: false,
      allow_discount_codes: false,
    });
    if (result.external_customer_id !== sellerId || result.status !== "open") throw providerError();
    return result;
  }

  async readCheckout(sellerId: string, checkoutId: string) {
    const checkout = await this.request(checkoutSchema, "GET", `/v1/checkouts/${checkoutId}`);
    if (checkout.id !== checkoutId || checkout.external_customer_id !== sellerId)
      throw providerError();
    return checkout;
  }

  async readSubscription(sellerId: string, subscriptionId: string) {
    const sub = await this.request(
      subscriptionSchema,
      "GET",
      `/v1/subscriptions/${subscriptionId}`,
    );
    this.checkSubscription(sub, sellerId, subscriptionId);
    return sub;
  }

  async findCheckoutSubscription(sellerId: string, checkoutId: string) {
    let match: HostedPolarSubscription | undefined;
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({
        organization_id: this.config.organization,
        external_customer_id: sellerId,
        page: String(page),
        limit: "100",
      });
      const result = await this.request(
        subscriptionPageSchema,
        "GET",
        `/v1/subscriptions/?${query}`,
      );
      for (const item of result.items) {
        if (item.checkout_id !== checkoutId) continue;
        if (match) return;
        const parsed = subscriptionSchema.safeParse(item);
        if (!parsed.success) throw providerError();
        this.checkSubscription(parsed.data, sellerId);
        match = parsed.data;
      }
      if (page >= result.pagination.max_page) break;
    }
    if (
      match?.status === "active" &&
      hostedProduct(this.config, match.product_id, match.recurring_interval)
    )
      return match;
  }

  async upgrade(sellerId: string, current: HostedPolarSubscription, tier: HostedTierId) {
    const product = await this.verifiedProduct(tier, current.recurring_interval);
    const sub = await this.request(subscriptionSchema, "PATCH", `/v1/subscriptions/${current.id}`, {
      product_id: product,
      proration_behavior: "prorate",
    });
    this.checkSubscription(sub, sellerId, current.id);
    if (sub.product_id !== product) throw providerError();
    return sub;
  }

  async portal(sellerId: string, subscriptionId: string, returnUrl: string) {
    const sub = await this.readSubscription(sellerId, subscriptionId);
    const portal = await this.request(portalSchema, "POST", "/v1/customer-sessions/", {
      customer_id: sub.customer.id,
      return_url: returnUrl,
    });
    if (
      portal.customer.id !== sub.customer.id ||
      portal.customer.external_id !== sellerId ||
      portal.customer.organization_id !== this.config.organization
    )
      throw providerError();
    return portal.customer_portal_url;
  }

  private checkSubscription(
    sub: HostedPolarSubscription,
    sellerId: string,
    subscriptionId?: string,
  ) {
    if (
      (subscriptionId !== undefined && sub.id !== subscriptionId) ||
      sub.customer.external_id !== sellerId ||
      sub.customer.organization_id !== this.config.organization
    )
      throw providerError();
  }
}

export async function acceptHostedPolarWebhook(
  config: HostedPolarConfig,
  headers: WebhookHeaders,
  raw: string,
  now: Date,
) {
  if (!(await verifyStandardWebhook(config.secret, headers, raw, now))) {
    throw new Refusal("invalid_signature", "The signature does not match", 401);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new Refusal("invalid_body", "Not a Polar webhook body", 400);
  }
  const webhook = webhookSchema.safeParse(body);
  if (!webhook.success) throw new Refusal("invalid_body", "Not a Polar webhook body", 400);
  if (!webhook.data.type.startsWith("subscription.")) return null;
  const sub = subscriptionSchema.safeParse(webhook.data.data);
  if (!sub.success) throw new Refusal("invalid_body", "Not a Polar subscription body", 400);
  return sub.data.customer.organization_id === config.organization ? sub.data : null;
}
