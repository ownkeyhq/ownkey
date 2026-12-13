import { z } from "zod";
import { Refusal } from "../../ops/registry";

export const stripeApiVersion = "2026-11-18.endive";
export const stripeModes = ["billing", "managed_payments"] as const;

export const stripeId = z.string().regex(/^[A-Za-z]+_[A-Za-z0-9_]{1,200}$/);
export const stripeReference = z
  .union([stripeId, z.object({ id: stripeId })])
  .transform((value) => (typeof value === "string" ? value : value.id));
export const stripeCurrency = z
  .string()
  .regex(/^[a-z]{3}$/)
  .transform((value) => value.toUpperCase());
export const stripeAmount = z.int().nonnegative();
const stripeTime = z.int().min(0).max(253402300799);
export const stripeDate = stripeTime.transform((value) => new Date(value * 1000).toISOString());

// Stripe represents ISK and UGX with two extra decimal places on its API.
export function currencyFactor(currency: string) {
  return currency === "ISK" || currency === "UGX" ? 100 : 1;
}

export function restrictedKeyFor(key: string, mode: "sandbox" | "live") {
  return new RegExp(`^rk_${mode === "sandbox" ? "test" : "live"}_[A-Za-z0-9]+$`).test(key);
}

export class StripeError extends Refusal {
  constructor(readonly providerStatus: number) {
    super("provider_error", `Stripe answered ${providerStatus}`, 502);
  }
}

export class Stripe {
  constructor(
    private readonly key: string,
    private readonly fetcher: typeof fetch,
  ) {}

  async request<T extends z.ZodType>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    schema: T,
    fields: Record<string, string> = {},
    idempotencyKey?: string,
    timeout = 8000,
  ): Promise<z.output<T>> {
    const url = new URL(`https://api.stripe.com/v1/${path}`);
    const form = new URLSearchParams(fields);
    if (method === "GET") url.search = form.toString();
    const response = await this.fetcher(url, {
      method,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${this.key}`,
        "Stripe-Version": stripeApiVersion,
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      ...(method === "POST" ? { body: form } : {}),
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new StripeError(response.status);
    }
    const result = schema.safeParse(await response.json().catch(() => null));
    if (!result.success) {
      throw new Refusal("provider_error", "Stripe returned an unexpected response", 502);
    }
    return result.data;
  }
}

export function stripeUrl(value: string | null | undefined, hosts: readonly string[]) {
  if (!value) return null;
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && hosts.includes(url.host)
    ? value
    : null;
}
