import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { hasTable } from "../db/migrated";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";

/** The Worker's TRIAL_SELLER_LIMIT binding enforces this one. */
export const trialRequestsPerMinute = 1_200;
export const trialLicenses = 10_000;
/** Refills evenly through the day, so an event that was refused soon fits again. */
export const trialEventBytes = 100_000_000;
/** A small event still writes a customer, a license, and a payment. */
const minEventBytes = 4_000;

const paidPlan =
  "A paid plan lifts this limit: open Plan and usage in the dashboard or write to support@ownkey.dev.";

/** The free trial, and a trial that ended without a payment. */
function onTrial(sellerId: string): SQL {
  return sql`EXISTS (SELECT 1 FROM sellers s WHERE s.id = ${sellerId} AND s.plan IS NULL
    AND s.trial_ends_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM seller_hosted_billing b
      WHERE b.seller_id = s.id
        AND b.subscription_status NOT IN ('incomplete', 'incomplete_expired', 'trialing')))`;
}

export async function isOnTrial(d1: D1Database, sellerId: string): Promise<boolean> {
  return (await statement(d1, sql`SELECT ${onTrial(sellerId)} AS trial`).first("trial")) === 1;
}

export function trialRequestRefusal() {
  return new Refusal(
    "rate_limited",
    `The free trial allows ${trialRequestsPerMinute.toLocaleString("en")} requests a minute; try again in a minute. ${paidPlan}`,
    429,
  );
}

export const trialLicenseMessage = `The free trial holds up to ${trialLicenses.toLocaleString("en")} licenses. ${paidPlan}`;

/** Whether a trial seller has no room for another license. Payment events do not ask. */
export function trialLicensesFull(sellerId: string): SQL {
  return sql`(${onTrial(sellerId)} AND EXISTS (SELECT 1 FROM licenses
    WHERE seller_id = ${sellerId} LIMIT 1 OFFSET ${trialLicenses - 1}))`;
}

export async function requireLicenseRoom(ctx: Pick<OpContext, "d1" | "auth">) {
  const full = await statement(
    ctx.d1,
    sql`SELECT ${trialLicensesFull(ctx.auth.sellerId)} AS full`,
  ).first("full");
  if (full === 1) throw new Refusal("trial_license_limit", trialLicenseMessage, 409);
}

export const trialEventRefusal = {
  kind: "refuse",
  status: 429,
  code: "trial_event_limit",
  message: `The free trial takes 100 MB of payment events a day. Send this event again later. ${paidPlan}`,
} as const;

function usedEventBytes(sellerId: string, now: Date): SQL {
  return sql`max(0, coalesce((SELECT bytes - CAST(max(0, julianday(${now.toISOString()})
      - julianday(updated_at)) * ${trialEventBytes} AS INTEGER)
    FROM seller_event_usage WHERE seller_id = ${sellerId}), 0))`;
}

/**
 * What an event takes of a trial seller's allowance, or null when the seller has no limit. An
 * insert of the event asks `fits`, and `take` runs after it in the same batch.
 */
export async function trialEventLimit(d1: D1Database, sellerId: string, body: string, now: Date) {
  if (!(await isOnTrial(d1, sellerId)) || !(await hasTable(d1, "seller_event_usage"))) return null;
  const size = Math.max(minEventBytes, new TextEncoder().encode(body).byteLength);
  const used = usedEventBytes(sellerId, now);
  const at = now.toISOString();
  return {
    fits: sql`${used} + ${size} <= ${trialEventBytes}`,
    take: (when: SQL) =>
      statement(
        d1,
        sql`INSERT INTO seller_event_usage (id, seller_id, bytes, created_at, updated_at)
          SELECT ${newId("seu")}, ${sellerId}, ${used} + ${size}, ${at}, ${at} WHERE ${when}
          ON CONFLICT (seller_id) DO UPDATE SET bytes = excluded.bytes,
            updated_at = max(seller_event_usage.updated_at, excluded.updated_at)`,
      ),
  };
}

/** Takes the allowance for an event that is not stored itself. False when it does not fit. */
export async function takeTrialEvent(d1: D1Database, sellerId: string, body: string, now: Date) {
  const limit = await trialEventLimit(d1, sellerId, body, now);
  return limit === null || (await limit.take(limit.fits).run()).meta.changes === 1;
}

export const trialLimitsSchema = z.object({
  limits: z
    .object({
      licenses: z.int(),
      license_limit: z.int(),
      event_bytes: z.int(),
      event_byte_limit: z.int(),
      requests_per_minute: z.int(),
    })
    .nullable()
    .describe("null when the seller has no trial limits"),
});

export async function trialLimits(ctx: OpContext): Promise<z.infer<typeof trialLimitsSchema>> {
  const { sellerId } = ctx.auth;
  if (!(await isOnTrial(ctx.d1, sellerId))) return { limits: null };
  const events = (await hasTable(ctx.d1, "seller_event_usage"))
    ? usedEventBytes(sellerId, ctx.now())
    : sql`0`;
  const used = await statement(
    ctx.d1,
    sql`SELECT (SELECT count(*) FROM licenses WHERE seller_id = ${sellerId}) AS licenses,
      ${events} AS event_bytes`,
  ).first<{ licenses: number; event_bytes: number }>();
  if (!used) throw new Error("Trial usage query returned no row");
  return {
    limits: {
      ...used,
      license_limit: trialLicenses,
      event_byte_limit: trialEventBytes,
      requests_per_minute: trialRequestsPerMinute,
    },
  };
}
