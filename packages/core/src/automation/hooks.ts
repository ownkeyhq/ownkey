import { and, eq, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { seal } from "../crypto/secretbox";
import { hasTable } from "../db/migrated";
import { webhookEndpoints } from "../db/schema";
import { sha256Hex } from "../encoding";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { defineOp, Refusal } from "../ops/registry";
import { id, isoTime, nowIso, timestamps } from "../ops/shared";
import { observeGrace } from "./deadlines";
import {
  currentTerm,
  deliveryTables,
  eligibleDelivery,
  liveDelivery,
  liveKey,
  queueAutomation,
  targetContext,
  termLicense,
  zapierTarget,
} from "./delivery";
import { productFields } from "./records";

const changes = z.enum([
  "license.created",
  "license.renewed",
  "license.suspended",
  "license.reinstated",
]);
const deadlines = z.enum(["license.expiring", "license.expired"]);
const activations = z.enum([
  "site.activated",
  "site.deactivated",
  "machine.activated",
  "machine.deactivated",
]);
const releases = z.enum(["release.created", "release.published"]);
const eventName = z.enum([
  ...changes.options,
  ...deadlines.options,
  ...activations.options,
  ...releases.options,
  "customer.created",
  "payment.received",
  "payment.refunded",
]);
const filters = z.object({
  event: eventName,
  brand_id: id("brand").optional(),
  product_id: id("product").optional(),
});
/** Active Zaps of one seller. Each one gets a copy of every matching event. */
const maxHooks = 200;
const hookId = z.string().regex(/^whe_[a-z0-9]{1,40}$/);
const deliveryId = z.string().regex(/^whd_[a-z0-9]{1,40}$/);
const common = {
  id: z.string(),
  occurred_at: isoTime,
  origin: z.string(),
  brand_id: z.string().nullable(),
  product_id: z.string().nullable(),
};
const product = { ...common, ...productFields };
const license = {
  ...product,
  customer_id: z.string(),
  license_id: z.string(),
  plan_id: z.string(),
  paid_until: isoTime.nullable(),
};
const payment = {
  ...common,
  product_name: z.string().nullable(),
  payment_id: z.string(),
  customer_id: z.string().nullable(),
  license_id: z.string().nullable(),
  payment_kind: z.string(),
  currency: z.string(),
  amount: z.int().describe("Minor currency units"),
};
// Explicit fields per trigger: even an expanded internal snapshot cannot add fields to a Zap.
const record = z.discriminatedUnion("event", [
  z.object({ ...license, event: changes }),
  z.object({ ...license, event: deadlines, paid_until: isoTime, access_until: isoTime }),
  z.object({ ...common, event: z.literal("customer.created"), customer_id: z.string() }),
  z.object({
    ...product,
    event: activations,
    license_id: z.string(),
    activation_id: z.string(),
    kind: z.string(),
  }),
  z.object({
    ...product,
    event: releases,
    release_id: z.string(),
    version: z.string(),
    channel: z.string(),
  }),
  z.object({ ...payment, event: z.literal("payment.received") }),
  z.object({
    ...payment,
    event: z.literal("payment.refunded"),
    refund_id: z.string(),
    refund_kind: z.string(),
  }),
]);
const items = z.object({ items: z.array(record) });

async function requireHooks(ctx: OpContext) {
  if (!(await hasTable(ctx.d1, "automation_events"))) {
    throw new Refusal("unavailable", "Automation is not available yet.", 503);
  }
}

async function checkFilters(ctx: OpContext, { brand_id, product_id }: z.output<typeof filters>) {
  if (!brand_id && !product_id) return;
  const match = await statement(
    ctx.d1,
    sql`
    SELECT 1 FROM brands b WHERE b.seller_id = ${ctx.auth.sellerId}
      ${brand_id ? sql`AND b.id = ${brand_id}` : sql``}
      ${
        product_id
          ? sql`AND EXISTS (SELECT 1 FROM products p WHERE p.id = ${product_id}
        AND p.brand_id = b.id AND p.seller_id = b.seller_id)`
          : sql``
      }
  `,
  ).first();
  if (!match) throw new Refusal("invalid_catalog", "Select a matching brand and product.", 400);
}

async function records(ctx: OpContext, query: SQL) {
  const { results } = await statement(
    ctx.d1,
    sql`
    SELECT e.id, e.event, e.created_at AS occurred_at, e.brand_id, e.product_id, e.payload ${query}
  `,
  ).all<{
    id: string;
    event: string;
    occurred_at: string;
    brand_id: string | null;
    product_id: string | null;
    payload: string;
  }>();
  return {
    items: results.map(({ payload, ...event }) =>
      record.parse({ ...JSON.parse(payload), ...event }),
    ),
  };
}

export const automationHooks = [
  defineOp({
    name: "automation.subscribe",
    summary: "Subscribe one Zap to new events for this connection and optional catalog filters.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/hooks/subscribe" },
    input: filters.extend({
      target_url: z.string().max(2048).regex(zapierTarget, "Expected a Zapier HTTPS callback."),
    }),
    output: z.object({ id: hookId }),
    handler: async (ctx, input) => {
      await requireHooks(ctx);
      await checkFilters(ctx, input);
      const { sellerId, apiKeyId } = ctx.auth;
      const endpointId = newId("whe");
      const [url, hash] = await Promise.all([
        seal(
          ctx.secrets.credentialsKey,
          input.target_url,
          targetContext(sellerId, apiKeyId, endpointId),
        ),
        sha256Hex(input.target_url),
      ]);
      // A retried subscribe keeps the existing endpoint and ciphertext. A concurrent revoke
      // cannot leave an active hook or store a new callback after the cleanup trigger ran.
      const subscribe = statement(
        ctx.d1,
        sql`
        INSERT INTO webhook_endpoints (id, seller_id, api_key_id, url, secret, events, brand_id, product_id)
        SELECT ${endpointId}, k.seller_id, k.id, ${url}, ${hash}, json_array(${input.event}),
          ${input.brand_id ?? null}, ${input.product_id ?? null}
        FROM api_keys k WHERE k.id = ${apiKeyId} AND k.seller_id = ${sellerId} AND ${liveKey(ctx)}
          AND ((SELECT count(*) FROM webhook_endpoints
              WHERE seller_id = ${sellerId} AND disabled_at IS NULL) < ${maxHooks}
            OR EXISTS (SELECT 1 FROM webhook_endpoints
              WHERE api_key_id = ${apiKeyId} AND secret = ${hash} AND disabled_at IS NULL))
        ON CONFLICT (api_key_id, secret) WHERE disabled_at IS NULL DO UPDATE SET id = webhook_endpoints.id
          WHERE seller_id = excluded.seller_id AND events = excluded.events
            AND brand_id IS excluded.brand_id AND product_id IS excluded.product_id
        RETURNING id
      `,
      );
      const [result] = await ctx.d1.batch<{ id: string }>([
        subscribe,
        ...(input.event === "license.expired" ? [observeGrace(ctx, nowIso(ctx), endpointId)] : []),
      ]);
      const row = result?.results[0];
      if (!row) {
        const active = await ctx.db.$count(
          webhookEndpoints,
          and(eq(webhookEndpoints.sellerId, sellerId), isNull(webhookEndpoints.disabledAt)),
        );
        throw new Refusal(
          "conflict",
          active < maxHooks
            ? "Check the connection and reconnect this Zap."
            : `Ownkey sends events to at most ${maxHooks} active Zaps. Turn one off and try again.`,
          409,
        );
      }
      return row;
    },
  }),
  defineOp({
    name: "automation.unsubscribe",
    summary: "Stop one Zap and erase its callback address.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/hooks/unsubscribe" },
    input: z.object({ id: hookId }),
    output: z.object({}),
    handler: async (ctx, { id }) => {
      await requireHooks(ctx);
      const now = nowIso(ctx);
      const row = await statement(
        ctx.d1,
        sql`
        UPDATE webhook_endpoints SET disabled_at = coalesce(disabled_at, ${now}),
          updated_at = coalesce(disabled_at, ${now}), url = '', secret = ''
        WHERE id = ${id} AND seller_id = ${ctx.auth.sellerId} AND api_key_id = ${ctx.auth.apiKeyId}
        RETURNING id
      `,
      ).first();
      if (!row) throw new Refusal("not_found", "No subscription on this connection.", 404);
      return {};
    },
  }),
  defineOp({
    name: "automation.recent",
    summary: "Preview the latest matching events, newest first, without creating deliveries.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/hooks/recent" },
    input: filters,
    output: items,
    handler: async (ctx, input) => {
      await requireHooks(ctx);
      await checkFilters(ctx, input);
      return records(
        ctx,
        sql`FROM automation_events e
        JOIN api_keys k ON k.seller_id = e.seller_id AND k.id = ${ctx.auth.apiKeyId}
        ${termLicense}
        WHERE e.seller_id = ${ctx.auth.sellerId} AND e.event = ${input.event} AND ${liveKey(ctx)}
          ${input.brand_id ? sql`AND e.brand_id = ${input.brand_id}` : sql``}
          ${input.product_id ? sql`AND e.product_id = ${input.product_id}` : sql``}
          AND ${currentTerm(nowIso(ctx))}
        ORDER BY e.created_at DESC, e.id DESC LIMIT 10`,
      );
    },
  }),
  defineOp({
    name: "automation.resolve",
    summary:
      "Resolve a notification to its event only for the receiving Zap and active credential.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/hooks/resolve" },
    input: z.object({ id: hookId, delivery_id: deliveryId }),
    output: items,
    handler: async (ctx, { id, delivery_id }) => {
      await requireHooks(ctx);
      return records(
        ctx,
        sql`${deliveryTables}
        WHERE d.id = ${delivery_id} AND d.seller_id = ${ctx.auth.sellerId}
          AND h.id = ${id} AND k.id = ${ctx.auth.apiKeyId}
          AND d.status IN ('sending', 'delivered') AND d.attempts > 0 AND ${liveDelivery(ctx)}`,
      );
    },
  }),
];

