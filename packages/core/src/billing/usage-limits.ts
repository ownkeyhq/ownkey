import { sql } from "drizzle-orm";
import { statement } from "../licenses/ledger";
import { log } from "../log";
import { hostedProduct, type PolarHostedBilling } from "../providers/polar/hosted";
import { applyHostedSubscription, hostedBillingReady } from "./hosted";
import { type HostedTierId, hostedTierIds, hostedTiers, nextHostedTier } from "./tiers";

export const dailyUsageHour = 3;
export const usageLimitTemplate = "usage_limit";
export const usageLimitReplyTo = "support@ownkey.dev";
const graceDays = 30;
const dayMs = 86_400_000;

export function usageLimitDeadline(sentAt: Date): Date {
  const graceEnd = sentAt.getTime() + graceDays * dayMs;
  const tick = new Date(graceEnd).setUTCHours(dailyUsageHour, 0, 0, 0);
  return new Date(tick < graceEnd ? tick + dayMs : tick);
}

const licenseLimit = sql`CASE s.plan ${sql.join(
  hostedTierIds.map((id) => sql`WHEN ${id} THEN ${hostedTiers[id].licenses}`),
  sql` `,
)} END`;
const nextTier = sql`CASE s.plan ${sql.join(
  hostedTierIds.map((id) => sql`WHEN ${id} THEN ${nextHostedTier(id) ?? null}`),
  sql` `,
)} END`;

