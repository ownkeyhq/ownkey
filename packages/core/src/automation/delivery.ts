import { sql } from "drizzle-orm";
import { open } from "../crypto/secretbox";
import { hasTable } from "../db/migrated";
import { accessStateAt, accessUntilAt } from "../licenses/access";
import { statement } from "../licenses/ledger";
import { log } from "../log";
import type { OpContext } from "../ops/context";

export const zapierTarget = /^https:\/\/hooks\.zapier\.com(?:\/[\w-]+){2,}\/?$/;

export function targetContext(sellerId: string, apiKeyId: string, endpointId: string) {
  return `${sellerId}:${apiKeyId}:${endpointId}:zapier`;
}

export function liveKey(ctx: OpContext) {
  return sql`k.revoked_at IS NULL AND k.scope IN ('automation_read', 'automation_write')
    AND k.prefix GLOB ${`ok_${ctx.keyMode}_*`}`;
}

export const termLicense = sql`LEFT JOIN licenses ON e.event IN ('license.expiring', 'license.expired')
  AND licenses.seller_id = e.seller_id AND licenses.id = json_extract(e.payload, '$.license_id')`;

export const deliveryTables = sql`FROM webhook_deliveries d
  JOIN webhook_endpoints h ON h.id = d.endpoint_id AND h.seller_id = d.seller_id
  JOIN api_keys k ON k.id = h.api_key_id AND k.seller_id = d.seller_id
  JOIN automation_events e ON e.id = d.event_id AND e.seller_id = d.seller_id
  ${termLicense}`;

// Check the original paid term AND the effective deadline. A grace change need not touch the license.
export function currentTerm(now: string) {
  return sql`(e.event NOT IN ('license.expiring', 'license.expired') OR (
      licenses.paid_until = json_extract(e.payload, '$.paid_until')
      AND ${accessUntilAt(now)} = json_extract(e.payload, '$.access_until')
      AND ${accessStateAt(now)} = CASE e.event WHEN 'license.expiring' THEN 'valid' ELSE 'expired' END
  ))`;
}

export function liveDelivery(ctx: OpContext) {
  return sql`${liveKey(ctx)} AND h.disabled_at IS NULL AND h.url <> ''
    AND d.event = e.event AND json_extract(h.events, '$[0]') = e.event
    AND (h.brand_id IS NULL OR h.brand_id = e.brand_id)
    AND (h.product_id IS NULL OR h.product_id = e.product_id)
    AND ${currentTerm(ctx.now().toISOString())}`;
}

// Keep the grace calculation out of the UPDATE's expression tree (D1 limits its depth to 100).
export function eligibleDelivery(ctx: OpContext, deliveryId: string) {
  return sql`WITH eligible AS MATERIALIZED (SELECT d.id ${deliveryTables}
    WHERE d.id = ${deliveryId} AND ${liveDelivery(ctx)})`;
}

const minute = 60_000;
const retryMinutes = [1, 5, 30, 120, 360, 720];
const maxAttempts = retryMinutes.length + 1;
const leaseMs = 10 * minute;

// Claim a bounded batch in D1 before touching the Queue. Expired leases cover both a lost
// message and a consumer that died mid-request. Neither case needs the original producer.
export async function queueAutomation(ctx: OpContext, sellerId: string | null): Promise<void> {
  const queue = ctx.events;
  if (!queue || !(await hasTable(ctx.d1, "automation_events"))) return;
  const now = ctx.now();
  const at = now.toISOString();
  const lease = new Date(now.getTime() + leaseMs).toISOString();
  const exhausted = sql`status = 'sending' AND attempts >= ${maxAttempts}`;
  // A run for everyone takes the oldest delivery of each seller first.
  const turn =
    sellerId === null
      ? sql`row_number() OVER (PARTITION BY seller_id ORDER BY created_at, id), `
      : sql``;
  const { results } = await statement(
    ctx.d1,
    sql`
    UPDATE webhook_deliveries SET updated_at = ${at},
      status = CASE WHEN ${exhausted} THEN 'failed' ELSE 'queued' END,
      next_attempt_at = CASE WHEN ${exhausted} THEN NULL ELSE ${lease} END
    WHERE id IN (
      SELECT id FROM webhook_deliveries WHERE event_id IS NOT NULL
        AND status IN ('pending', 'queued', 'sending')
        AND (next_attempt_at IS NULL OR next_attempt_at <= ${at})
        ${sellerId === null ? sql`` : sql`AND seller_id = ${sellerId}`}
      ORDER BY ${turn}created_at, id LIMIT 40
    ) RETURNING id, status
  `,
  ).all<{ id: string; status: string }>();
  const failed: string[] = [];
  await Promise.all(
    results.map(async ({ id, status }) => {
      if (status !== "queued") return;
      try {
        await queue.send({ eventId: id });
      } catch {
        failed.push(id);
      }
    }),
  );
  if (failed.length) {
    log("warn", "Automation notifications could not be queued", { count: failed.length });
    await statement(
      ctx.d1,
      sql`
      UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = NULL
      WHERE status = 'queued' AND next_attempt_at = ${lease}
        AND id IN (SELECT value FROM json_each(${JSON.stringify(failed)}))
    `,
    ).run();
  }
}

