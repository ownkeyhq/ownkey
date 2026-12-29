import { sql } from "drizzle-orm";
import { hasTable } from "../db/migrated";
import { accessUntilAt } from "../licenses/access";
import { statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { queueAutomation } from "./delivery";

const day = 86_400_000;

function recentTerms(now: string) {
  return sql`licenses.seller_id IN (SELECT seller_id FROM automation_enabled)
    AND licenses.disabled_at IS NULL
    AND licenses.paid_until > (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ${now},
      '-' || (1 + coalesce(max(grace_days), 0)) || ' days') FROM plans)`;
}

// Losing grace moves the effective deadline back to paid_until. Remember which
// hooks were already present during grace, including ones added between sweeps.
export function observeGrace(ctx: OpContext, now: string, endpointId?: string) {
  const seen = endpointId
    ? sql`(SELECT created_at FROM webhook_endpoints WHERE id = ${endpointId})`
    : sql`${now}`;
  // Only the sweep can clear a marker, after it has recorded the expiration.
  const changed = endpointId
    ? sql`observed.deadline > ${now}`
    : sql`(automation_grace_seen_at IS NOT NULL) <> (observed.deadline > ${now})`;
  return statement(
    ctx.d1,
    sql`WITH observed AS MATERIALIZED (
      SELECT id, ${accessUntilAt(now)} AS deadline FROM licenses
      WHERE ${recentTerms(now)} AND paid_until <= ${now}
        ${endpointId ? sql`AND seller_id = (SELECT seller_id FROM webhook_endpoints WHERE id = ${endpointId})` : sql``}
    )
    UPDATE licenses SET automation_grace_seen_at = CASE WHEN observed.deadline > ${now} THEN ${seen} END
    FROM observed WHERE licenses.id = observed.id AND ${changed}`,
  );
}

export async function scheduleAutomation(ctx: OpContext, time: number) {
  if (!(await hasTable(ctx.d1, "automation_events"))) return;
  const now = new Date(time).toISOString();
  const warning = new Date(time + 7 * day).toISOString();
  const cutoff = new Date(time - 30 * day).toISOString();
  try {
    await ctx.d1.batch([
      statement(ctx.d1, sql`DELETE FROM automation_events WHERE created_at < ${cutoff}`),
      statement(
        ctx.d1,
        sql`DELETE FROM webhook_endpoints WHERE disabled_at < ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM webhook_deliveries WHERE endpoint_id = webhook_endpoints.id)`,
      ),
      statement(
        ctx.d1,
        sql`
        WITH deadlines AS MATERIALIZED (
          SELECT id, seller_id, automation_grace_seen_at, ${accessUntilAt(now)} AS deadline
          FROM licenses WHERE ${recentTerms(now)} AND paid_until <= ${warning}
        ), due AS (
          SELECT id, seller_id, deadline, automation_grace_seen_at,
            CASE WHEN deadline > ${now} THEN 'license.expiring' ELSE 'license.expired' END AS event
          FROM deadlines WHERE deadline <= ${warning}
            AND (deadline > ${new Date(time - day).toISOString()} OR automation_grace_seen_at IS NOT NULL)
        )
        INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload,deadline_key,created_at,updated_at)
        SELECT 'evt_' || lower(hex(randomblob(16))), d.seller_id, d.event, l.brand_id, l.product_id,
          json_set(l.payload,'$.access_until',d.deadline), d.id || ':' || d.event || ':' || d.deadline, ${now}, ${now}
        FROM due d JOIN automation_license_details l ON l.id = d.id
        WHERE EXISTS (SELECT 1 FROM api_keys k WHERE k.seller_id = d.seller_id AND k.revoked_at IS NULL
          AND k.scope IN ('automation_read','automation_write')
          AND (k.created_at <= d.deadline OR k.created_at <= d.automation_grace_seen_at))
        ON CONFLICT (deadline_key) DO NOTHING`,
      ),
      observeGrace(ctx, now),
    ]);
  } finally {
    // Deliveries recorded earlier go out even when this run records none.
    await queueAutomation(ctx, null);
  }
}
