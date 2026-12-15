import type { SQL } from "drizzle-orm";
import type { RefundCancellationTarget } from "../billing/refund-cancellation";
import type {
  CheckoutOffer,
  ConnectionRow,
  connections,
  payments,
  subscriptions,
} from "../db/schema";
import type { Statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { eddDashboardLinks } from "./edd/dashboard";
import { lemonSqueezyAdapter } from "./lemonsqueezy/adapter";
import { paddleBillingAdapter } from "./paddle-billing/adapter";
import { paddleClassicAdapter } from "./paddle-classic/adapter";
import { polarAdapter } from "./polar/adapter";
import { stripeAdapter } from "./stripe/adapter";

export type CheckoutKind = "new" | "renewal";

export interface CheckoutRequest {
  kind: CheckoutKind;
  offers: readonly CheckoutOffer[];
  snapshot?: boolean;
  discountId?: string | undefined;
  metadata?: Readonly<Record<string, string>> | undefined;
  customer?: { id: string; email: string; name: string | null } | undefined;
  ownkeyCheckoutId: string;
  successUrl: string | null;
  returnUrl?: string | undefined;
}

export interface ProviderCheckout {
  id: string | null;
  url: string;
  expiresAt: string;
}

export type WebhookOutcome =
  | { kind: "record"; eventId: string; type: string; body: string }
  | { kind: "acknowledge" }
  | { kind: "refuse"; status: 400 | 401; code: string; message: string };

export interface WebhookRequest {
  raw: string;
  header: (name: string) => string | undefined;
  secret: string | null;
  connection: ConnectionRow;
  d1: D1Database;
  now: Date;
}

export interface EventMarks {
  processed: (condition?: SQL) => Statement;
  failed: (error: string) => Statement;
  status: () => Promise<string | undefined>;
}

export type ManagedSubscription = Pick<
  typeof subscriptions.$inferSelect,
  "status" | "externalSubscriptionId" | "connectionId"
>;

export const managePages = ["portal", "update_payment", "cancel"] as const;
export type ManagePage = (typeof managePages)[number];

export type ReceiptPayment = Pick<
  typeof payments.$inferSelect,
  "kind" | "externalPaymentId" | "externalSubscriptionId"
>;

export interface DashboardTarget {
  mode: "live" | "sandbox";
  storeSlug: string | null;
}

export type DashboardLink = (target: DashboardTarget, id: string) => string | null;

export interface ProviderAdapter {
  webhook?: {
    path: string;
    mediaType?: { type: string; refusal: string };
    accept: (request: WebhookRequest) => Promise<WebhookOutcome>;
    apply: (
      ctx: OpContext,
      connection: ConnectionRow,
      body: string | null,
      marks: EventMarks,
    ) => Promise<void>;
  };
  checkout?: {
    kinds: readonly CheckoutKind[];
    reserveRenewals?: true;
    price: (
      amount: number,
      currency: string,
      connection: Pick<typeof connections.$inferSelect, "id" | "taxBehavior">,
    ) => { amount: number; currency: string };
    create: (
      ctx: OpContext,
      connection: ConnectionRow,
      request: CheckoutRequest,
    ) => Promise<ProviderCheckout>;
    renewalState?: (
      ctx: OpContext,
      connection: ConnectionRow,
      externalCheckoutId: string,
    ) => Promise<"payable" | "canceled" | "processing">;
    canReplace?: (
      ctx: OpContext,
      connection: ConnectionRow,
      externalCheckoutId: string,
    ) => Promise<boolean>;
  };
  cancelAtPeriodEnd?: (
    ctx: OpContext,
    connection: ConnectionRow,
    externalSubscriptionId: string,
  ) => Promise<void>;
  cancelAfterRefund?: (
    ctx: OpContext,
    connection: ConnectionRow,
    target: RefundCancellationTarget,
  ) => Promise<void>;
  moveNextCharge?: (
    ctx: OpContext,
    connection: ConnectionRow,
    move: { externalSubscriptionId: string; at: string; licenseId: string },
  ) => Promise<void>;
  manage?: {
    pages: (
      sub: Pick<ManagedSubscription, "status">,
      connection: { state: string },
    ) => readonly ManagePage[];
    resumePage?: ManagePage;
    link: (
      ctx: OpContext,
      connection: ConnectionRow,
      request: {
        sub: ManagedSubscription;
        page: ManagePage;
        customerId: string;
        returnUrl: () => Promise<string | null>;
      },
    ) => Promise<string>;
  };
  receipt?: {
    available: (payment: ReceiptPayment) => boolean;
    fetch: (
      ctx: OpContext,
      connection: ConnectionRow,
      payment: ReceiptPayment,
    ) => Promise<{ url: string }>;
  };
  receiptArchive?: (
    ctx: OpContext,
    connection: ConnectionRow,
    externalPaymentId: string,
  ) => Promise<{ url: string; kind: "order" | "invoice"; text: string }>;
  dashboardLinks?: {
    needsStoreSlug?: true;
    order?: DashboardLink;
    subscription?: DashboardLink;
    customer?: DashboardLink;
  };
  priceKey: "product" | "price" | null;
  sharedAcrossBrands?: true;
  subscriptionRules: { cancelHoldMs: number; pastDueEndsAtClose: boolean };
}

const importOnly: ProviderAdapter = {
  priceKey: null,
  subscriptionRules: { cancelHoldMs: 0, pastDueEndsAtClose: false },
};

let registry: ReadonlyMap<string, ProviderAdapter> | undefined;

function table() {
  registry ??= new Map([
    ["polar", polarAdapter],
    ["lemonsqueezy", lemonSqueezyAdapter],
    ["paddle_classic", paddleClassicAdapter],
    ["paddle_billing", paddleBillingAdapter],
    ["stripe", stripeAdapter],
    ["edd", { ...importOnly, dashboardLinks: eddDashboardLinks }],
  ]);
  return registry;
}

export function adapterFor(connection: { provider: string }): ProviderAdapter {
  return table().get(connection.provider) ?? importOnly;
}

export function webhookAdapters() {
  return [...table()].flatMap(([provider, { webhook }]) =>
    webhook ? [{ provider, webhook }] : [],
  );
}

export interface ProviderCapabilities {
  new_payments: boolean;
  renewals: boolean;
  price_mapping: "product" | "price" | null;
}

export function capabilitiesOf(connection: { provider: string }): ProviderCapabilities {
  const adapter = adapterFor(connection);
  const kinds = adapter.checkout?.kinds ?? [];
  return {
    new_payments: kinds.includes("new"),
    renewals: kinds.includes("renewal"),
    price_mapping: adapter.priceKey,
  };
}
