import { z } from "zod";
import { Refusal } from "../../ops/registry";

const bases = {
  live: "https://api.polar.sh",
  sandbox: "https://sandbox-api.polar.sh",
} as const;

const customerProfile = z.object({
  id: z.string(),
  email: z.string().nullish(),
  external_id: z.string().nullable(),
  organization_id: z.string(),
});
const customerPage = z.object({
  items: z.array(customerProfile),
  pagination: z.object({ max_page: z.int().nonnegative() }),
});
type CustomerProfile = z.infer<typeof customerProfile>;

export type PolarMode = keyof typeof bases;

export class Polar {
  constructor(
    private readonly token: string,
    readonly mode: PolarMode,
    private readonly fetcher: typeof fetch,
  ) {}

  async listCustomers(organization: string): Promise<CustomerProfile[]> {
    const profiles = new Map<string, CustomerProfile>();
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({
        organization_id: organization,
        page: String(page),
        limit: "100",
        sorting: "created_at",
      });
      const data = customerPage.parse(await this.readCustomerData(`/v1/customers/?${query}`));
      for (const item of data.items) {
        if (item.organization_id !== organization) {
          throw new Refusal(
            "provider_error",
            "Polar returned a customer outside the organization",
            502,
          );
        }
        profiles.set(item.id, item);
      }
      if (page >= data.pagination.max_page) return [...profiles.values()];
    }
  }

  async getCustomer(id: string, organization: string): Promise<CustomerProfile> {
    const profile = customerProfile.parse(
      await this.readCustomerData(`/v1/customers/${encodeURIComponent(id)}`),
    );
    if (profile.id !== id || profile.organization_id !== organization) {
      throw new Refusal("provider_error", "Polar returned an unexpected customer", 502);
    }
    return profile;
  }

  async setCustomerExternalId(id: string, externalId: string): Promise<boolean> {
    const response = await this.requestOnce("PATCH", `/v1/customers/${encodeURIComponent(id)}`, {
      external_id: externalId,
    });
    await response.body?.cancel();
    if ([404, 409, 422].includes(response.status)) return false;
    if (!response.ok) {
      throw new Refusal(
        "provider_error",
        `Polar refused the customer update (${response.status})`,
        502,
      );
    }
    return true;
  }

  private async readCustomerData(path: string): Promise<unknown> {
    const response = await this.requestResponse("GET", path);
    if (response.ok) return response.json();
    await response.body?.cancel();
    throw new Refusal(
      "provider_error",
      `Polar refused the customer read (${response.status})`,
      502,
    );
  }

  async request<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    version?: "2026-04",
  ): Promise<T> {
    const res = await this.requestResponse(method, path, body, signal, version);
    if (res.ok) return (await res.json()) as T;
    if (res.status === 401 || res.status === 403) {
      throw new Refusal("provider_unauthorized", "Polar refused the organization token", 502);
    }
    const detail = (await res.text()).slice(0, 300);
    throw new Refusal(
      "provider_error",
      `Polar answered ${res.status} for ${method} ${path.split("?")[0]}: ${detail}`,
      502,
    );
  }

  async requestResponse(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    version?: "2026-04" | "2026-10",
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const res = await this.requestOnce(method, path, body, signal, version);
      if ((res.status !== 429 && res.status < 500) || attempt === 2) return res;
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }

  requestOnce(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    version?: "2026-04" | "2026-10",
  ): Promise<Response> {
    return this.fetcher(`${bases[this.mode]}${path}`, {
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
  }
}
