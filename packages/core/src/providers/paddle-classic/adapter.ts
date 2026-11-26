import { z } from "zod";
import type { ConnectionRow } from "../../db/schema";
import { insertedNoticeIds, type NoticeInsertRow } from "../../emails/reminders";
import { enqueueEmails } from "../../emails/service";
import { connectionCredentials, paddleClassicReceiptFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import type { ProviderAdapter, ReceiptPayment } from "../adapter";
import { PermanentError } from "../plan-changes";
import { optionalReceiptUrl } from "../receipt-url";
import {
  applyPaddleClassicAlert,
  classicSubscriptionId,
  isUnrelatedPaddleClassicAlert,
  parsePaddleClassicAlert,
  savePaddleClassicOneOffReceipt,
} from "./events";
import { authenticatePaddleClassic } from "./webhook";

const paymentId = z.union([classicSubscriptionId, z.int().positive().transform(String)]);
const paymentList = z.object({
  success: z.literal(true),
  total: z.int().nonnegative().optional(),
  response: z.array(
    z.object({
      id: paymentId,
      subscription_id: paymentId,
      is_paid: z.union([z.boolean(), z.literal(0), z.literal(1)]),
      receipt_url: optionalReceiptUrl,
    }),
  ),
});

export async function classicPaymentReceipt(
  fetcher: typeof fetch,
  connection: { mode: "sandbox" | "live"; externalStoreId: string | null },
  apiKey: string,
  subscription: string,
  payment: string,
) {
  if (!connection.externalStoreId) return null;
  const host = connection.mode === "sandbox" ? "sandbox-vendors.paddle.com" : "vendors.paddle.com";
  const limit = 500;
  const signal = AbortSignal.timeout(8000);
  const body = new URLSearchParams({
    vendor_id: connection.externalStoreId,
    vendor_auth_code: apiKey,
    subscription_id: subscription,
    is_paid: "1",
    limit: String(limit),
  });
  let offset = 0;
  while (true) {
    const response = await fetcher(`https://${host}/api/2.0/subscription/payments`, {
      method: "POST",
      redirect: "manual",
      signal,
      body,
    }).catch(() => null);
    const list = paymentList.safeParse(
      response?.ok ? await response.json().catch(() => null) : null,
    );
    if (!list.success) {
      throw new Refusal("provider_error", "Paddle could not provide a receipt. Try again.", 502);
    }
    const { response: rows, total } = list.data;
    const match = rows.find(
      (row) => row.is_paid && row.subscription_id === subscription && row.id === payment,
    );
    if (match) return match.receipt_url ? { url: match.receipt_url } : null;
    offset += rows.length;
    if (rows.length === 0 || (total === undefined ? rows.length < limit : offset >= total)) {
      return null;
    }
    body.set("offset", String(offset));
  }
}

async function vendorCall(
  ctx: OpContext,
  connection: ConnectionRow,
  path: "subscription/users" | "subscription/users_cancel",
  fields: Record<string, string>,
): Promise<unknown> {
  if (!connection.externalStoreId) return null;
  const { api_key } = await connectionCredentials(ctx, connection);
  const host = connection.mode === "sandbox" ? "sandbox-vendors.paddle.com" : "vendors.paddle.com";
  const response = await ctx
    .fetch(`https://${host}/api/2.0/${path}`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        vendor_id: connection.externalStoreId,
        vendor_auth_code: api_key,
        ...fields,
      }),
    })
    .catch(() => null);
  return response?.ok ? await response.json().catch(() => null) : null;
}

const paddlePage = z
  .url({ protocol: /^https$/, hostname: /^([a-z0-9-]+\.)*paddle\.com$/ })
  .optional()
  .catch(undefined);
const subscriptionUsers = z.object({
  success: z.literal(true),
  response: z.array(
    z.object({
      subscription_id: paymentId,
      state: z.string().optional(),
      update_url: paddlePage,
      cancel_url: paddlePage,
    }),
  ),
});

async function subscriptionUser(
  ctx: OpContext,
  connection: ConnectionRow,
  subscription: string,
  state?: "deleted",
) {
  const users = subscriptionUsers.safeParse(
    await vendorCall(ctx, connection, "subscription/users", {
      subscription_id: subscription,
      ...(state ? { state } : {}),
    }),
  );
  if (!users.success) return undefined;
  return users.data.response.find((row) => row.subscription_id === subscription) ?? null;
}

const noSubscription = () => new Refusal("not_found", "No subscription to manage", 404);

