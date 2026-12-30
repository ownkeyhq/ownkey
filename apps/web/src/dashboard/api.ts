import type { HostedTierId } from "@ownkey/core/billing/tiers";
import type { ReportBucket } from "@ownkey/core/report-buckets";
import type { OpName, Output } from "@ownkeyhq/sdk";
// The SDK's Input type keeps an empty body's Record<string, never>, which rejects the path
// fields of body-less operations; this mirrors it without that until packages/sdk fixes it.
import type { operations } from "../../../../packages/sdk/src/openapi.ts";
import { ApiError, parseResponse } from "../shared/errors.ts";
import { requestLink } from "../shared/link-request.ts";

export type { Output };

type Part<T> = [T] extends [never] ? object : T extends undefined ? object : NonNullable<T>;
type Body<O> = O extends { requestBody: { content: { "application/json": infer B } } }
  ? B extends Record<string, never>
    ? object
    : B
  : object;
type Input<N extends OpName> = Part<operations[N]["parameters"]["path"]> &
  Part<operations[N]["parameters"]["query"]> &
  Body<operations[N]>;

export interface Me {
  email: string;
  role: "owner" | "admin" | "support";
  seller_id: string;
  seller_name: string;
}

async function send(method: "GET" | "POST" | "DELETE", path: string, body?: object) {
  const init: RequestInit = { method, credentials: "same-origin", cache: "no-store" };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return parseResponse(await fetch(path, init));
}

type CustomerSubscriptionStatus = "active" | "past_due" | "paused" | "canceled" | "ended" | "none";
type CustomerSort = "activity" | "payments" | "licenses" | "revenue";
type CustomerCursor = { id: string; value: string | number };
type CustomerSummary = Output<"customers.list">["customers"][number] & {
  status: CustomerSubscriptionStatus;
  activity_at: string;
  payment_count: number;
  license_count: number;
  revenue: { currency: string; amount: number; missing_count: number; known_count: number }[];
  matched: "email" | "name" | "key" | null;
  license_id: string | null;
  license_key: string | null;
};

export type Notification = {
  id: string;
  kind: "sale" | "renewal" | "refund" | "chargeback" | "subscription_canceled" | "renewal_failed";
  title: string;
  body: string;
  url: string;
  amount: number | null;
  currency: string | null;
  created_at: string;
  read_at: string | null;
};
export type NotificationEvents = {
  sales: boolean;
  renewals: boolean;
  refunds: boolean;
  subscriptions: boolean;
};
export type PushDevice = {
  id: string;
  endpoint: string;
  user_agent: string | null;
  created_at: string;
};
export type NotificationSettings = {
  events: NotificationEvents;
  devices: PushDevice[];
  push_key: string | null;
};

type ReportBasis = "sales" | "net" | "revenue";
type PaymentFilters = NonNullable<operations["payments.list"]["parameters"]["query"]>;
type OverviewQuery = NonNullable<operations["overview.summary"]["parameters"]["query"]>;
type ReportInput = Omit<OverviewQuery, "provider" | "period"> & {
  period?: NonNullable<OverviewQuery["period"]> | "all";
  from?: string;
  to?: string;
  basis?: ReportBasis;
  currency?: string;
  provider?: PaymentFilters["provider"];
};

