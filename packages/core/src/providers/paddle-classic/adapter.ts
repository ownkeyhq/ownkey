import { z } from "zod";
import { insertedNoticeIds, type NoticeInsertRow } from "../../emails/reminders";
import { enqueueEmails } from "../../emails/service";
import { paddleClassicReceiptFor } from "../../ops/connections";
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
