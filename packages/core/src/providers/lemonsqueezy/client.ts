import { z } from "zod";
import { Refusal } from "../../ops/registry";

const apiBase = "https://api.lemonsqueezy.com";

export interface LsResource<A = Record<string, unknown>> {
  type: string;
  id: string;
  attributes: A;
}

interface LsPage<A> {
  data: LsResource<A>[];
  links?: { next?: string | null };
}

const subscriptionLinkResponse = z.object({
  data: z.object({
    type: z.literal("subscriptions"),
    id: z.string(),
    attributes: z.object({
      urls: z.record(z.string(), z.unknown()),
    }),
  }),
});

const httpsUrl = z.url({ protocol: /^https$/ });

export class LemonSqueezyUnreachable extends Error {
  constructor() {
    super("Lemon Squeezy could not be reached");
  }
}

export class LemonSqueezyRateLimited extends Refusal {
  constructor(
    readonly headers: Headers,
    message: string,
  ) {
    super("provider_error", message, 502);
  }

  seconds(): number {
    const header = this.headers.get("retry-after");
    const after = header === null ? Number.NaN : Number(header);
    return Number.isFinite(after) && after >= 0 ? Math.min(Math.ceil(after), 3600) : 60;
  }
}

export class LemonSqueezy {
  constructor(
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch,
  ) {}

  async get<T>(path: string): Promise<T>;
  async get<T>(path: string, ifMissing: null): Promise<T | null>;
  async get<T>(path: string, ifMissing?: null): Promise<T | null> {
    const url = path.startsWith("https://") ? path : `${apiBase}${path}`;
    if (!url.startsWith(`${apiBase}/`))
      throw new Error("refusing a Lemon Squeezy URL on another host");
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetcher(url, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/vnd.api+json",
        },
      }).catch(() => {
        throw new LemonSqueezyUnreachable();
      });
      if (res.ok) return (await res.json()) as T;
      await res.body?.cancel();
      if (res.status === 404 && ifMissing === null) return null;
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        const wait = Number(res.headers.get("retry-after") ?? "1");
        await new Promise((r) =>
          setTimeout(r, Math.min(Number.isFinite(wait) ? wait : 1, 5) * 1000),
        );
        continue;
      }
      if (res.status === 401) {
        throw new Refusal("provider_unauthorized", "Lemon Squeezy refused the API key", 502);
      }
      if (res.status === 429) {
        throw new LemonSqueezyRateLimited(
          res.headers,
          `Lemon Squeezy answered 429 for ${path.split("?")[0]}`,
        );
      }
      throw new Refusal(
        "provider_error",
        `Lemon Squeezy answered ${res.status} for ${path.split("?")[0]}`,
        502,
      );
    }
  }

  async subscriptionUrl(
    id: string,
    kind: "update_payment_method" | "customer_portal",
  ): Promise<string> {
    const unavailable = () =>
      new Refusal("provider_error", "Could not get the Lemon Squeezy subscription link", 502);
    let response: unknown;
    try {
      response = await this.get<unknown>(`/v1/subscriptions/${encodeURIComponent(id)}`);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw unavailable();
    }
    const parsed = subscriptionLinkResponse.safeParse(response);
    if (!parsed.success || parsed.data.data.id !== id) throw unavailable();
    const link = httpsUrl.safeParse(parsed.data.data.attributes.urls[kind]);
    if (!link.success) throw unavailable();
    return link.data;
  }

  async orderInvoice(id: string): Promise<unknown> {
    const res = await this.fetcher(
      `${apiBase}/v1/orders/${encodeURIComponent(id)}/generate-invoice`,
      {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/vnd.api+json",
        },
      },
    );
    if (res.ok) return res.json();
    await res.body?.cancel();
    throw new Refusal(
      "provider_error",
      `Lemon Squeezy answered ${res.status} for invoice generation`,
      502,
    );
  }

  // DELETE /v1/subscriptions/{id} cancels at the end of the period; Lemon Squeezy keeps it active
  // until ends_at.
  async cancelSubscription(id: string): Promise<void> {
    const res = await this.fetcher(`${apiBase}/v1/subscriptions/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/vnd.api+json" },
    });
    await res.body?.cancel();
    if (!res.ok) {
      throw new Refusal("provider_error", `Lemon Squeezy answered ${res.status} for a cancel`, 502);
    }
  }

  async all<A>(path: string): Promise<LsResource<A>[]> {
    const out: LsResource<A>[] = [];
    let next: string | null | undefined = path;
    while (next) {
      const page: LsPage<A> = await this.get<LsPage<A>>(next);
      out.push(...page.data);
      next = page.links?.next;
    }
    return out;
  }
}
