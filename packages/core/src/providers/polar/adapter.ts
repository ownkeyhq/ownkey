import type { connections } from "../../db/schema";
import { log } from "../../log";
import type { Polar } from "./client";
import { checkoutOffersMetadataKey, type PolarSubscription, polarSubscription } from "./events";

export interface PolarCheckoutInput {
  kind: "new" | "renewal";
  offers: readonly { productId: string; amount: number; currency: string }[];
  snapshot?: boolean;
  customer?: { id: string; email: string; name: string | null } | undefined;
  ownkeyCheckoutId: string;
  successUrl: string | null;
  returnUrl?: string | undefined;
}

export interface PolarCheckout {
  id: string;
  url: string;
  expires_at: string;
}

export async function createPolarCheckout(
  polar: Polar,
  input: PolarCheckoutInput,
): Promise<PolarCheckout> {
  const body = {
    products: input.offers.map((offer) => offer.productId),
    prices: Object.fromEntries(
      input.offers.map((offer) => [
        offer.productId,
        [
          {
            amount_type: "fixed",
            price_amount: offer.amount,
            price_currency: offer.currency.toLowerCase(),
          },
        ],
      ]),
    ),
    metadata: {
      ownkey_checkout_id: input.ownkeyCheckoutId,
      ...(input.snapshot ? { [checkoutOffersMetadataKey]: 1 } : {}),
    },
    allow_discount_codes: input.kind === "new",
    allow_trial: false,
    ...(input.customer
      ? {
          customer_email: input.customer.email,
          external_customer_id: input.customer.id,
          ...(input.customer.name ? { customer_name: input.customer.name } : {}),
        }
      : {}),
    ...(input.successUrl ? { success_url: input.successUrl } : {}),
    ...(input.returnUrl ? { return_url: input.returnUrl } : {}),
  };
  const out = await polar.request<PolarCheckout>(
    "POST",
    "/v1/checkouts/",
    body,
    undefined,
    input.kind === "new" ? "2026-04" : undefined,
  );
  return { id: out.id, url: out.url, expires_at: out.expires_at };
}

// Polar keeps an ad-hoc checkout price on the subscription it creates and charges it again at
// every renewal (proved in the sandbox, stage m4 log), so every checkout carries its amount as
// an ad-hoc price and never depends on the product's catalog price, which the seller can change.
export function ensurePrice(
  amount: number,
  currency: string,
  connection: Pick<typeof connections.$inferSelect, "id" | "taxBehavior">,
): { amount: number; currency: string } {
  if (connection.taxBehavior === "inclusive") {
    log("warn", "Polar may deduct tax from the checkout price if inclusive tax applies", {
      connectionId: connection.id,
    });
  }
  return { amount, currency };
}

async function patchSubscription(
  polar: Polar,
  id: string,
  body: Record<string, unknown>,
): Promise<PolarSubscription> {
  const out = await polar.request<unknown>(
    "PATCH",
    `/v1/subscriptions/${encodeURIComponent(id)}`,
    body,
  );
  return polarSubscription.parse(out);
}

export function setNextCharge(polar: Polar, id: string, at: string) {
  return patchSubscription(polar, id, { current_billing_period_end: at });
}

export function cancelAtPeriodEnd(polar: Polar, id: string) {
  return patchSubscription(polar, id, { cancel_at_period_end: true });
}

export async function customerPortalUrl(
  polar: Polar,
  polarCustomerId: string,
  returnUrl: string | null,
): Promise<string> {
  const out = await polar.request<{ customer_portal_url: string }>(
    "POST",
    "/v1/customer-sessions/",
    {
      customer_id: polarCustomerId,
      ...(returnUrl ? { return_url: returnUrl } : {}),
    },
  );
  return out.customer_portal_url;
}
