import { sql } from "drizzle-orm";
import { z } from "zod";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import {
  type HostedPolarConfig,
  type HostedPolarSubscription,
  hostedProduct,
  PolarHostedBilling,
} from "../providers/polar/hosted";
import { hostedTierIds, licenseTier } from "./tiers";

const hostedBillingPath = "/settings/usage";
const checkoutClaimMs = 60_000;

export async function hostedBillingReady(db: D1Database) {
  return (
    (await db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'seller_hosted_billing'")
      .first()) !== null
  );
}

const trialEnd = z.iso.datetime().nullable().describe("null when the trial is over");

export const hostedBillingStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unavailable") }),
  z.object({ state: z.literal("custom"), trial_ends_at: trialEnd }),
  z.object({ state: z.literal("checkout_open"), trial_ends_at: trialEnd }),
  z.object({
    state: z.literal("subscribe"),
    tier: z.enum(hostedTierIds),
    trial_ends_at: trialEnd,
  }),
  z.object({ state: z.literal("subscribed"), payment_due: z.boolean() }),
]);

type HostedBillingStatus = z.infer<typeof hostedBillingStatusSchema>;

interface BillingAccount {
  plan: string | null;
  trial_ends_at: string;
  subscription_id: string | null;
  subscription_status: string | null;
  checkout_id: string | null;
}

async function billingAccount(ctx: OpContext) {
  const { sellerId, apiKeyId } = ctx.auth;
  if (!ctx.hostedPolar || !apiKeyId.startsWith("user:") || !(await hostedBillingReady(ctx.d1)))
    return null;
  return ctx.d1
    .prepare(`
    SELECT s.plan, s.trial_ends_at, b.subscription_id, b.subscription_status, b.checkout_id
    FROM sellers s
    LEFT JOIN seller_hosted_billing b ON b.seller_id = s.id
    WHERE s.id = ? AND s.trial_ends_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM seller_users su WHERE su.seller_id = s.id AND su.user_id = ? AND su.role = 'owner'
    )`)
    .bind(sellerId, apiKeyId.slice("user:".length))
    .first<BillingAccount>();
}

async function status(
  ctx: OpContext,
  account: BillingAccount | null,
): Promise<HostedBillingStatus> {
  if (!account) return { state: "unavailable" };
  if (
    account.subscription_id &&
    ["active", "past_due", "paused", "trialing"].includes(account.subscription_status ?? "")
  ) {
    return { state: "subscribed", payment_due: account.subscription_status === "past_due" };
  }
  if (account.plan !== null) return { state: "unavailable" };
  const trialEnds = new Date(account.trial_ends_at);
  const trial_ends_at = trialEnds > ctx.now() ? trialEnds.toISOString() : null;
  if (account.checkout_id) return { state: "checkout_open", trial_ends_at };
  if (!ctx.hostedCheckoutEnabled) return { state: "unavailable" };
  return { ...(await checkoutOffer(ctx)), trial_ends_at };
}

async function checkoutOffer(ctx: OpContext) {
  const count = await ctx.d1
    .prepare(`
    SELECT count(*) AS valid FROM licenses
    WHERE seller_id = ? AND source <> 'trial' AND disabled_at IS NULL
      AND (paid_until IS NULL OR julianday(paid_until) > julianday(?))
  `)
    .bind(ctx.auth.sellerId, ctx.now().toISOString())
    .first<number>("valid");
  const tier = licenseTier(count ?? 0);
  return tier === "custom"
    ? ({ state: "custom" } as const)
    : ({ state: "subscribe", tier } as const);
}

export async function hostedBillingStatus(ctx: OpContext) {
  return status(ctx, await billingAccount(ctx));
}

function billingUnavailable() {
  return new Refusal("billing_unavailable", "Billing is unavailable for this account.", 404);
}

async function billingRateLimit(ctx: OpContext) {
  if (!(await ctx.rateLimit("key", `hosted-billing:${ctx.auth.sellerId}`))) {
    throw new Refusal("rate_limited", "Too many requests. Try again in a minute.", 429);
  }
}

function checkoutPending() {
  return new Refusal("checkout_pending", "A checkout is in progress. Try again in a moment.", 409);
}

