import { and, eq, inArray, lt, type SQL, sql } from "drizzle-orm";
import {
  accountUrlOf,
  buyerStorefront,
  hostedAccountUrl,
  purchaseAccountUrl,
} from "../account/brand";
import { purchaseEmailLink } from "../account/purchase";
import { hostedBillingReady } from "../billing/hosted";
import { type HostedTierId, hostedTierIds, hostedTiers, nextHostedTier } from "../billing/tiers";
import { dailyUsageHour, usageLimitReplyTo, usageLimitTemplate } from "../billing/usage-limits";
import { open, seal } from "../crypto/secretbox";
import { brands, emails, licenses, plans, products } from "../db/schema";
import { newId } from "../ids";
import { buyerKeyVisible } from "../licenses/key-visibility";
import { statement } from "../licenses/ledger";
import { log } from "../log";
import type { OpContext } from "../ops/context";
import { withProductFields } from "../ops/shared";
import { withTimeLimit } from "../time-limit";
import {
  dailyLimitWaitMs,
  overDailyLimit,
  overDailySignInLinks,
  secondsToNextDay,
  sellerLinkKey,
} from "./daily-limit";
import { linkSentMessage } from "./delivery";
import { reminderOptOutUrl } from "./opt-out";
import {
  currentNoticePeriod,
  isLicenseNotice,
  noticeKey,
  noticeSql,
  noticeTemplates,
  otherNoticeDelivery,
  productionSites,
  queueDueLicenseNotices,
} from "./reminders";
import { sendMail } from "./send";
import {
  licenseExpired,
  licenseIssued,
  loginLink,
  purchaseReady,
  type Rendered,
  renewReminder,
  subscriptionCanceled,
  usageLimitNotice,
} from "./templates";

interface SellerMailMessage {
  emailId: string;
  sealedLink?: string;
}

export type MailMessage = SellerMailMessage | { signupId: string; sealedLink: string };

const claimStaleMs = 5 * 60 * 1000;
const directSendLimitMs = 10_000;
// Longer than a direct send may take, shorter than the fallback delay, so the fallback finds a
// claim left by a Worker that died already stale.
const loginClaimStaleMs = 15_000;
const loginFallbackDelaySeconds = 20;
// With the direct send after it, this stays inside the 30 seconds Cloudflare gives `waitUntil`
// after the response.
const enqueueLimitMs = 3_000;
const maxQueueDelaySeconds = 86_400;
const providerNames: Record<string, string> = {
  lemonsqueezy: "Lemon Squeezy",
  paddle_classic: "Paddle Classic",
  paddle_billing: "Paddle Billing",
  polar: "Polar",
  stripe: "Stripe",
  edd: "Easy Digital Downloads",
};

function sealContext(emailId: string): string {
  return `email:${emailId}:link`;
}

export async function enqueueEmails(
  { mailQueue }: Pick<OpContext, "mailQueue">,
  ids: string[],
): Promise<void> {
  if (mailQueue === null) return;
  for (let start = 0; start < ids.length; start += 100) {
    await mailQueue.sendBatch(
      ids.slice(start, start + 100).map((emailId) => ({ body: { emailId } })),
    );
  }
}

export async function queuedEmailsOfLicense(ctx: OpContext, licenseId: string): Promise<string[]> {
  const rows = await ctx.db
    .select({ id: emails.id })
    .from(emails)
    .where(
      and(
        eq(emails.licenseId, licenseId),
        eq(emails.template, "license_issued"),
        eq(emails.status, "queued"),
        eq(emails.attempts, 0),
      ),
    );
  return rows.map((r) => r.id);
}

export function sendDueLicenseNotices(ctx: OpContext, scheduledTime: number): Promise<void> {
  return queueDueLicenseNotices(ctx, scheduledTime, (ids) => enqueueEmails(ctx, ids));
}

const loginLinkWindowMs = 15 * 60 * 1000;
const loginLinksPerWindow = 3;