export async function applyUsageLimits(
  db: D1Database,
  scheduledTime: number,
  polar?: PolarHostedBilling,
): Promise<string[]> {
  // Keep the daily job compatible with deployments that have not applied the additive migration.
  if (!(await db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'seller_usage_limits'").first()))
    return [];

  const now = new Date(scheduledTime).toISOString();
  const day = now.slice(0, 10);
  const oldEnough = new Date(scheduledTime - graceDays * dayMs).toISOString();
  const hostedReady = await hostedBillingReady(db);
  const managedByPolar = hostedReady
    ? sql`EXISTS (SELECT 1 FROM seller_hosted_billing b WHERE b.seller_id = s.id AND b.subscription_id IS NOT NULL)`
    : sql`0`;
  // The seller-first join uses the (seller_id, date) index without scanning earlier snapshots.
  const observed = sql`WITH observed AS (
    SELECT s.id, s.plan, s.trial_ends_at, u.valid_licenses,
      ${managedByPolar} AS managed_by_polar,
      (s.name <> 'nK' OR s.trial_ends_at IS NOT NULL) AND u.valid_licenses > ${licenseLimit} AS over_limit
    FROM sellers s
    CROSS JOIN usage_daily u ON u.seller_id = s.id
    WHERE u.date = ${day} AND NOT EXISTS (
      SELECT 1 FROM usage_daily newer WHERE newer.seller_id = s.id AND newer.date > u.date
    )
  )`;
  const ownerEmail = sql`(
    SELECT u.email FROM seller_users su JOIN users u ON u.id = su.user_id
    WHERE su.seller_id = limits.seller_id AND su.role = 'owner'
    ORDER BY su.created_at, su.id LIMIT 1
  )`;
  const [, , inserted] = await db.batch<{ id: string }>([
    statement(
      db,
      sql`${observed}
      DELETE FROM seller_usage_limits AS limits
      WHERE EXISTS (
        SELECT 1 FROM observed o WHERE o.id = limits.seller_id
          AND (o.over_limit IS NOT 1 OR o.plan IS NOT limits.tier)
      ) AND limits.advanced_on IS NOT ${day}`,
    ),
    statement(
      db,
      sql`${observed}
      INSERT INTO seller_usage_limits (id, seller_id, tier, valid_licenses, email_id, created_at, updated_at)
      SELECT 'usl_' || lower(hex(randomblob(16))), o.id, o.plan, o.valid_licenses, 'eml_' || lower(hex(randomblob(16))), ${now}, ${now}
      FROM observed o
      WHERE o.over_limit AND EXISTS (
        SELECT 1 FROM seller_users WHERE seller_id = o.id AND role = 'owner'
      )
      ON CONFLICT (seller_id) DO NOTHING`,
    ),
    statement(
      db,
      sql`${observed}, pending AS (
        SELECT limits.email_id, limits.seller_id, ${ownerEmail} AS recipient
        FROM seller_usage_limits limits
        LEFT JOIN emails e ON e.id = limits.email_id
        WHERE EXISTS (
          SELECT 1 FROM observed o WHERE o.id = limits.seller_id AND o.plan = limits.tier
            AND o.over_limit
        )
          AND (e.id IS NULL OR (e.status = 'failed' AND e.updated_at < ${day}))
      )
      INSERT INTO emails (id, seller_id, template, "to", status, created_at, updated_at)
      SELECT email_id, seller_id, ${usageLimitTemplate}, recipient, 'queued', ${now}, ${now}
      FROM pending WHERE recipient IS NOT NULL
      ON CONFLICT (id) DO UPDATE SET "to" = excluded."to", status = 'queued',
        attempts = 0, updated_at = excluded.updated_at
      WHERE emails.status = 'failed'
      RETURNING id`,
    ),
    statement(
      db,
      sql`${observed}
      UPDATE seller_usage_limits AS limits SET advanced_on = ${day}, updated_at = ${now}
      WHERE advanced_on IS NULL AND EXISTS (
        SELECT 1 FROM observed o JOIN emails e ON e.id = limits.email_id
        WHERE o.id = limits.seller_id AND o.plan = limits.tier AND o.over_limit
          AND NOT o.managed_by_polar
          AND o.plan <> ${hostedTierIds.at(-1)}
          AND e.status = 'sent' AND e.sent_at <= ${oldEnough}
      )`,
    ),
    statement(
      db,
      sql`
      UPDATE sellers AS s SET plan = ${nextTier}, updated_at = ${now}
      WHERE NOT ${managedByPolar} AND EXISTS (
        SELECT 1 FROM seller_usage_limits limits WHERE limits.seller_id = s.id
          AND limits.tier = s.plan AND limits.advanced_on = ${day}
      )`,
    ),
  ]);
  if (polar && hostedReady) {
    const { results } = await statement(
      db,
      sql`${observed}, due AS (
      SELECT o.id
      FROM observed o JOIN seller_hosted_billing b ON b.seller_id = o.id
      JOIN seller_usage_limits limits ON limits.seller_id = o.id AND limits.tier = o.plan
      JOIN emails e ON e.id = limits.email_id
      WHERE o.trial_ends_at IS NOT NULL AND o.over_limit AND o.plan <> ${hostedTierIds.at(-1)}
        AND b.subscription_status = 'active' AND limits.advanced_on IS NULL
        AND e.status = 'sent' AND e.sent_at <= ${oldEnough}
    )
    UPDATE seller_hosted_billing AS b SET upgrade_attempted_on = ${day}, updated_at = ${now}
    WHERE (b.upgrade_attempted_on IS NULL OR b.upgrade_attempted_on < ${day})
      AND EXISTS (SELECT 1 FROM due WHERE due.id = b.seller_id)
    RETURNING seller_id, subscription_id,
      (SELECT plan FROM sellers WHERE id = seller_hosted_billing.seller_id) AS tier
    `,
    ).all<{ seller_id: string; subscription_id: string; tier: HostedTierId }>();
    for (const candidate of results) {
      try {
        const { seller_id: sellerId, subscription_id: subscriptionId, tier } = candidate;
        const current = await polar.readSubscription(sellerId, subscriptionId);
        const currentTier = hostedProduct(
          polar.config,
          current.product_id,
          current.recurring_interval,
        );
        if (current.status !== "active" || currentTier !== tier) {
          await applyHostedSubscription(db, polar.config, current, new Date(now));
          continue;
        }
        const next = nextHostedTier(tier);
        if (!next || current.cancel_at_period_end || current.pending_update) continue;
        const updated = await polar
          .upgrade(sellerId, current, next)
          .catch(async (error: unknown) => {
            const latest = await polar.readSubscription(sellerId, subscriptionId);
            if (latest.product_id === current.product_id) throw error;
            return latest;
          });
        await applyHostedSubscription(db, polar.config, updated, new Date(now));
      } catch {
        log("warn", "hosted Polar subscription upgrade failed");
      }
    }
  }
  return inserted?.results.map(({ id }) => id) ?? [];
}