function retryAt(attempt: number, now: Date, created: string, retryAfter: string | null) {
  const minutes = retryMinutes[attempt - 1];
  if (minutes === undefined) return null;
  const earliest = now.getTime() + minutes * minute;
  const requested =
    retryAfter && /^\d+$/.test(retryAfter)
      ? now.getTime() + Number(retryAfter) * 1000
      : Date.parse(retryAfter ?? "");
  const next = Math.max(earliest, requested || 0);
  return next <= Date.parse(created) + 24 * 60 * minute ? new Date(next).toISOString() : null;
}

export async function deliverAutomation(ctx: OpContext, deliveryId: string): Promise<void> {
  if (!(await hasTable(ctx.d1, "automation_events"))) return;
  const now = ctx.now();
  const at = now.toISOString();
  const lease = new Date(now.getTime() + leaseMs).toISOString();
  const due = sql`(status = 'queued' OR (status = 'pending' AND
    (next_attempt_at IS NULL OR next_attempt_at <= ${at})))`;
  const row = await statement(
    ctx.d1,
    sql`
    SELECT d.seller_id, d.endpoint_id, d.attempts, d.created_at, h.api_key_id, h.url
    FROM webhook_deliveries d JOIN webhook_endpoints h
      ON h.id = d.endpoint_id AND h.seller_id = d.seller_id
    WHERE d.id = ${deliveryId} AND d.event_id IS NOT NULL AND h.api_key_id IS NOT NULL AND ${due}
  `,
  ).first<{
    seller_id: string;
    endpoint_id: string;
    attempts: number;
    created_at: string;
    api_key_id: string;
    url: string;
  }>();
  if (!row) return;
  const target = await open(
    ctx.secrets.credentialsKey,
    row.url,
    targetContext(row.seller_id, row.api_key_id, row.endpoint_id),
  ).catch(() => "");

  // Recheck after decryption, in the same statement that wins the send. A racing consumer
  // cannot skip a winner's delivery, even when the winner has already scheduled its retry.
  const claim = sql`id = ${deliveryId} AND attempts = ${row.attempts} AND ${due}`;
  const claimed = await statement(
    ctx.d1,
    sql`${eligibleDelivery(ctx, deliveryId)}
    UPDATE webhook_deliveries SET status = 'sending', attempts = attempts + 1,
      updated_at = ${at}, next_attempt_at = ${lease}
    WHERE ${claim} AND id IN eligible
    RETURNING attempts
  `,
  ).first<{ attempts: number }>();
  if (!claimed) {
    await statement(
      ctx.d1,
      sql`
      UPDATE webhook_deliveries SET status = 'canceled', next_attempt_at = NULL, updated_at = ${at}
      WHERE ${claim}
    `,
    ).run();
    return;
  }

  let status = 0;
  let after: string | null = null;
  if (zapierTarget.test(target)) {
    try {
      const response = await ctx.fetch(target, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delivery_id: deliveryId }),
        signal: AbortSignal.timeout(10_000),
      });
      status = response.status;
      after = response.headers.get("Retry-After");
      await response.body?.cancel();
    } catch {
      // Fetch exceptions can contain the private hook URL. Never forward or persist them.
    }
  }

  const finished = ctx.now();
  const updated = finished.toISOString();
  const retry = status === 0 || status === 408 || status === 429 || status >= 500;
  const next = retry ? retryAt(claimed.attempts, finished, row.created_at, after) : null;
  const result =
    status >= 200 && status < 300
      ? "delivered"
      : status === 410
        ? "canceled"
        : next
          ? "pending"
          : "failed";
  const owned = sql`id = ${deliveryId} AND status = 'sending' AND attempts = ${claimed.attempts}
    AND next_attempt_at = ${lease}`;
  const finish = statement(
    ctx.d1,
    sql`
    UPDATE webhook_deliveries SET status = ${result}, next_attempt_at = ${next}, updated_at = ${updated}
    WHERE ${owned}
  `,
  );
  if (status === 410) {
    await ctx.d1.batch([
      statement(
        ctx.d1,
        sql`
        UPDATE webhook_endpoints SET disabled_at = ${updated}, updated_at = ${updated}, url = '', secret = ''
        WHERE id = ${row.endpoint_id} AND seller_id = ${row.seller_id} AND disabled_at IS NULL
          AND EXISTS (SELECT 1 FROM webhook_deliveries WHERE ${owned})
      `,
      ),
      finish,
    ]);
  } else {
    await finish.run();
  }
}
