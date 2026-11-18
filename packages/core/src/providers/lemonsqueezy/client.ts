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

export class LemonSqueezy {
  constructor(
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch,
  ) {}

  async get<T>(path: string): Promise<T> {
    const url = path.startsWith("https://") ? path : `${apiBase}${path}`;
    if (!url.startsWith(`${apiBase}/`))
      throw new Error("refusing a Lemon Squeezy URL on another host");
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetcher(url, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/vnd.api+json",
        },
      });
      if (res.ok) return (await res.json()) as T;
      await res.body?.cancel();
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
      throw new Refusal(
        "provider_error",
        `Lemon Squeezy answered ${res.status} for ${path.split("?")[0]}`,
        502,
      );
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