interface DashboardOps {
  "automation.history": {
    input: { cursor?: string };
    output: {
      items: {
        id: string;
        event: string;
        event_id: string;
        api_key_id: string;
        status: "pending" | "delivered" | "failed" | "canceled";
        attempts: number;
        created_at: string;
        next_attempt_at: string | null;
        updated_at: string;
        can_retry: boolean;
      }[];
      next: string | null;
    };
  };
  "automation.retry": { input: { delivery_id: string }; output: { id: string } };
  "hostedBilling.get": {
    input: Record<string, never>;
    output:
      | { state: "unavailable" }
      | { state: "custom" | "checkout_open"; trial_ends_at: string | null }
      | { state: "subscribe"; tier: HostedTierId; trial_ends_at: string | null }
      | { state: "subscribed"; payment_due: boolean };
  };
  "hostedBilling.trialLimits": {
    input: Record<string, never>;
    output: {
      limits: {
        licenses: number;
        license_limit: number;
        event_bytes: number;
        event_byte_limit: number;
        requests_per_minute: number;
      } | null;
    };
  };
  "hostedBilling.checkout": { input: { check_payment?: boolean }; output: { url: string } };
  "hostedBilling.portal": { input: Record<string, never>; output: { url: string } };
  "notifications.list": {
    input: { before?: string; limit?: number };
    output: { notifications: Notification[]; unread: number };
  };
  "notifications.markRead": {
    input: { notification?: string };
    output: { unread: number };
  };
  "notifications.getSettings": { input: Record<string, never>; output: NotificationSettings };
  "notifications.updateSettings": {
    input: Partial<NotificationEvents>;
    output: NotificationSettings;
  };
  "notifications.registerDevice": {
    input: { endpoint: string; p256dh: string; auth: string; user_agent?: string };
    output: PushDevice;
  };
  "notifications.removeDevice": { input: { device: string }; output: { removed: true } };
  "notifications.testDevice": {
    input: { device: string };
    output: { result: "delivered" | "removed" | "failed"; status: number };
  };
  "matchQueue.listForDashboard": {
    input: Input<"matchQueue.list"> & { brand?: string; connection?: string; sort?: "oldest" };
    output: Output<"matchQueue.list">;
  };
  "customers.listSummaries": {
    input: {
      customer?: string | undefined;
      brand?: string | undefined;
      basis?: ReportBasis;
      product?: string | undefined;
      status?: CustomerSubscriptionStatus | undefined;
      q?: string | undefined;
      sort?: CustomerSort | undefined;
      currency?: string | undefined;
      before?: CustomerCursor | undefined;
      limit?: number | undefined;
    };
    output: {
      customers: CustomerSummary[];
      currencies: string[];
      next_cursor: CustomerCursor | null;
      exact_license_id: string | null;
      query_has_key_match: boolean;
    };
  };
  "payments.listDashboard": {
    input: Input<"payments.list"> & {
      q?: string;
      product?: string;
      products?: string[];
      providers?: PaymentFilters["providers"];
      types?: ("new" | "renewal" | "upgrade" | "refunded")[];
      sort?: "newest" | "oldest" | "amount";
      currency?: string;
    };
    output: {
      payments: (Output<"payments.get"> & { products: PaymentProduct[] })[];
      currencies: string[];
    };
  };
  "providerEvents.listForDashboard": {
    input: Input<"providerEvents.list"> & { brand?: string; sort?: "newest" | "oldest" };
    output: Output<"providerEvents.list">;
  };
  "licenses.listForDashboard": {
    input: Input<"licenses.list"> & {
      q?: string;
      products?: string[];
      statuses?: Output<"licenses.list">["licenses"][number]["state"][];
      sort?: "newest" | "oldest" | "expires" | "sites";
      before_sites?: number;
    };
    output: Omit<Output<"licenses.list">, "licenses"> & {
      licenses: (Output<"licenses.list">["licenses"][number] & {
        product_logo_url: string | null;
        sites: { production: number; staging: number; local: number };
      })[];
      query_has_key_match: boolean;
    };
  };
  "connections.listPriceWarnings": {
    input: Record<string, never>;
    output: { connection_ids: string[] };
  };
  "overview.summaryForDashboard": {
    input: ReportInput;
    output: OverviewSummary;
  };
  "overview.chart": {
    input: ReportInput & { bucket?: ReportBucket };
    output: OverviewChart;
  };
  "overview.validLicenseHistory": {
    /** Without a first day, all time. */
    input: { from?: string; to: string; brand?: string };
    output: { daily: { date: string; count: number }[] };
  };
  "overview.productionSiteHistory": {
    /** Without a first day, all time. */
    input: { from?: string; to: string; brand?: string };
    output: { daily: { date: string; count: number }[] };
  };
  "products.statsForDashboard": {
    input: { brand?: string } & ReportInput;
    output: {
      from: string;
      to: string;
      currency: string | null;
      currencies: string[];
      products: {
        id: string;
        revenue: number;
        missing_count: number;
        known_count: number;
        new_licenses: number;
        valid_licenses: number;
        daily: { date: string; revenue: number; valid: number }[];
      }[];
    };
  };
  "licenses.statusHistory": {
    input: { brand?: string; products?: string[] };
    output: {
      from: string;
      to: string;
      daily: { date: string; valid: number; expiring: number; disabled: number }[];
    };
  };
  "payments.listByCustomerWithMoney": {
    input: { customer: string };
    output: {
      payments: (Output<"payments.listByCustomer">["payments"][number] &
        PaymentMoney & { brand_id: string; products: PaymentProduct[] })[];
    };
  };
}

export type DashboardOpName = OpName | keyof DashboardOps;
export type DashboardInput<N extends DashboardOpName> = N extends keyof DashboardOps
  ? DashboardOps[N]["input"]
  : N extends OpName
    ? Input<N>
    : never;
export type DashboardOutput<N extends DashboardOpName> = N extends keyof DashboardOps
  ? DashboardOps[N]["output"]
  : N extends OpName
    ? Output<N>
    : never;

type PaymentProduct = { id: string; name: string; logo_url: string | null };

