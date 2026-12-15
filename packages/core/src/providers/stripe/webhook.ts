import { z } from "zod";
import type { WebhookRequest } from "../adapter";
import { countryCode } from "../customer-country";
import { stripeAmount, stripeApiVersion, stripeId, stripeReference } from "./client";

const timestamp = z.int().min(0).max(253402300799);
const currency = z.string().regex(/^[a-z]{3}$/);
const email = z.email().max(254).nullish().catch(null);
const name = z.string().max(200).nullish().catch(null);
const metadata = z
  .object({
    ownkey_checkout_id: z
      .string()
      .regex(/^chk_[0-9a-z]{20}$/)
      .optional(),
  })
  .nullish();
const address = z.object({ country: countryCode }).nullish();
const customer = z.object({ email, name, address }).nullish();
const checkout = z.object({
  id: stripeId,
  mode: z.enum(["subscription", "payment", "setup"]),
  payment_status: z.enum(["unpaid", "paid", "no_payment_required"]),
  payment_intent: stripeReference.nullish(),
  customer: stripeReference.nullish(),
  customer_details: customer,
  currency: currency.nullish(),
  amount_subtotal: stripeAmount.nullish(),
  amount_total: stripeAmount.nullish(),
  total_details: z.object({ amount_tax: stripeAmount }).nullish(),
  metadata,
});
const invoice = z.object({
  id: stripeId,
  status: z.string().nullable(),
  billing_reason: z.string().nullish(),
  customer: stripeReference.nullish(),
  customer_email: email,
  customer_name: name,
  customer_address: address,
  currency,
  total: z.int(),
  total_excluding_tax: z.int().nullish(),
  subtotal: z.int(),
  status_transitions: z.object({ paid_at: timestamp.nullish() }),
  parent: z
    .object({
      subscription_details: z.object({ subscription: stripeReference, metadata }).nullish(),
    })
    .nullish(),
});
const subscription = z.object({ id: stripeId, metadata });
export const stripeInvoiceParent = invoice.pick({ parent: true }).extend({
  billing_reason: invoice.shape.billing_reason.optional(),
  status_transitions: invoice.shape.status_transitions.optional(),
});
export const charge = z.object({
  id: stripeId,
  payment_intent: stripeReference.nullish(),
  currency,
  amount: stripeAmount,
  amount_refunded: stripeAmount,
});
const dispute = z.object({
  id: stripeId,
  charge: stripeReference,
  amount: stripeAmount,
  currency,
  status: z.string(),
});
const customerChange = z.object({ id: stripeId, address });

const envelope = z.object({
  id: stripeId,
  type: z.string(),
  created: timestamp,
  livemode: z.boolean(),
  api_version: z.string().nullish(),
  data: z.object({ object: z.unknown() }),
});

const payloads = {
  "checkout.session.completed": checkout,
  "checkout.session.async_payment_succeeded": checkout,
  "invoice.paid": invoice,
  "invoice.payment_failed": invoice,
  "customer.subscription.created": subscription,
  "customer.subscription.updated": subscription,
  "customer.subscription.deleted": subscription,
  "customer.subscription.paused": subscription,
  "customer.subscription.resumed": subscription,
  "customer.updated": customerChange,
  "charge.refunded": charge,
  "charge.dispute.created": dispute,
  "charge.dispute.funds_withdrawn": dispute,
};
type Payloads = typeof payloads;
type StripePayload = {
  [K in keyof Payloads]: { type: K; object: z.output<Payloads[K]> };
}[keyof Payloads];

export function parseStripeEvent(raw: string) {
  try {
    return envelope.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

export function stripePayload(type: string, value: unknown): StripePayload | null {
  if (!Object.hasOwn(payloads, type)) return null;
  const key = type as keyof Payloads;
  const result = payloads[key].safeParse(value);
  return result.success ? ({ type: key, object: result.data } as StripePayload) : null;
}

export type StripeInvoice = z.output<typeof invoice>;
export type StripeCheckout = z.output<typeof checkout>;
export type StripeCharge = z.output<typeof charge>;
export type StripeDispute = z.output<typeof dispute>;

export async function acceptStripeWebhook({
  raw,
  header,
  secret,
  connection,
  now,
}: WebhookRequest) {
  const signature = header("stripe-signature");
  if (!secret || !signature || !(await verifyStripeSignature(secret, signature, raw, now))) {
    return {
      kind: "refuse",
      status: 401,
      code: "invalid_signature",
      message: "The signature does not match",
    } as const;
  }
  const event = parseStripeEvent(raw);
  if (!event || event.livemode !== (connection.mode === "live")) {
    return {
      kind: "refuse",
      status: 400,
      code: "invalid_body",
      message: "Not a Stripe event for this mode",
    } as const;
  }
  if (!Object.hasOwn(payloads, event.type)) return { kind: "acknowledge" } as const;
  if (event.api_version !== stripeApiVersion) {
    return {
      kind: "refuse",
      status: 400,
      code: "unsupported_api_version",
      message: `Set the Stripe webhook API version to ${stripeApiVersion}`,
    } as const;
  }
  const payload = stripePayload(event.type, event.data.object);
  if (!payload) {
    return {
      kind: "refuse",
      status: 400,
      code: "invalid_body",
      message: "The Stripe event is missing required fields",
    } as const;
  }
  return {
    kind: "record",
    eventId: event.id,
    type: event.type,
    body: JSON.stringify({ ...event, data: { object: payload.object } }),
  } as const;
}

async function verifyStripeSignature(secret: string, header: string, raw: string, now: Date) {
  const parts = header.split(",").map((part) => part.trim());
  const time = parts.find((part) => /^t=\d{1,12}$/.test(part))?.slice(2);
  if (!time || Math.abs(now.getTime() / 1000 - Number(time)) > 300) return false;
  const signatures = parts.filter((part) => /^v1=[a-f0-9]{64}$/.test(part));
  if (signatures.length === 0) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const data = encoder.encode(`${time}.${raw}`);
  for (const signature of signatures) {
    const bytes = Uint8Array.from(signature.slice(3).match(/../g) ?? [], (byte) =>
      Number.parseInt(byte, 16),
    );
    if (await crypto.subtle.verify("HMAC", key, bytes, data)) return true;
  }
  return false;
}
