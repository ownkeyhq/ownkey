import { z } from "zod";
import type { connections } from "../../db/schema";
import { log } from "../../log";
import { Refusal } from "../../ops/registry";
import { receiptUrl } from "../receipt-url";
import type { Polar } from "./client";
import { checkoutOffersMetadataKey, type PolarSubscription, polarSubscription } from "./events";

export interface PolarCheckoutInput {
  kind: "new" | "renewal";
  offers: readonly { productId: string; amount: number; currency: string }[];
  snapshot?: boolean;
  discountId?: string | undefined;
  metadata?: Readonly<Record<string, string>> | undefined;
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
      ...input.metadata,
      ownkey_checkout_id: input.ownkeyCheckoutId,
      ...(input.snapshot ? { [checkoutOffersMetadataKey]: 1 } : {}),
    },
    allow_discount_codes: input.kind === "new",
    ...(input.kind === "new" && input.discountId ? { discount_id: input.discountId } : {}),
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

const receiptLink = z.object({ url: receiptUrl });

async function readReceiptLink(response: Response) {
  if (response.ok) {
    const link = receiptLink.safeParse(await response.json().catch(() => null));
    if (link.success) return link.data;
  }
  throw new Refusal("provider_error", "Polar could not provide a receipt. Try again.", 502);
}

export async function orderReceipt(polar: Polar, orderId: string) {
  const order = `/v1/orders/${encodeURIComponent(orderId)}`;
  const signal = AbortSignal.timeout(8000);
  const receipt = await polar.requestResponse(
    "GET",
    `${order}/receipt`,
    undefined,
    signal,
    "2026-10",
  );
  if (receipt.status === 202) return null;
  if (receipt.status !== 404) return readReceiptLink(receipt);

  // Orders without an allocated receipt number can still have a Polar invoice.
  await receipt.body?.cancel();
  const invoice = await polar.requestResponse("GET", `${order}/invoice`, undefined, signal);
  if (invoice.status !== 404) return readReceiptLink(invoice);
  await invoice.body?.cancel();
  const generation = await polar.requestResponse("POST", `${order}/invoice`, undefined, signal);
  if (generation.ok) return null;
  if ([404, 409, 422].includes(generation.status)) {
    throw new Refusal("not_found", "No receipt is available for this payment", 404);
  }
  throw new Refusal("provider_error", "Polar could not provide a receipt. Try again.", 502);
}