const historyItem = z.object({
  id: z.string(),
  event: z.string(),
  event_id: z.string(),
  api_key_id: z.string(),
  status: z.enum(["pending", "delivered", "failed", "canceled"]),
  attempts: z.int(),
  ...timestamps,
  next_attempt_at: z.string().nullable(),
  can_retry: z.boolean(),
});
const pageSize = 25;

export const dashboardAutomationOps = [
  defineOp({
    name: "automation.history",
    summary: "List Zapier deliveries and retries without exposing callbacks or event data.",
    scope: "admin",
    mcp: false,
    http: { method: "POST", path: "/app/automation/history" },
    input: z.object({ cursor: deliveryId.optional() }),
    output: z.object({ items: z.array(historyItem), next: z.string().nullable() }),
    handler: async (ctx, { cursor }) => {
      await requireHooks(ctx);
      const { sellerId } = ctx.auth;
      const before = cursor
        ? sql`AND (d.created_at, d.id) < (SELECT c.created_at, c.id
        FROM webhook_deliveries c WHERE c.id = ${cursor} AND c.seller_id = ${sellerId})`
        : sql``;
      const { results } = await statement(
        ctx.d1,
        sql`
        SELECT d.id, d.event, d.event_id, h.api_key_id, d.attempts, d.created_at, d.updated_at,
          CASE WHEN d.status IN ('queued', 'sending', 'pending') THEN
            CASE WHEN h.disabled_at IS NULL AND k.revoked_at IS NULL THEN 'pending' ELSE 'canceled' END
            ELSE d.status END AS status,
          CASE WHEN d.status = 'pending' AND h.disabled_at IS NULL AND k.revoked_at IS NULL
            THEN d.next_attempt_at END AS next_attempt_at,
          CASE WHEN d.status = 'failed' AND ${liveDelivery(ctx)} THEN 1 ELSE 0 END AS can_retry
        ${deliveryTables} WHERE d.seller_id = ${sellerId} ${before}
        ORDER BY d.created_at DESC, d.id DESC LIMIT ${pageSize + 1}
      `,
      ).all<Omit<z.input<typeof historyItem>, "can_retry"> & { can_retry: number }>();
      const items = results
        .slice(0, pageSize)
        .map((row) => ({ ...row, can_retry: Boolean(row.can_retry) }));
      return { items, next: results.length > pageSize ? (items.at(-1)?.id ?? null) : null };
    },
  }),
  defineOp({
    name: "automation.retry",
    summary: "Queue a failed Zapier delivery again with the same event and delivery IDs.",
    scope: "admin",
    mcp: false,
    http: { method: "POST", path: "/app/automation/retry" },
    input: z.object({ delivery_id: deliveryId }),
    output: z.object({ id: z.string() }),
    handler: async (ctx, { delivery_id }) => {
      await requireHooks(ctx);
      const { sellerId } = ctx.auth;
      const row = await statement(
        ctx.d1,
        sql`${eligibleDelivery(ctx, delivery_id)}
        UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = NULL, updated_at = ${nowIso(ctx)}
        WHERE status = 'failed' AND seller_id = ${sellerId} AND id IN eligible
        RETURNING id
      `,
      ).first<{ id: string }>();
      if (!row) throw new Refusal("conflict", "This delivery cannot be retried.", 409);
      await queueAutomation(ctx, sellerId);
      return row;
    },
  }),
];
