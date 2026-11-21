import { Refusal } from "../../ops/registry";

const bases = {
  live: "https://api.polar.sh",
  sandbox: "https://sandbox-api.polar.sh",
} as const;

export type PolarMode = keyof typeof bases;

export class Polar {
  constructor(
    private readonly token: string,
    readonly mode: PolarMode,
    private readonly fetcher: typeof fetch,
  ) {}

  async request<T>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    version?: "2026-04",
  ): Promise<T> {
    const url = `${bases[this.mode]}${path}`;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const res = await this.fetcher(url, {
        method,
        ...(signal === undefined ? {} : { signal }),
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(version === undefined ? {} : { "Polar-Version": version }),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (res.ok) return (await res.json()) as T;
      const detail = (await res.text()).slice(0, 300);
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        throw new Refusal("provider_unauthorized", "Polar refused the organization token", 502);
      }
      throw new Refusal(
        "provider_error",
        `Polar answered ${res.status} for ${method} ${path.split("?")[0]}: ${detail}`,
        502,
      );
    }
  }
}
