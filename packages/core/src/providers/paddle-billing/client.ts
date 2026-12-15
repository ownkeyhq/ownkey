import { z } from "zod";
import { Refusal } from "../../ops/registry";

export const paddleAccountPattern = /^slr_[a-z\d]{26}$/;
export const paddleTransactionId = z.string().regex(/^txn_[a-z\d]{26}$/);
export const paddleSubscriptionId = z.string().regex(/^sub_[a-z\d]{26}$/);
export const paddleCustomerId = z.string().regex(/^ctm_[a-z\d]{26}$/);
export const paddleProductId = z.string().regex(/^pro_[a-z\d]{26}$/);
export const paddleCurrency = z.string().regex(/^[A-Z]{3}$/);
export const paddleAmount = z
  .string()
  .regex(/^\d{1,16}$/)
  .refine((value) => Number.isSafeInteger(Number(value)));
export const paddleDate = z.iso.datetime();

export function paddleKeyFor(key: string, mode: "sandbox" | "live") {
  return new RegExp(
    `^pdl_${mode === "sandbox" ? "sdbx" : "live"}_apikey_[a-z0-9]{26}_[a-zA-Z0-9]{22}_[a-zA-Z0-9]{3}$`,
  ).test(key);
}

export class PaddleBillingError extends Refusal {
  constructor(readonly providerStatus: number) {
    super("provider_error", `Paddle Billing answered ${providerStatus}`, 502);
  }
}

export class PaddleBilling {
  constructor(
    private readonly key: string,
    private readonly mode: "sandbox" | "live",
    private readonly fetcher: typeof fetch,
  ) {}

  async request<T extends z.ZodType>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    schema: T,
    body?: object,
    timeout = 8000,
  ): Promise<z.output<T>> {
    const host = this.mode === "sandbox" ? "sandbox-api.paddle.com" : "api.paddle.com";
    const response = await this.fetcher(`https://${host}/${path}`, {
      method,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${this.key}`,
        "Paddle-Version": "1",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new PaddleBillingError(response.status);
    }
    const envelope = z
      .object({ data: z.unknown() })
      .safeParse(await response.json().catch(() => null));
    const result = schema.safeParse(envelope.data?.data);
    if (!result.success) {
      throw new Refusal("provider_error", "Paddle Billing returned an unexpected response", 502);
    }
    return result.data;
  }

  async account(storeId: string | null, timeout = 2000) {
    const account = await this.request(
      "GET",
      "account",
      z.object({
        id: z.string().regex(paddleAccountPattern),
        display_name: z.string().nullish(),
        legal_name: z.string().nullish(),
        website: z.httpUrl().nullish().catch(null),
      }),
      undefined,
      timeout,
    );
    if (account.id !== storeId) {
      throw new Refusal(
        "invalid_input",
        "store_id: This API key belongs to a different Paddle Billing account",
        400,
      );
    }
    return account;
  }

  async defaultTaxBehavior() {
    const tax = await this.request(
      "GET",
      "settings/tax",
      z.object({
        default_tax_mode: z.enum(["exclusive", "inclusive", "location"]),
      }),
      undefined,
      2000,
    ).catch(() => null);
    return tax?.default_tax_mode ?? null;
  }
}

export function httpsUrl(value: string) {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password ? url : null;
}