export async function sendLoginLink(
  ctx: OpContext,
  input: {
    sellerId: string;
    customerId: string | null;
    brandId: string | null;
    to: string;
    link: string;
  },
  capped: boolean,
): Promise<boolean> {
  const id = newId("eml");
  const message = {
    emailId: id,
    sealedLink: await seal(ctx.secrets.credentialsKey, input.link, sealContext(id)),
  };
  const now = ctx.now();
  const since = new Date(now.getTime() - loginLinkWindowMs).toISOString();
  // A buyer's own request is limited by address, one from the seller's side by the seller's day.
  // Links to the account page leave room for the dashboard links of a member who also buys.
  const refused = capped
    ? sql`(SELECT count(*) FROM emails WHERE "to" = ${input.to} AND created_at > ${since}
        AND template = 'login_link' AND seller_id = ${input.sellerId}
        AND (customer_id IS NULL) = ${input.customerId === null ? 1 : 0}
        AND NOT (status = 'failed' AND attempts = 0)) >= ${loginLinksPerWindow}`
    : overDailySignInLinks(input.sellerId, now);
  const inserted = await statement(
    ctx.d1,
    sql`INSERT INTO emails (id, seller_id, customer_id, brand_id, template, "to", status,
        dedupe_key, created_at, updated_at)
      SELECT ${id}, ${input.sellerId}, ${input.customerId}, ${input.brandId}, 'login_link', ${input.to},
        'queued', ${capped ? null : sellerLinkKey(now, id)}, ${now.toISOString()}, ${now.toISOString()}
      WHERE NOT ${refused}`,
  ).run();
  if (inserted.meta.changes !== 1) return false;
  try {
    if (ctx.mailQueue === null) throw new Error("no outgoing email queue");
    await withTimeLimit(
      ctx.mailQueue.send(message, { delaySeconds: loginFallbackDelaySeconds }),
      enqueueLimitMs,
      "email enqueue timed out",
    );
  } catch (error) {
    ctx.reportLinkFailure?.(error, "enqueue");
    if (ctx.mailer === null) {
      await ctx.db
        .update(emails)
        .set({ status: "failed", error: "enqueue failed", updatedAt: ctx.now().toISOString() })
        .where(eq(emails.id, id));
      throw error;
    }
    log("warn", "login link has no queued fallback", { emailId: id, error });
    try {
      await deliverEmail(ctx, message, directSendLimitMs);
    } catch (sendError) {
      ctx.reportLinkFailure?.(sendError, "send");
      throw sendError;
    }
    return true;
  }
  if (ctx.mailer !== null) {
    ctx.waitUntil(deliverEmail(ctx, message, directSendLimitMs).catch(() => undefined));
  }
  return true;
}

async function emailAccountUrl(ctx: OpContext, brand: typeof brands.$inferSelect): Promise<string> {
  const storefront = buyerStorefront(brand);
  if (storefront !== null) return storefront.accountUrl;
  if (purchaseAccountUrl(brand) !== null) return hostedAccountUrl(ctx, brand);
  return accountUrlOf(ctx, brand);
}