export async function hostedBillingCheckout(ctx: OpContext, checkPayment: boolean) {
  const account = await billingAccount(ctx);
  if (!ctx.hostedPolar || !account) throw billingUnavailable();
  const state = await status(ctx, account);
  const returnUrl = ctx.appOrigin + hostedBillingPath;
  // Another tab may still show the offer after the payment.
  if (state.state === "subscribed") return { url: returnUrl };
  if (!["subscribe", "checkout_open", "custom"].includes(state.state)) throw billingUnavailable();
  await billingRateLimit(ctx);
  const sellerId = ctx.auth.sellerId;
  const polar = new PolarHostedBilling(ctx.hostedPolar, ctx.fetch);
  if (account.checkout_id) {
    const checkout = await polar.readCheckout(sellerId, account.checkout_id);
    if (checkout.status === "succeeded") {
      const lookup = await (checkout.subscription_id
        ? polar.readSubscription(sellerId, checkout.subscription_id)
        : polar.findCheckoutSubscription(sellerId, checkout.id)
      ).catch((error: unknown) => {
        if (error instanceof Refusal) return error;
        throw error;
      });
      if (lookup && !(lookup instanceof Refusal) && lookup.checkout_id === checkout.id) {
        await applyHostedSubscription(ctx.d1, ctx.hostedPolar, lookup, ctx.now());
      }
      const current = await billingAccount(ctx);
      const directLookupFailed = checkout.subscription_id !== null && lookup instanceof Refusal;
      if (
        current?.checkout_id === null &&
        (!directLookupFailed ||
          (current.subscription_id === checkout.subscription_id && current.plan !== null))
      ) {
        return { url: returnUrl };
      }
      throw lookup instanceof Refusal ? lookup : checkoutPending();
    }
    if (checkout.status === "confirmed") throw checkoutPending();
    if (checkout.status === "open") return { url: checkPayment ? returnUrl : checkout.url };
    if (checkPayment || !ctx.hostedCheckoutEnabled) {
      const now = ctx.now();
      const retired = await ctx.d1
        .prepare(`UPDATE seller_hosted_billing
          SET checkout_id = NULL, checkout_started_at = NULL, updated_at = ?
          WHERE seller_id = ? AND checkout_id = ?
            AND (checkout_started_at IS NULL OR checkout_started_at < ?)
          RETURNING seller_id`)
        .bind(
          now.toISOString(),
          sellerId,
          checkout.id,
          new Date(+now - checkoutClaimMs).toISOString(),
        )
        .first();
      if (!retired) throw checkoutPending();
      return { url: returnUrl };
    }
  }
  if (!ctx.hostedCheckoutEnabled) throw billingUnavailable();
  if (checkPayment) {
    throw new Refusal("checkout_not_found", "There is no payment awaiting confirmation.", 409);
  }
  const offer = state.state === "checkout_open" ? await checkoutOffer(ctx) : state;
  if (offer.state === "custom") {
    throw new Refusal("custom_tier", "Contact support@ownkey.dev for a Custom plan.", 422);
  }
  if (offer.state !== "subscribe") throw billingUnavailable();

  const now = ctx.now();
  const startedAt = now.toISOString();
  // Only the request that records this attempt may return its Polar URL. An abandoned attempt
  // can be retried after the provider request deadline, without exposing two payable sessions.
  const claim = await ctx.d1
    .prepare(`
    INSERT INTO seller_hosted_billing (id, seller_id, checkout_started_at, created_at, updated_at)
    SELECT ?, id, ?, ?, ? FROM sellers WHERE id = ? AND plan IS NULL
    ON CONFLICT (seller_id) DO UPDATE SET checkout_started_at = excluded.checkout_started_at,
      updated_at = excluded.updated_at
    WHERE checkout_id IS ? AND (checkout_started_at IS NULL OR checkout_started_at < ?)
    RETURNING seller_id
  `)
    .bind(
      newId("shb"),
      startedAt,
      startedAt,
      startedAt,
      sellerId,
      account.checkout_id,
      new Date(+now - checkoutClaimMs).toISOString(),
    )
    .first();
  if (!claim) throw checkoutPending();
  try {
    const checkout = await polar.createCheckout(sellerId, offer.tier, returnUrl);
    const saved = await ctx.d1
      .prepare(`
      UPDATE seller_hosted_billing SET checkout_id = ?, checkout_started_at = NULL, updated_at = ?
      WHERE seller_id = ? AND checkout_started_at = ? AND checkout_id IS ?
        AND EXISTS (SELECT 1 FROM sellers WHERE id = ? AND plan IS NULL)
      RETURNING seller_id
    `)
      .bind(
        checkout.id,
        ctx.now().toISOString(),
        sellerId,
        startedAt,
        account.checkout_id,
        sellerId,
      )
      .first();
    if (!saved) throw checkoutPending();
    return { url: checkout.url };
  } catch (error) {
    await ctx.d1
      .prepare(`
      UPDATE seller_hosted_billing SET checkout_started_at = NULL, updated_at = ?
      WHERE seller_id = ? AND checkout_started_at = ?
    `)
      .bind(ctx.now().toISOString(), sellerId, startedAt)
      .run();
    throw error;
  }
}

