import { type SQL, sql } from "drizzle-orm";
import { hostedTiers } from "../billing/tiers";
import { usageLimitTemplate } from "../billing/usage-limits";
import { hostedTierCase, sellerTier } from "../releases/quota";

const trialEmailsPerDay = 50;
const paidEmailsPerDay = 1_000;
/** An email this old that is still over the limit does not wait for another day. */
export const dailyLimitWaitMs = 3 * 24 * 60 * 60 * 1000;

export const dayStart = (now: Date) => `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;

export function secondsToNextDay(now: Date): number {
  return Math.ceil((Date.parse(dayStart(now)) + 86_400_000 - now.getTime()) / 1000);
}

/** Emails a seller may send in a UTC day. NULL is no limit. */
function dailyLimit(sellerId: SQL) {
  return sql`(CASE (${sellerTier(sellerId)})
    WHEN 'operator_managed' THEN NULL
    ${hostedTierCase((id) => Math.max(paidEmailsPerDay, hostedTiers[id].licenses))}
    WHEN 'inactive' THEN CASE WHEN EXISTS (SELECT 1 FROM seller_hosted_billing billing
      WHERE billing.seller_id = ${sellerId}
        AND billing.subscription_status NOT IN ('incomplete', 'incomplete_expired', 'trialing'))
      THEN ${paidEmailsPerDay} ELSE ${trialEmailsPerDay} END
    ELSE ${trialEmailsPerDay} END)`;
}

/**
 * Whether the row of `emails` in the enclosing statement has to wait for another day. Sign-in links
 * and Ownkey's own emails to the seller never wait and do not count. A send claimed before
 * `claimedSince` died, so it holds no place.
 */
export function overDailyLimit(now: Date, claimedSince: string): SQL {
  const counted = (alias: string) =>
    sql.raw(`${alias}.template NOT IN ('login_link', '${usageLimitTemplate}')`);
  // The unary plus reads the few rows being sent by status instead of every email of the seller.
  return sql`(${counted("emails")} AND coalesce((
      SELECT count(*) FROM emails used
      WHERE used.seller_id = emails.seller_id AND used.sent_at >= ${dayStart(now)} AND ${counted("used")}
    ) + (
      SELECT count(*) FROM emails used
      WHERE used.status = 'sending' AND used.id <> emails.id AND +used.seller_id = emails.seller_id
        AND used.updated_at >= ${claimedSince} AND ${counted("used")}
    ) >= ${dailyLimit(sql`emails.seller_id`)}, 0))`;
}

/** Tells the sign-in links a seller sends from the ones its buyers request. */
export const sellerLinkKey = (now: Date, emailId = "") =>
  `seller_link:${now.toISOString().slice(0, 10)}:${emailId}`;

/** Whether the seller already sent a day's worth of sign-in links to its buyers. */
export function overDailySignInLinks(sellerId: string, now: Date): SQL {
  return sql`coalesce((
      SELECT count(*) FROM emails used
      WHERE used.seller_id = ${sellerId} AND used.dedupe_key > ${sellerLinkKey(now)}
        AND used.dedupe_key < ${sellerLinkKey(now, "~")}
    ) >= ${dailyLimit(sql`${sellerId}`)}, 0)`;
}