function renewalReceipt(payment: ReceiptPayment) {
  if (payment.kind !== "renewal") return null;
  const subscription = classicSubscriptionId.safeParse(payment.externalSubscriptionId);
  const renewal = classicSubscriptionId.safeParse(payment.externalPaymentId);
  return subscription.success && renewal.success
    ? { subscription: subscription.data, payment: renewal.data }
    : null;
}

export const paddleClassicAdapter: ProviderAdapter = {
  webhook: {
    path: "paddle-classic",
    mediaType: {
      type: "application/x-www-form-urlencoded",
      refusal: "Expected a Paddle Classic form body",
    },
    accept: async ({ raw, secret, connection, d1 }) => {
      const fields = secret === null ? null : await authenticatePaddleClassic(raw, secret);
      if (!fields) {
        return {
          kind: "refuse",
          status: 401,
          code: "invalid_signature",
          message: "The signature does not match",
        };
      }
      const event = parsePaddleClassicAlert(fields);
      if (!event) {
        if (isUnrelatedPaddleClassicAlert(fields)) {
          await savePaddleClassicOneOffReceipt(d1, connection, fields);
          return { kind: "acknowledge" };
        }
        return {
          kind: "refuse",
          status: 400,
          code: "invalid_body",
          message: "Invalid Paddle Classic alert",
        };
      }
      return {
        kind: "record",
        eventId: event.alert_id,
        type: event.alert_name,
        body: JSON.stringify(event),
      };
    },
    apply: async (ctx, connection, body, marks) => {
      const event = parsePaddleClassicAlert(JSON.parse(body ?? "null"));
      if (!event) throw new PermanentError("the stored body is not a Paddle Classic alert");
      const { statements, renewalPersisted, adjustmentAllowed } = await applyPaddleClassicAlert(
        ctx,
        connection,
        event,
      );
      const completed = adjustmentAllowed ?? renewalPersisted;
      const results = await ctx.d1.batch<NoticeInsertRow>([
        ...statements,
        marks.processed(completed),
      ]);
      await enqueueEmails(ctx, insertedNoticeIds(results));
      if (completed && !results.at(-1)?.meta.changes && (await marks.status()) !== "processed") {
        if (adjustmentAllowed) {
          throw new PermanentError("Paddle Classic adjustment needs historical reconciliation");
        }
        throw new Error("Paddle Classic renewal is waiting for its payment to be recorded");
      }
    },
  },
  cancelAtPeriodEnd: {
    statuses: ["active", "past_due", "paused"],
    run: async (ctx, connection, externalSubscriptionId) => {
      const cancel = await vendorCall(ctx, connection, "subscription/users_cancel", {
        subscription_id: externalSubscriptionId,
      });
      if (z.object({ success: z.literal(true) }).safeParse(cancel).success) return;
      const listed = await subscriptionUser(ctx, connection, externalSubscriptionId, "deleted");
      if (listed?.state === "deleted") return;
      throw new Error("Paddle Classic did not cancel the subscription");
    },
  },
  manage: {
    pages: (sub, connection) =>
      connection.state === "closed"
        ? []
        : sub.status === "past_due"
          ? ["update_payment"]
          : sub.status === "active" || sub.status === "paused"
            ? ["update_payment", "cancel"]
            : [],
    link: async (ctx, connection, { sub, page }) => {
      if (!classicSubscriptionId.safeParse(sub.externalSubscriptionId).success) {
        throw noSubscription();
      }
      const user = await subscriptionUser(ctx, connection, sub.externalSubscriptionId);
      if (user === null) throw noSubscription();
      const url =
        page === "cancel" ? user?.cancel_url : page === "update_payment" ? user?.update_url : null;
      if (!url) {
        throw new Refusal("provider_error", "Paddle could not open the page. Try again.", 502);
      }
      return url;
    },
  },
  receipt: {
    available: (payment) => renewalReceipt(payment) !== null,
    fetch: async (ctx, connection, payment) => {
      const unavailable = () =>
        new Refusal("not_found", "No receipt is available for this payment", 404);
      const ids = renewalReceipt(payment);
      if (ids === null) throw unavailable();
      const link = await paddleClassicReceiptFor(ctx, connection, ids.subscription, ids.payment);
      if (link === null) throw unavailable();
      return link;
    },
  },
  priceKey: null,
  subscriptionRules: { cancelHoldMs: 0, pastDueEndsAtClose: false },
};