export async function hostedBillingPortal(ctx: OpContext) {
  const account = await billingAccount(ctx);
  if (!ctx.hostedPolar || !account?.subscription_id) throw billingUnavailable();
  await billingRateLimit(ctx);
  const polar = new PolarHostedBilling(ctx.hostedPolar, ctx.fetch);
  return {
    url: await polar.portal(
      ctx.auth.sellerId,
      account.subscription_id,
      ctx.appOrigin + hostedBillingPath,
    ),
  };
}

function subscriptionVersion(sub: HostedPolarSubscription) {
  const timestamp = sub.modified_at ?? sub.created_at;
  const microseconds = (timestamp.match(/\.\d{3}(\d+)/)?.[1] ?? "").slice(0, 3).padEnd(3, "0");
  return `${new Date(timestamp).toISOString().slice(0, -1)}${microseconds}Z`;
}

export async function applyHostedSubscription(
  db: D1Database,
  config: HostedPolarConfig,
  sub: HostedPolarSubscription,
  now: Date,
) {
  const sellerId = sub.customer.external_id;
  if (!sellerId || !/^sel_[0-9a-z]{1,40}$/.test(sellerId)) return;
  const tier = hostedProduct(config, sub.product_id, sub.recurring_interval);
  if (!tier) return;
  const version = subscriptionVersion(sub);
  const pending = sub.status === "incomplete" || sub.status === "trialing";
  await db.batch([
    statement(
      db,
      sql`
      UPDATE seller_hosted_billing
      SET subscription_id = ${sub.id}, subscription_status = ${sub.status}, subscription_version = ${version},
        interval = ${sub.recurring_interval}, updated_at = ${now.toISOString()},
        checkout_id = CASE WHEN checkout_id = ${sub.checkout_id}
          AND ${!pending} THEN NULL ELSE checkout_id END
      WHERE seller_id = ${sellerId} AND EXISTS (
        SELECT 1 FROM sellers WHERE id = ${sellerId} AND trial_ends_at IS NOT NULL
      ) AND (
        (subscription_id = ${sub.id} AND subscription_version < ${version}) OR
        (subscription_id IS NOT ${sub.id} AND checkout_id = ${sub.checkout_id})
      )`,
    ),
    statement(
      db,
      sql`
      UPDATE sellers SET plan = CASE
        WHEN ${sub.status} = 'active' THEN ${tier}
        WHEN ${sub.status} = 'past_due' THEN plan
        ELSE NULL END, updated_at = ${now.toISOString()}
      WHERE id = ${sellerId} AND changes() = 1`,
    ),
    statement(
      db,
      sql`
      UPDATE seller_usage_limits
      SET advanced_on = (SELECT upgrade_attempted_on FROM seller_hosted_billing WHERE seller_id = ${sellerId})
      WHERE seller_id = ${sellerId} AND changes() = 1 AND ${sub.status} = 'active'
        AND tier <> ${tier} AND advanced_on IS NULL`,
    ),
  ]);
}
