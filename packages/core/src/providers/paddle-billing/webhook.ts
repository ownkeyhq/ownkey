import { z } from "zod";
import type { WebhookRequest } from "../adapter";
import { countryCode } from "../customer-country";
import {
  paddleAmount,
  paddleCurrency,
  paddleCustomerId,
  paddleDate,
  paddleProductId,
  paddleSubscriptionId,
  paddleTransactionId,
} from "./client";

const customData = z
  .object({
    ownkey_checkout_id: z
      .string()
      .regex(/^chk_[a-z\d]{20}$/)
      .optional()
      .catch(undefined),
  })
  .nullish();
const unitPrice = z.object({ amount: paddleAmount, currency_code: paddleCurrency });
const price = z.object({
  product_id: paddleProductId,
  unit_price: unitPrice,
  tax_mode: z.string(),
  billing_cycle: z.object({ interval: z.string(), frequency: z.int().positive() }).nullable(),
});
const item = z.object({ quantity: z.int().positive(), price });
export const paddleSubscription = z.object({
  id: paddleSubscriptionId,
  customer_id: paddleCustomerId,
  status: z.enum(["active", "canceled", "past_due", "paused", "trialing"]),
  updated_at: paddleDate,
  next_billed_at: paddleDate.nullable(),
  current_billing_period: z.object({ ends_at: paddleDate }).nullable(),
  scheduled_change: z.object({ action: z.string(), effective_at: paddleDate }).nullable(),
  items: z.array(item),
  custom_data: customData,
  import_meta: z.object({ imported_from: z.string(), external_id: z.string().nullish() }).nullish(),
});
export type PaddleSubscription = z.output<typeof paddleSubscription>;

export const paddleTransaction = z.object({
  id: paddleTransactionId,
  status: z.literal("completed"),
  origin: z.string(),
  customer_id: paddleCustomerId,
  address_id: z
    .string()
    .regex(/^add_[a-z\d]{26}$/)
    .nullish(),
  subscription_id: paddleSubscriptionId.nullable(),
  custom_data: customData,
  currency_code: paddleCurrency,
  items: z.array(item),
  details: z.object({
    totals: z.object({
      subtotal: paddleAmount,
      discount: paddleAmount,
      tax: paddleAmount,
      total: paddleAmount,
      grand_total: paddleAmount,
      fee: paddleAmount.nullable(),
      earnings: paddleAmount.nullable(),
      currency_code: paddleCurrency,
    }),
  }),
  payments: z.array(z.object({ status: z.string(), captured_at: paddleDate.nullable() })),
});
export type PaddleTransaction = z.output<typeof paddleTransaction>;

const adjustment = z.object({
  id: z.string().regex(/^adj_[a-z\d]{26}$/),
  action: z.string(),
  status: z.string(),
  transaction_id: paddleTransactionId,
  currency_code: paddleCurrency,
  totals: z.object({
    subtotal: paddleAmount,
    tax: paddleAmount,
    fee: paddleAmount.optional(),
    currency_code: paddleCurrency,
  }),
  updated_at: paddleDate,
});
export type PaddleAdjustment = z.output<typeof adjustment>;

const address = z.object({ customer_id: paddleCustomerId, country_code: countryCode });
const payloads = {
  "transaction.completed": paddleTransaction,
  "adjustment.created": adjustment,
  "adjustment.updated": adjustment,
  "subscription.created": paddleSubscription,
  "subscription.imported": paddleSubscription,
  "subscription.activated": paddleSubscription,
  "subscription.updated": paddleSubscription,
  "subscription.canceled": paddleSubscription,
  "subscription.past_due": paddleSubscription,
  "subscription.paused": paddleSubscription,
  "subscription.resumed": paddleSubscription,
  "subscription.trialing": paddleSubscription,
  "address.created": address,
  "address.updated": address,
};

type Payloads = typeof payloads;
type PaddleEvent = {
  [K in keyof Payloads]: {
    event_id: string;
    event_type: K;
    occurred_at: string;
    data: z.output<Payloads[K]>;
  };
}[keyof Payloads];

const envelope = z.object({
  event_id: z.string().regex(/^evt_[a-z\d]{26}$/),
  event_type: z.string(),
  occurred_at: paddleDate,
  data: z.record(z.string(), z.unknown()),
});

export function parsePaddleEvent(raw: string): PaddleEvent | "ignored" | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const { data: event } = envelope.safeParse(value);
  if (!event) return null;
  if (!Object.hasOwn(payloads, event.event_type)) return "ignored";
  if (
    event.event_type === "transaction.completed" &&
    typeof event.data.origin === "string" &&
    !["api", "web", "subscription_recurring"].includes(event.data.origin)
  )
    return "ignored";
  const data = payloads[event.event_type as keyof Payloads].safeParse(event.data);
  return data.success ? ({ ...event, data: data.data } as PaddleEvent) : null;
}

async function signed(raw: string, header: string, secret: string, now: Date) {
  const parts = header.split(";").map((part) => part.trim());
  const times = parts.filter((part) => /^ts=\d{1,12}$/.test(part));
  const time = times[0]?.slice(3);
  if (times.length !== 1 || !time || Math.abs(now.getTime() / 1000 - Number(time)) > 5)
    return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const data = encoder.encode(`${time}:${raw}`);
  for (const part of parts) {
    if (!/^h1=[a-f0-9]{64}$/.test(part)) continue;
    const signature = Uint8Array.from(part.slice(3).match(/../g) ?? [], (byte) =>
      Number.parseInt(byte, 16),
    );
    if (await crypto.subtle.verify("HMAC", key, signature, data)) return true;
  }
  return false;
}

export async function acceptPaddleWebhook({ raw, header, secret, now }: WebhookRequest) {
  const signature = header("paddle-signature");
  if (!secret || !signature || !(await signed(raw, signature, secret, now))) {
    return {
      kind: "refuse",
      status: 401,
      code: "invalid_signature",
      message: "The signature does not match",
    } as const;
  }
  const event = parsePaddleEvent(raw);
  if (!event)
    return {
      kind: "refuse",
      status: 400,
      code: "invalid_body",
      message: "Not a Paddle Billing event",
    } as const;
  if (event === "ignored") return { kind: "acknowledge" } as const;
  return {
    kind: "record",
    eventId: event.event_id,
    type: event.event_type,
    body: JSON.stringify(event),
  } as const;
}
