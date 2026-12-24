import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { afterOrder } from "../../billing/follow-up";
import { enqueueRefundCancellations, type QueuedEventRow } from "../../billing/refund-cancellation";
import { type connections, customerAccounts } from "../../db/schema";
import { insertedNoticeIds, type NoticeInsertRow } from "../../emails/reminders";
import { enqueueEmails } from "../../emails/service";
import { graceSnapshotColumns } from "../../licenses/subscription-grace";
import { log } from "../../log";
import { polarFor } from "../../ops/connections";
import { Refusal } from "../../ops/registry";
import type { CheckoutRequest, DashboardLink, ProviderAdapter } from "../adapter";
import { PermanentError } from "../plan-changes";
import { receiptUrl } from "../receipt-url";
import type { Polar } from "./client";
import {
  applyPolarEvent,
  checkoutOffersMetadataKey,
  type PolarSubscription,
  parsePolarWebhook,
  polarSubscription,
  subscriptionRecords,
} from "./events";
import { verifyStandardWebhook } from "./webhook";

async function createPolarCheckout(polar: Polar, input: CheckoutRequest) {
  const body = {
    products: input.offers.map((offer) => offer.productId),
    prices: Object.fromEntries(
      input.offers.map((offer) => [
        offer.productId,
        [
          {
            amount_type: "fixed",
            price_amount: offer.amount,
            price_currency: offer.currency.toLowerCase(),
          },
        ],
      ]),
    ),
    metadata: {
      ...input.metadata,
      ownkey_checkout_id: input.ownkeyCheckoutId,
      ...(input.snapshot ? { [checkoutOffersMetadataKey]: 1 } : {}),
    },
    allow_discount_codes: input.kind === "new",
    ...(input.kind === "new" && input.discountId ? { discount_id: input.discountId } : {}),
    allow_trial: false,
    ...(input.customer
      ? {
          customer_email: input.customer.email,
          external_customer_id: input.customer.id,
          ...(input.customer.name ? { customer_name: input.customer.name } : {}),
        }
      : {}),
    ...(input.successUrl ? { success_url: input.successUrl } : {}),
    ...(input.returnUrl ? { return_url: input.returnUrl } : {}),
  };
  const out = await polar.request<{ id: string; url: string; expires_at: string }>(
    "POST",
    "/v1/checkouts/",
    body,
  );
  return { id: out.id, url: out.url, expiresAt: out.expires_at };
}

// Polar keeps an ad-hoc checkout price on the subscription it creates and charges it again at
// every renewal (proved in the sandbox, stage m4 log), so every checkout carries its amount as
// an ad-hoc price and never depends on the product's catalog price, which the seller can change.
function ensurePrice(
  amount: number,
  currency: string,
  connection: Pick<typeof connections.$inferSelect, "id" | "taxBehavior">,
): { amount: number; currency: string } {
  if (connection.taxBehavior === "inclusive") {
    log("warn", "Polar may deduct tax from the checkout price if inclusive tax applies", {
      connectionId: connection.id,
    });
  }
  return { amount, currency };
}

async function patchSubscription(
  polar: Polar,
  id: string,
  body: Record<string, unknown>,
): Promise<PolarSubscription> {
  const out = await polar.request<unknown>(
    "PATCH",
    `/v1/subscriptions/${encodeURIComponent(id)}`,
    body,
  );
  return polarSubscription.parse(out);
}

function setNextCharge(polar: Polar, id: string, at: string) {
  return patchSubscription(polar, id, { current_billing_period_end: at });
}

function cancelAtPeriodEnd(polar: Polar, id: string) {
  return patchSubscription(polar, id, { cancel_at_period_end: true });
}

async function customerPortalUrl(
  polar: Polar,
  polarCustomerId: string,
  returnUrl: string | null,
): Promise<string> {
  const out = await polar.request<{ customer_portal_url: string }>(
    "POST",
    "/v1/customer-sessions/",
    {
      customer_id: polarCustomerId,
      ...(returnUrl ? { return_url: returnUrl } : {}),
    },
  );
  return out.customer_portal_url;
}

const receiptLink = z.object({ url: receiptUrl });

async function readReceiptLink(response: Response) {
  if (response.ok) {
    const link = receiptLink.safeParse(await response.json().catch(() => null));
    if (link.success) return link.data;
  }
  throw new Refusal("provider_error", "Polar could not provide a receipt. Try again.", 502);
}

async function orderReceipt(polar: Polar, orderId: string) {
  const order = `/v1/orders/${encodeURIComponent(orderId)}`;
  const signal = AbortSignal.timeout(8000);
  const receipt = await polar.requestResponse("GET", `${order}/receipt`, undefined, signal);
  if (receipt.status === 202) return null;
  if (receipt.status !== 404) return readReceiptLink(receipt);

  // Orders without an allocated receipt number can still have a Polar invoice.
  await receipt.body?.cancel();
  const invoice = await polar.requestResponse("GET", `${order}/invoice`, undefined, signal);
  if (invoice.status !== 404) return readReceiptLink(invoice);
  await invoice.body?.cancel();
  const generation = await polar.requestResponse("POST", `${order}/invoice`, undefined, signal);
  if (generation.ok) return null;
  if ([404, 409, 422].includes(generation.status)) {
    throw new Refusal("not_found", "No receipt is available for this payment", 404);
  }
  throw new Refusal("provider_error", "Polar could not provide a receipt. Try again.", 502);
}

const noSubscription = () => new Refusal("not_found", "No subscription to manage", 404);

function dashboardLink(section: string): DashboardLink {
  return ({ mode, storeSlug }, id) =>
    storeSlug === null
      ? null
      : `https://${mode === "sandbox" ? "sandbox.polar.sh" : "polar.sh"}/dashboard/${encodeURIComponent(storeSlug)}/${section}/${encodeURIComponent(id)}`;
}

