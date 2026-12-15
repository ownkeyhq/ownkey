import { sql } from "drizzle-orm";
import { enqueueRefundCancellations, type QueuedEventRow } from "../../billing/refund-cancellation";
import { insertedNoticeIds, type NoticeInsertRow } from "../../emails/reminders";
import { enqueueEmails } from "../../emails/service";
import { statement } from "../../licenses/ledger";
import { lemonSqueezyFor } from "../../ops/connections";
import { Refusal } from "../../ops/registry";
import type { ProviderAdapter } from "../adapter";
import { PermanentError } from "../plan-changes";
import { applyWebhook, eventIdOf, parseWebhook, verifySignature } from "./events";
import { receiptPage } from "./receipt";
import { applyStripeMigration } from "./stripe-migration";
import { stripeCutover } from "./successor";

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
      if (event.meta.event_name === "subscription_migrated") {
        return applyStripeMigration(ctx, connection, event, marks);
      }
      const statements = await applyWebhook(
        ctx,
        connection,
        () => lemonSqueezyFor(ctx, connection),
        event,
      );
      const results = await ctx.d1.batch<NoticeInsertRow & QueuedEventRow>([
        ...statements,
        marks.processed(),
      ]);
      await enqueueRefundCancellations(ctx, results);
      await enqueueEmails(ctx, insertedNoticeIds(results));
    },
  },
  cancelAtPeriodEnd: async (ctx, connection, externalSubscriptionId) => {
    await (await lemonSqueezyFor(ctx, connection)).cancelSubscription(externalSubscriptionId);
  },
  cancelAfterRefund: async (ctx, connection, target) => {
    const predecessor =
      "subscriptionId" in target
        ? { subscription: sql`${target.subscriptionId}` }
        : { order: sql`${target.orderId}` };
    if (
      await statement(
        ctx.d1,
        sql`SELECT 1 WHERE ${stripeCutover(connection, predecessor)} IS NOT NULL`,
      ).first()
    )
      return;
    const client = await lemonSqueezyFor(ctx, connection);
    if ("subscriptionId" in target) {
      await client.cancelSubscription(target.subscriptionId, true);
      return;
    }
    const query = new URLSearchParams({
      "filter[order_id]": target.orderId,
      "filter[store_id]": connection.externalStoreId ?? "",
    });
    const subscriptions = await client.all<{ order_id: number; store_id: number; status: string }>(
      `/v1/subscriptions?${query}`,
    );
    if (subscriptions.length === 0) {
      const known = await ctx.db.all<{ external_subscription_id: string }>(sql`
        SELECT external_subscription_id FROM subscriptions
        WHERE connection_id = ${connection.id} AND external_order_id = ${target.orderId}
      `);
      for (const { external_subscription_id } of known) {
        await client.cancelSubscription(external_subscription_id, true);
      }
      if (known.length === 0) {
        const [recurring] = await ctx.db.all(sql`
          SELECT 1 FROM payments p JOIN licenses l ON l.id = p.license_id
          JOIN plans pl ON pl.id = l.plan_id
          WHERE p.connection_id = ${connection.id} AND p.external_payment_id = ${target.orderId}
            AND pl.interval IS NOT NULL
        `);
        if (recurring) {
          throw new Refusal(
            "provider_error",
            "Lemon Squeezy has not listed the order's subscription yet",
            502,
          );
        }
      }
      return;
    }
    for (const { id, attributes } of subscriptions) {
      if (
        String(attributes.order_id) !== target.orderId ||
        String(attributes.store_id) !== connection.externalStoreId
      ) {
        throw new Refusal(
          "provider_error",
          "Lemon Squeezy returned an unrelated subscription",
          502,
        );
      }
      if (!["cancelled", "expired"].includes(attributes.status)) {
        await client.cancelSubscription(id, true);
      }
    }
  },
  receiptArchive: async (ctx, connection, externalPaymentId) =>
    receiptPage(await lemonSqueezyFor(ctx, connection), connection, externalPaymentId),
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