async function render(
  ctx: OpContext,
  row: typeof emails.$inferSelect,
  message: SellerMailMessage,
  brand: typeof brands.$inferSelect | undefined,
  now: Date,
): Promise<Rendered | { delaySeconds: number }> {
  const identity = {
    brandName: brand?.name ?? "Ownkey",
    logoUrl: brand?.logoUrl,
    primary: brand?.colors?.primary,
    replyTo: brand?.fromEmail,
    recipient: row.to,
    accountUrl: brand ? await emailAccountUrl(ctx, brand) : ctx.appOrigin,
  };
  if (row.template === usageLimitTemplate) {
    const limit = await ctx.d1
      .prepare(`SELECT limits.tier, s.trial_ends_at, coalesce((
          SELECT u.valid_licenses FROM usage_daily u
          WHERE u.seller_id = limits.seller_id ORDER BY u.date DESC LIMIT 1
        ), limits.valid_licenses) AS valid_licenses
        FROM seller_usage_limits limits
        JOIN sellers s ON s.id = limits.seller_id
        WHERE limits.seller_id = ? AND limits.email_id = ? AND limits.advanced_on IS NULL
          AND s.plan = limits.tier AND (s.name <> 'nK' OR s.trial_ends_at IS NOT NULL)`)
      .bind(row.sellerId, row.id)
      .first<{ tier: HostedTierId; valid_licenses: number; trial_ends_at: string | null }>();
    if (
      !limit ||
      !hostedTierIds.includes(limit.tier) ||
      limit.valid_licenses <= hostedTiers[limit.tier].licenses
    ) {
      throw new PermanentMailError("usage limit email is no longer applicable");
    }
    // A Cloudflare queue consumer can run for up to 15 minutes. Keep the send
    // on one side of the daily tick so the quoted date matches the full grace period.
    const dailyTick = new Date(now).setUTCHours(dailyUsageHour, 0, 0, 0);
    const untilTick = dailyTick - now.getTime();
    if (nextHostedTier(limit.tier) && untilTick >= 0 && untilTick <= 15 * 60_000) {
      return { delaySeconds: Math.max(1, Math.ceil(untilTick / 1000)) };
    }
    const interval =
      limit.trial_ends_at !== null && (await hostedBillingReady(ctx.d1))
        ? await ctx.d1
            .prepare("SELECT interval FROM seller_hosted_billing WHERE seller_id = ?")
            .bind(row.sellerId)
            .first<"month" | "year">("interval")
        : null;
    return usageLimitNotice(identity, limit.tier, limit.valid_licenses, now, interval ?? "month");
  }
  if (isLicenseNotice(row.template)) {
    const { licenseId, template, customerId } = row;
    if (licenseId === null || customerId === null || !brand)
      throw new PermanentMailError("license email without a license");
    const period = await currentNoticePeriod(ctx, row.sellerId, licenseId, template, row.createdAt);
    if (
      !period ||
      noticeKey(template, licenseId, period.paidUntil) !== row.dedupeKey ||
      period.brandId !== brand.id ||
      period.customerId !== row.customerId ||
      period.to !== row.to
    ) {
      throw new PermanentMailError("license email is no longer applicable");
    }
    if (template === "subscription_canceled") {
      const remaining = period.cancellationHoldUntil - ctx.now().getTime();
      if (remaining > 0) {
        return { delaySeconds: Math.min(Math.ceil(remaining / 1000), maxQueueDelaySeconds) };
      }
    }
    const [account, optOutUrl, sites] = await Promise.all([
      hostedAccountUrl(ctx, brand),
      reminderOptOutUrl(ctx, licenseId, customerId),
      template.startsWith("renew_reminder") ? productionSites(ctx, row.sellerId, licenseId) : 0,
    ]);
    const target = new URL(account);
    target.searchParams.set("license", licenseId);
    const amount = period.amount ?? period.plan.amount;
    const currency = period.currency ?? period.plan.currency;
    const input = {
      ...identity,
      logoUrl: period.productLogoUrl ?? identity.logoUrl,
      licenseUrl: target.href,
      optOutUrl,
      productName: period.productName,
      planName: period.plan.name,
      keySuffix: period.keySuffix,
      paidUntil: period.paidUntil,
      updatesExpire: period.plan.downloads === "while_paid",
      supportUntil: period.supportUntil,
      interval: period.interval,
      intervalCount: period.plan.intervalCount,
      price: amount !== null && currency !== null ? { amount, currency } : null,
    };
    if (template === "subscription_canceled") return subscriptionCanceled(input);
    if (template === "license_expired" || template === "license_expired_30") {
      return licenseExpired(input, template === "license_expired_30");
    }
    return renewReminder({
      ...input,
      days: template === "renew_reminder_1" ? 1 : template === "renew_reminder_7" ? 7 : 30,
      ...(period.closing?.closesAt
        ? {
            closing: {
              provider: providerNames[period.closing.provider] ?? period.closing.provider,
              date: period.closing.closesAt,
            },
          }
        : {}),
      canceled: period.canceled,
      limit: period.limit,
      sites,
    });
  }
  if (row.template === "license_issued") {
    const licenseId = row.licenseId;
    if (licenseId === null || !brand)
      throw new PermanentMailError("license email without a license");
    const [license] = await withProductFields((fields) =>
      ctx.db
        .select({
          license: licenses,
          productName: products.name,
          planKind: plans.kind,
          ...fields,
        })
        .from(licenses)
        .innerJoin(products, eq(products.id, licenses.productId))
        .innerJoin(plans, eq(plans.id, licenses.planId))
        .where(
          and(
            eq(licenses.id, licenseId),
            eq(licenses.sellerId, row.sellerId),
            eq(products.sellerId, row.sellerId),
            eq(products.brandId, brand.id),
          ),
        )
        .limit(1),
    );
    if (!license) throw new PermanentMailError("the license is gone");
    const keyVisible = await buyerKeyVisible(ctx.d1, license.license.planId);
    const destination = purchaseAccountUrl(brand);
    const input = {
      ...identity,
      logoUrl: license.logoUrl ?? identity.logoUrl,
      productName: license.productName,
      key: keyVisible ? license.license.key : null,
      installInstructions: license.installInstructions,
      activateInstructions: license.activateInstructions,
    };
    if (destination !== null) {
      return purchaseReady({
        ...input,
        ...(await purchaseEmailLink(ctx, brand, destination, license.license, license.planKind)),
        bundle: license.planKind === "bundle",
      });
    }
    return licenseIssued(input);
  }
  if (row.template === "login_link") {
    if (message.sealedLink === undefined) throw new PermanentMailError("the sign-in link is gone");
    const link = await open(ctx.secrets.credentialsKey, message.sealedLink, sealContext(row.id));
    return loginLink({ ...identity, link, kind: brand ? "buyer" : "seller" });
  }
  throw new PermanentMailError(`unknown template ${row.template}`);
}