export const polarAdapter: ProviderAdapter = {
  webhook: {
    path: "polar",
    accept: async ({ raw, header, secret, now }) => {
      const headers = {
        id: header("webhook-id") ?? "",
        timestamp: header("webhook-timestamp") ?? "",
        signature: header("webhook-signature") ?? "",
      };
      if (secret === null || !(await verifyStandardWebhook(secret, headers, raw, now))) {
        return {
          kind: "refuse",
          status: 401,
          code: "invalid_signature",
          message: "The signature does not match",
        };
      }
      const event = parsePolarWebhook(raw);
      if (event === null) {
        return {
          kind: "refuse",
          status: 400,
          code: "invalid_body",
          message: "Not a Polar webhook body",
        };
      }
      if (event.type === "chargeback.created") return { kind: "acknowledge" };
      return { kind: "record", eventId: headers.id, type: event.type, body: raw };
    },
    apply: async (ctx, connection, body, marks) => {
      const event = parsePolarWebhook(body ?? "");
      if (event === null) throw new PermanentError("the stored body is not a Polar webhook");
      const applied = await applyPolarEvent(ctx, connection, event);
      if (!applied.followUp) {
        const completed = applied.failure
          ? marks.failed(applied.failure)
          : marks.processed(applied.processedWhen);
        const results = await ctx.d1.batch<NoticeInsertRow & QueuedEventRow>([
          ...applied.statements,
          completed,
        ]);
        await enqueueRefundCancellations(ctx, results);
        await enqueueEmails(ctx, insertedNoticeIds(results));
        if (
          applied.processedWhen &&
          !results.at(-1)?.meta.changes &&
          (await marks.status()) !== "processed"
        ) {
          throw new Error(`Polar ${event.type} match changed before applying`);
        }
        return;
      }
      if (applied.statements.length > 0) {
        await enqueueRefundCancellations(
          ctx,
          await ctx.d1.batch<QueuedEventRow>(applied.statements),
        );
      }
      await afterOrder(ctx, connection, applied.followUp);
      await marks.processed().run();
    },
  },
  checkout: {
    kinds: ["new", "renewal"],
    price: ensurePrice,
    create: async (ctx, connection, request) =>
      createPolarCheckout(await polarFor(ctx, connection), request),
    canReplace: async (ctx, connection, id) => {
      const { status } = await (await polarFor(ctx, connection)).request<{ status: string }>(
        "GET",
        `/v1/checkouts/${encodeURIComponent(id)}`,
      );
      return status === "expired" || status === "failed";
    },
  },
  cancelAtPeriodEnd: async (ctx, connection, externalSubscriptionId) => {
    await cancelAtPeriodEnd(await polarFor(ctx, connection), externalSubscriptionId);
  },
  cancelAfterRefund: async (ctx, connection, target) => {
    if (!("subscriptionId" in target)) throw new PermanentError("missing Polar subscription ID");
    const polar = await polarFor(ctx, connection);
    const path = `/v1/subscriptions/${encodeURIComponent(target.subscriptionId)}`;
    const response = await polar.requestResponse(
      "DELETE",
      path,
      undefined,
      AbortSignal.timeout(8000),
    );
    await response.body?.cancel();
    if (response.ok) return;
    if ([403, 409, 422].includes(response.status)) {
      const current = await polar.requestResponse(
        "GET",
        path,
        undefined,
        AbortSignal.timeout(5000),
      );
      if (current.ok) {
        const state = (await current.json()) as { id: string; status: string };
        if (state.id === target.subscriptionId && state.status === "canceled") {
          return;
        }
      } else {
        await current.body?.cancel();
      }
    }
    throw new Refusal("provider_error", `Polar answered ${response.status} for a revoke`, 502);
  },
  moveNextCharge: async (ctx, connection, { externalSubscriptionId, at, licenseId }) => {
    const moved = await setNextCharge(await polarFor(ctx, connection), externalSubscriptionId, at);
    await ctx.d1.batch(
      subscriptionRecords(
        {
          d1: ctx.d1,
          sellerId: connection.sellerId,
          connectionId: connection.id,
          now: ctx.now().toISOString(),
          graceColumns: await graceSnapshotColumns(ctx.d1),
        },
        moved,
        sql`(SELECT id FROM licenses WHERE id = ${licenseId})`,
      ),
    );
  },
  manage: {
    pages: (sub) => (sub.status === "ended" ? [] : ["portal"]),
    link: async (ctx, connection, { sub, customerId, returnUrl }) => {
      const [account] = await ctx.db
        .select({ external: customerAccounts.externalCustomerId })
        .from(customerAccounts)
        .where(
          and(
            eq(customerAccounts.connectionId, sub.connectionId),
            eq(customerAccounts.customerId, customerId),
          ),
        )
        .limit(1);
      if (!account) throw noSubscription();
      return customerPortalUrl(
        await polarFor(ctx, connection),
        account.external,
        await returnUrl(),
      );
    },
  },
  receipt: {
    available: () => true,
    fetch: async (ctx, connection, payment) => {
      const link = await orderReceipt(await polarFor(ctx, connection), payment.externalPaymentId);
      if (link === null) {
        throw new Refusal(
          "receipt_pending",
          "The receipt is being prepared. Try again in a minute.",
          409,
        );
      }
      return link;
    },
  },
  dashboardLinks: {
    needsStoreSlug: true,
    order: dashboardLink("sales"),
    subscription: dashboardLink("sales/subscriptions"),
    customer: dashboardLink("customers"),
  },
  priceKey: "product",
  subscriptionRules: { cancelHoldMs: 0, pastDueEndsAtClose: false },
};
