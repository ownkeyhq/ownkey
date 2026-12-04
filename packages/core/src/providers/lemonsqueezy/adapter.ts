import { insertedNoticeIds, type NoticeInsertRow } from "../../emails/reminders";
import { enqueueEmails } from "../../emails/service";
import { lemonSqueezyFor } from "../../ops/connections";
import { Refusal } from "../../ops/registry";
import type { ProviderAdapter } from "../adapter";
import { PermanentError } from "../plan-changes";
import { applyWebhook, eventIdOf, parseWebhook, verifySignature } from "./events";
import { receiptPdf } from "./receipt";

const accountLinks = new Set([
  "update_payment_method",
  "customer_portal",
  "update_customer_portal",
  "customer_portal_update_subscription",
]);

export const lemonSqueezyAdapter: ProviderAdapter = {
  webhook: {
    path: "lemonsqueezy",
    accept: async ({ raw, header, secret }) => {
      if (secret === null || !(await verifySignature(secret, raw, header("x-signature") ?? ""))) {
        return {
          kind: "refuse",
          status: 401,
          code: "invalid_signature",
          message: "The signature does not match",
        };
      }
      const event = parseWebhook(raw);
      if (event === null) {
        return {
          kind: "refuse",
          status: 400,
          code: "invalid_body",
          message: "Not a Lemon Squeezy webhook body",
        };
      }
      const body = JSON.stringify(event, (key, value) =>
        accountLinks.has(key) ? undefined : value,
      );
      return { kind: "record", eventId: await eventIdOf(raw), type: event.meta.event_name, body };
    },
    apply: async (ctx, connection, body, marks) => {
      const event = parseWebhook(body ?? "");
      if (event === null) {
        throw new PermanentError("the stored body is not a Lemon Squeezy webhook");
      }
      const statements = await applyWebhook(
        ctx,
        connection,
        () => lemonSqueezyFor(ctx, connection),
        event,
      );
      const results = await ctx.d1.batch<NoticeInsertRow>([...statements, marks.processed()]);
      await enqueueEmails(ctx, insertedNoticeIds(results));
    },
  },
  cancelAtPeriodEnd: async (ctx, connection, externalSubscriptionId) => {
    await (await lemonSqueezyFor(ctx, connection)).cancelSubscription(externalSubscriptionId);
  },
  receiptArchive: async (ctx, connection, externalPaymentId) =>
    receiptPdf(ctx.fetch, await lemonSqueezyFor(ctx, connection), connection, externalPaymentId),
  manage: {
    pages: (sub, connection) =>
      connection.state === "closed" || sub.status === "ended" ? [] : ["portal"],
    link: async (ctx, connection, { sub }) => {
      if (connection.state === "closed") {
        throw new Refusal("not_found", "No subscription to manage", 404);
      }
      const client = await lemonSqueezyFor(ctx, connection);
      const kind = sub.status === "past_due" ? "update_payment_method" : "customer_portal";
      return client.subscriptionUrl(sub.externalSubscriptionId, kind);
    },
  },
  priceKey: "price",
  subscriptionRules: { cancelHoldMs: 86_400_000, pastDueEndsAtClose: true },
};