type PublicOverviewSummary = Output<"overview.summary">;
type ReportSpan = {
  /** Null for chosen dates. */
  period: PublicOverviewSummary["period"] | null;
  /** Whether the report includes today. */
  ongoing: boolean;
  from: string;
  to: string;
  previous_from: string;
  previous_to: string;
};
export type OverviewSummary = Omit<
  PublicOverviewSummary,
  keyof ReportSpan | "revenue" | "top_products"
> &
  ReportSpan & {
    revenue: (Omit<PublicOverviewSummary["revenue"][number], "daily"> & {
      missing_count: number;
      known_count: number;
      previous_missing_count: number;
      has_transactions: boolean;
      daily: (PublicOverviewSummary["revenue"][number]["daily"][number] & {
        missing_count: number;
        known_count: number;
      })[];
    })[];
    top_products: (PublicOverviewSummary["top_products"][number] & {
      missing_count: number;
      known_count: number;
      sales_only: boolean;
    })[];
  };

type AmountCount = { amount: number; count: number; missing_count: number };
export type OverviewChart = ReportSpan & {
  bucket: ReportBucket;
  currencies: string[];
  currency: string | null;
  amount: number;
  previous_amount: number;
  missing_count: number;
  known_count: number;
  previous_missing_count: number;
  products: {
    id: string;
    name: string;
    logo_url: string | null;
    amount: number;
    count: number;
    missing_count: number;
    new_licenses: number;
  }[];
  other: AmountCount & { products: number; new_licenses: number };
  buckets: {
    date: string;
    days: number;
    new: AmountCount;
    renewal: AmountCount;
    upgrade: AmountCount;
    refunds: AmountCount;
    products: AmountCount[];
    product_refunds?: number[];
    other: AmountCount;
    /** The days of the earlier period this point compares with. */
    previous: { from: string; to: string; amount: number } | null;
  }[];
};

interface PaymentMoney {
  tax_amount: number | null;
  fee_amount: number | null;
  net_amount: number | null;
}

let afterWrite = () => {};

/** Sets what runs when a request that may have changed data ends, also when it failed. */
export function onWrite(callback: () => void) {
  afterWrite = callback;
}

export async function read<N extends DashboardOpName>(
  name: N,
  input: DashboardInput<N>,
): Promise<DashboardOutput<N>> {
  return (await send("POST", `/app/ops/${name}`, input)) as DashboardOutput<N>;
}

/** Runs an operation as a write, so everything loaded before it counts as stale. */
export async function op<N extends DashboardOpName>(
  name: N,
  input: DashboardInput<N>,
): Promise<DashboardOutput<N>> {
  try {
    return await read(name, input);
  } finally {
    afterWrite();
  }
}

type UploadOpName =
  "brands.uploadLogo" | "products.uploadLogo" | "releases.addAsset" | "imports.edd.upload";

export async function upload<N extends UploadOpName>(
  name: N,
  input: DashboardInput<N>,
  file: Blob,
  {
    onProgress,
    signal,
  }: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<Output<N>> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) query.append(key, String(item));
  }

  const xhr = new XMLHttpRequest();
  const abort = () => xhr.abort();
  try {
    await new Promise<void>((resolve, reject) => {
      xhr.open("POST", `/app/uploads/${name}?${query}`);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      if (onProgress) xhr.upload.onprogress = ({ loaded, total }) => onProgress(loaded, total);
      xhr.onload = () => resolve();
      xhr.onerror = () => reject(new ApiError(0, "network", ""));
      xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
      signal?.addEventListener("abort", abort, { once: true });
      xhr.send(file);
    });
    return (await parseResponse(
      new Response(xhr.responseText || null, { status: xhr.status }),
    )) as Output<N>;
  } finally {
    signal?.removeEventListener("abort", abort);
    afterWrite();
  }
}

export async function me(): Promise<Me | null> {
  try {
    return (await send("GET", "/app/me")) as Me;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

export interface LinkAccount {
  email: string;
  seller_name: string;
}

export const session = {
  requestLink: (email: string, slot: HTMLElement | null) =>
    requestLink(slot, "seller_signin", "/app/sign-in", { email }),
  requestSignupLink: (email: string, sellerName: string, slot: HTMLElement | null) =>
    requestLink(slot, "seller_signup", "/app/sign-up", { email, seller_name: sellerName }),
  /** Without `confirmed`, a link asked for in another browser only names its account. */
  exchange: (code: string, signingUp: boolean, confirmed?: true) =>
    send("POST", signingUp ? "/app/sign-up/session" : "/app/session", {
      code,
      confirmed,
    }) as Promise<{ signed_in: true } | ({ signed_in: false } & LinkAccount)>,
  end: () => send("DELETE", "/app/session"),
};