export class PermanentMailError extends Error {}

async function waitForNextDay(
  ctx: OpContext,
  message: SellerMailMessage,
  createdAt: string,
  now: Date,
  claimable: SQL,
) {
  const expired = Date.parse(createdAt) < now.getTime() - dailyLimitWaitMs;
  // The attempt keeps the stale-email sweep from publishing a waiting email again, so it is
  // recorded before the message goes back to the queue.
  await statement(
    ctx.d1,
    sql`UPDATE emails SET status = ${expired ? "failed" : "queued"}, attempts = attempts + 1,
        error = 'daily email limit reached', updated_at = ${now.toISOString()}
      WHERE id = ${message.emailId} AND ${claimable}`,
  ).run();
  if (expired) return;
  if (ctx.mailQueue === null) throw new Error("no outgoing email queue");
  await ctx.mailQueue.send(message, { delaySeconds: secondsToNextDay(now) });
}

export async function deliverEmail(
  ctx: OpContext,
  message: SellerMailMessage,
  sendLimitMs?: number,
): Promise<void> {
  const now = ctx.now();
  const staleBefore = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const staleClaim = sql`(status = 'sending' AND updated_at <
    CASE template WHEN 'login_link' THEN ${staleBefore(loginClaimStaleMs)} ELSE ${staleBefore(claimStaleMs)} END)`;
  const claimable = sql`(status IN ('queued', 'failed') OR ${staleClaim})`;
  const overLimit = overDailyLimit(now, staleBefore(claimStaleMs));
  const claim = await statement(
    ctx.d1,
    sql`
    UPDATE emails SET status = 'sending', attempts = attempts + 1, updated_at = ${now.toISOString()}
    WHERE id = ${message.emailId}
      AND ${claimable}
      AND (template NOT IN (${noticeSql}) OR NOT EXISTS (
        SELECT 1 FROM emails other WHERE ${otherNoticeDelivery(now, claimStaleMs)}
      ))
      AND NOT ${overLimit}
  `,
  ).run();
  if (claim.meta.changes !== 1) {
    const skipped = await statement(
      ctx.d1,
      sql`
      UPDATE emails SET status = 'skipped', updated_at = ${now.toISOString()}
      WHERE id = ${message.emailId} AND template IN (${noticeSql})
        AND ${claimable}
        AND EXISTS (SELECT 1 FROM emails other WHERE ${otherNoticeDelivery(now)})
    `,
    ).run();
    if (skipped.meta.changes === 1) return;
    const held = await statement(
      ctx.d1,
      sql`SELECT status, created_at, ${claimable} AND ${overLimit} AS waits FROM emails
        WHERE id = ${message.emailId}`,
    ).first<{ status: string; created_at: string; waits: number }>();
    if (held?.waits === 1) {
      await waitForNextDay(ctx, message, held.created_at, now, claimable);
      return;
    }
    // Another delivery holds a fresh claim (or died holding it): retry until it sends or the
    // claim goes stale and this one takes it over.
    if (held?.status === "sending" || held?.status === "queued" || held?.status === "failed") {
      throw new Error("another delivery holds an email claim");
    }
    return;
  }
  const [row] = await ctx.db.select().from(emails).where(eq(emails.id, message.emailId)).limit(1);
  if (!row) return;
  try {
    const [brand] =
      row.brandId === null
        ? []
        : await ctx.db
            .select()
            .from(brands)
            .where(and(eq(brands.sellerId, row.sellerId), eq(brands.id, row.brandId)))
            .limit(1);
    if (row.brandId !== null && !brand)
      throw new PermanentMailError("email brand does not belong to the seller");
    const defer = async (delaySeconds: number) => {
      if (ctx.mailQueue === null) throw new Error("no outgoing email queue");
      await ctx.mailQueue.send(message, { delaySeconds });
      await ctx.db
        .update(emails)
        .set({ status: "queued", updatedAt: ctx.now().toISOString() })
        .where(
          and(
            eq(emails.id, row.id),
            eq(emails.status, "sending"),
            eq(emails.attempts, row.attempts),
          ),
        );
    };
    const rendered = await render(ctx, row, message, brand, now);
    if ("delaySeconds" in rendered) {
      await defer(rendered.delaySeconds);
      return;
    }
    const emailFrom = (brand && ctx.brandEmailFrom(brand.sellerId, brand.id)) ?? ctx.emailFrom;
    if (ctx.mailer === null || emailFrom === null) throw new Error("email sending is not set up");
    const replyTo = row.template === usageLimitTemplate ? usageLimitReplyTo : brand?.fromEmail;
    const sent = await sendMail(
      ctx.mailer,
      ctx.reserveEmail(
        row.template === "license_issued" || row.template === "login_link" ? "critical" : "notice",
      ),
      {
        from: { email: emailFrom, name: brand?.fromName ?? brand?.name ?? "Ownkey" },
        to: row.to,
        ...(replyTo ? { replyTo } : {}),
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
      },
      sendLimitMs,
    );
    if (!sent) {
      // A login link already has a short-lived fallback. Re-publish durable mail instead of
      // consuming the queue's retry allowance while the rolling window is full.
      if (row.template === "login_link") throw new Error("email capacity unavailable");
      await defer(row.template === "license_issued" && row.attempts === 1 ? 60 : 15 * 60);
      return;
    }
    await ctx.db
      .update(emails)
      .set({
        status: "sent",
        sentAt: ctx.now().toISOString(),
        error: null,
        updatedAt: ctx.now().toISOString(),
      })
      .where(eq(emails.id, row.id));
    ctx.waitUntil(linkSentMessage(ctx.d1, row, sent.messageId));
  } catch (error) {
    const text = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await ctx.db
      .update(emails)
      .set({ status: "failed", error: text, updatedAt: ctx.now().toISOString() })
      .where(
        and(eq(emails.id, row.id), eq(emails.status, "sending"), eq(emails.attempts, row.attempts)),
      );
    log("warn", "email send failed", { emailId: row.id, template: row.template, error: text });
    throw error;
  }
}

export async function requeueStaleEmails(ctx: OpContext, olderThanMs: number): Promise<number> {
  const rows = await ctx.db
    .select({ id: emails.id })
    .from(emails)
    .where(
      and(
        eq(emails.status, "queued"),
        eq(emails.attempts, 0),
        inArray(emails.template, ["license_issued", usageLimitTemplate, ...noticeTemplates]),
        lt(emails.createdAt, new Date(ctx.now().getTime() - olderThanMs).toISOString()),
      ),
    )
    .limit(100);
  await enqueueEmails(
    ctx,
    rows.map((r) => r.id),
  );
  return rows.length;
}

export async function markDeadEmails(ctx: OpContext, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await ctx.db
    .update(emails)
    .set({
      status: "failed",
      error: sql`coalesce(${emails.error}, 'dead-lettered')`,
      updatedAt: ctx.now().toISOString(),
    })
    .where(and(inArray(emails.id, ids), sql`${emails.status} NOT IN ('sent', 'skipped')`));
}
