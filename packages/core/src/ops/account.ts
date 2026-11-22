import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { publicBrand, signInTarget } from "../account/brand";
import {
  bundleDownloadOut,
  bundleDownloads,
  bundleDownloadsFor,
  downloadUrl,
} from "../account/downloads";
import { purchaseSignInReference } from "../account/purchase";
import { browserAudienceParts } from "../auth/browser-sessions";
import {
  claimSignInCode,
  customerSessionMs,
  embedTokenMs,
  issueSession,
  signInCodeMs,
} from "../auth/sessions";
import { createRenewalCheckout, renewability } from "../billing/checkouts";
import {
  activations,
  brands,
  connectionColumns,
  connections,
  customerAccounts,
  customers,
  type emails,
  licenses,
  plans,
  products,
  subscriptions,
} from "../db/schema";
import { downloadLinkSeconds } from "../downloads/token";
import { queueLoginLink } from "../emails/service";
import { mayDownload, stateOf } from "../licenses/access";
import { siteActivation, siteColumns } from "../licenses/activations";
import { log } from "../log";
import { customerPortalUrl } from "../providers/polar/adapter";
import { lemonSqueezyFor, polarFor } from "./connections";
import type { OpContext } from "./context";
import { findCustomer } from "./customers";
import { defineOp, Refusal } from "./registry";
import { latestFor } from "./releases";
import { id, timestamps } from "./shared";

type BrandRow = typeof brands.$inferSelect;

const email = z
  .email()
  .max(254)
  .transform((v) => v.trim().toLowerCase());

const siteOut = z.object({
  id: z.string(),
  product_id: z.string(),
  site_url: z.string(),
  kind: z.enum(["production", "staging", "local"]),
  first_seen_at: z.string(),
  last_seen_at: z.string(),
});

const accountLicenseOut = z.object({
  id: z.string(),
  key: z.string(),
  product: z.object({ id: z.string(), name: z.string() }),
  plan: z.object({
    id: z.string(),
    name: z.string(),
    interval: z.enum(["month", "year"]).nullable(),
  }),
  status: z.enum(["valid", "expired", "disabled"]),
  paid_until: z.string().nullable().describe("null = lifetime"),
  support_until: z.string().nullable(),
  activation_limit: z.int().nullable(),
  sites: z.array(siteOut),
  renewable: z.boolean(),
  renew_blocked_by: z
    .enum(["disabled", "lifetime", "subscription_active", "past_due", "subscription_paused"])
    .nullable(),
  subscription: z
    .object({
      status: z.enum(subscriptions.status.enumValues),
      cancel_at_period_end: z.boolean(),
      current_period_end: z.string().nullable(),
      manageable: z.boolean().describe("the provider offers a page to manage it"),
    })
    .nullable(),
  latest_version: z.string().nullable().describe("the version a download gives, when allowed"),
  bundle_downloads: z
    .array(bundleDownloadOut)
    .nullable()
    .describe("eligible ZIPs included in a bundle plan"),
});

async function brandOrRefuse(ctx: OpContext, ref: string): Promise<BrandRow> {
  const [row] = await ctx.db
    .select()
    .from(brands)
    .where(
      and(eq(brands.sellerId, ctx.auth.sellerId), or(eq(brands.id, ref), eq(brands.slug, ref))),
    )
    .limit(1);
  if (!row) throw new Refusal("not_found", "No such brand", 404);
  return row;
}

function customerId(ctx: OpContext): string {
  if (!ctx.auth.customerId) throw new Refusal("forbidden", "Sign in first", 403);
  return ctx.auth.customerId;
}

async function ownLicense(ctx: OpContext, licenseId: string) {
  const [row] = await ctx.db
    .select({ license: licenses, plan: plans })
    .from(licenses)
    .innerJoin(plans, eq(plans.id, licenses.planId))
    .innerJoin(products, eq(products.id, licenses.productId))
    .where(
      and(
        eq(licenses.sellerId, ctx.auth.sellerId),
        eq(licenses.customerId, customerId(ctx)),
        eq(licenses.id, licenseId),
        ctx.auth.customerBrandId === undefined
          ? undefined
          : eq(products.brandId, ctx.auth.customerBrandId),
      ),
    )
    .limit(1);
  if (!row) throw new Refusal("not_found", "No such license", 404);
  return row;
}

async function liveSubscription(ctx: OpContext, licenseId: string) {
  const rows = await ctx.db
    .select({ sub: subscriptions, provider: connections.provider, state: connections.state })
    .from(subscriptions)
    .innerJoin(connections, eq(connections.id, subscriptions.connectionId))
    .where(
      and(eq(subscriptions.sellerId, ctx.auth.sellerId), eq(subscriptions.licenseId, licenseId)),
    )
    .orderBy(asc(subscriptions.createdAt));
  const retrying = rows.find((row) => row.sub.status === "past_due" && row.state !== "closed");
  if (retrying) return retrying;
  const rank = { active: 0, paused: 1, past_due: 2, canceled: 3, ended: 4 } as const;
  return rows.sort((a, b) => rank[a.sub.status] - rank[b.sub.status])[0] ?? null;
}

function canManageSubscription(live: NonNullable<Awaited<ReturnType<typeof liveSubscription>>>) {
  return (
    (live.provider === "polar" && live.sub.status !== "ended") ||
    (live.provider === "lemonsqueezy" && live.state !== "closed" && live.sub.status !== "ended")
  );
}

export const accountOps = [
  defineOp({
    name: "account.requestSignIn",
    summary:
      "Email a customer a single-use sign-in link for a brand's account page. The link works once, for 15 minutes, and carries its code in the URL fragment. The answer is the same whether the email is known or not.",
    scope: "public",
    input: z.object({
      brand: z.string().min(1).max(80).describe("brand slug or id"),
      email,
      return_url: z
        .string()
        .max(1000)
        .optional()
        .describe("a page on one of the brand's embed origins; else the hosted account page"),
    }),
    output: z.object({ sent: z.literal(true) }),
    http: { method: "POST", path: "/v1/account/sign-in-links" },
    handler: async (ctx, input) => {
      const ip = ctx.clientIp ?? "unknown";
      const [byIp, byEmail] = await Promise.all([
        ctx.rateLimit("ip", ip),
        ctx.rateLimit("key", `signin:${input.email}`),
      ]);
      if (!byIp || !byEmail) {
        throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
      }
      const brand = await publicBrand(ctx, input.brand);
      if (brand === null) return { sent: true as const };
      const work = (async () => {
        const [customer] = await ctx.db
          .select({ id: customers.id, email: customers.email })
          .from(customers)
          .where(and(eq(customers.sellerId, brand.sellerId), eq(customers.email, input.email)))
          .limit(1);
        if (!customer) return;
        const target = await signInTarget(ctx, brand, input.return_url);
        const purchase = await purchaseSignInReference(ctx, brand, input.return_url);
        const { token } = await issueSession(
          ctx.d1,
          "signin_code",
          brand.sellerId,
          customer.id,
          signInCodeMs,
          ctx.now(),
          ctx.browserAudience === undefined ? undefined : browserAudienceParts(ctx.browserAudience),
        );
        await queueLoginLink(
          ctx,
          {
            sellerId: brand.sellerId,
            customerId: customer.id,
            brandId: brand.id,
            to: customer.email,
            link: `${target}#${new URLSearchParams({
              ownkey_code: token,
              ...(purchase === null ? {} : { ownkey_purchase: purchase }),
            })}`,
          },
          true,
        );
      })().catch((error: unknown) => log("error", "sign-in link failed", { error }));
      ctx.waitUntil(work);
      return { sent: true as const };
    },
  }),
  defineOp({
    name: "account.createSession",
    summary:
      "Exchange a sign-in link's code for a customer session token (12 hours). A code works once.",
    scope: "public",
    input: z.object({ code: z.string().min(1).max(100) }),
    output: z.object({ token: z.string(), expires_at: z.string() }),
    http: { method: "POST", path: "/v1/account/sessions" },
    handler: async (ctx, input) => {
      if (!(await ctx.rateLimit("ip", ctx.clientIp ?? "unknown"))) {
        throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
      }
      const claimed = await claimSignInCode(ctx.d1, input.code, "cus_", ctx.now());
      if (claimed === null) {
        throw new Refusal(
          "invalid_code",
          "This sign-in link is used or expired; ask for a new one",
          401,
        );
      }
      const issued = await issueSession(
        ctx.d1,
        "customer",
        claimed.sellerId,
        claimed.subjectId,
        customerSessionMs,
        ctx.now(),
      );
      return { token: issued.token, expires_at: issued.expiresAt };
    },
  }),
  defineOp({
    name: "account.get",
    summary:
      "The signed-in customer's licenses for one brand: keys, sites, paid-until dates, renewal and available downloads.",
    scope: "customer",
    input: z.object({ brand: z.string().min(1).max(80) }),
    output: z.object({
      customer: z.object({ email: z.string(), name: z.string().nullable() }),
      licenses: z.array(accountLicenseOut),
    }),
    http: { method: "GET", path: "/v1/account" },
    handler: async (ctx, input) => {
      const brand = await brandOrRefuse(ctx, input.brand);
      const customer = await findCustomer(ctx, customerId(ctx));
      const rows = await ctx.db
        .select({
          license: licenses,
          plan: plans,
          product: { id: products.id, name: products.name },
        })
        .from(licenses)
        .innerJoin(plans, eq(plans.id, licenses.planId))
        .innerJoin(products, eq(products.id, licenses.productId))
        .where(
          and(
            eq(licenses.sellerId, ctx.auth.sellerId),
            eq(licenses.customerId, customer.id),
            eq(products.brandId, brand.id),
          ),
        )
        .orderBy(asc(licenses.createdAt), asc(licenses.id));
      const ids = rows.map((r) => r.license.id);
      const sites =
        ids.length === 0
          ? []
          : await ctx.db
              .select({
                id: activations.id,
                licenseId: activations.licenseId,
                productId: activations.productId,
                siteUrl: activations.siteUrl,
                kind: siteColumns.kind,
                firstSeenAt: activations.firstSeenAt,
                lastSeenAt: activations.lastSeenAt,
              })
              .from(activations)
              .where(
                and(
                  inArray(activations.licenseId, ids),
                  isNull(activations.deactivatedAt),
                  siteActivation,
                ),
              )
              .orderBy(asc(activations.firstSeenAt));
      const now = ctx.now();
      const bundleFiles = await bundleDownloadsFor(ctx, ctx.auth.sellerId, rows, now);
      const out = [];
      for (const { license, plan, product } of rows) {
        const state = {
          ...license,
          freeSites: 0,
          downloads: plan.downloads,
        };
        const status = stateOf(state, now);
        const [r, live, latest] = await Promise.all([
          renewability(ctx, license.id),
          liveSubscription(ctx, license.id),
          plan.kind === "single" && mayDownload(state, now)
            ? latestFor(ctx, license.productId, license.planId)
            : Promise.resolve(null),
        ]);
        out.push({
          id: license.id,
          key: license.key,
          product: { id: product.id, name: product.name },
          plan: { id: plan.id, name: plan.name, interval: plan.interval },
          status,
          paid_until: license.paidUntil,
          support_until: license.supportUntil,
          activation_limit: license.activationLimit,
          sites: sites
            .filter((s) => s.licenseId === license.id)
            .map((s) => ({
              id: s.id,
              product_id: s.productId,
              site_url: s.siteUrl,
              kind: s.kind,
              first_seen_at: s.firstSeenAt,
              last_seen_at: s.lastSeenAt,
            })),
          renewable: r.renewable,
          renew_blocked_by: r.reason === "edd_billing_unverified" ? null : r.reason,
          subscription: live
            ? {
                status: live.sub.status,
                cancel_at_period_end: live.sub.cancelAtPeriodEnd,
                current_period_end: live.sub.currentPeriodEnd,
                manageable: canManageSubscription(live),
              }
            : null,
          latest_version: latest?.asset ? (latest.release?.version ?? null) : null,
          bundle_downloads:
            plan.kind === "bundle"
              ? (bundleFiles.get(license.id) ?? []).map(({ file }) => file)
              : null,
        });
      }
      return { customer: { email: customer.email, name: customer.name }, licenses: out };
    },
  }),
  defineOp({
    name: "account.deactivateSite",
    summary: "Deactivate one of the signed-in customer's sites, freeing its slot.",
    scope: "customer",
    input: z.object({ activation: id("activation") }),
    output: z.object({ deactivated: z.boolean() }),
    http: { method: "POST", path: "/v1/account/activations/{activation}/deactivate" },
    handler: async (ctx, input) => {
      const [row] = await ctx.db
        .select({ id: activations.id })
        .from(activations)
        .innerJoin(licenses, eq(licenses.id, activations.licenseId))
        .innerJoin(products, eq(products.id, licenses.productId))
        .where(
          and(
            eq(activations.id, input.activation),
            siteActivation,
            eq(licenses.sellerId, ctx.auth.sellerId),
            eq(licenses.customerId, customerId(ctx)),
            ctx.auth.customerBrandId === undefined
              ? undefined
              : eq(products.brandId, ctx.auth.customerBrandId),
          ),
        )
        .limit(1);
      if (!row) throw new Refusal("not_found", "No such site", 404);
      const at = ctx.now().toISOString();
      await ctx.db
        .update(activations)
        .set({ deactivatedAt: at, updatedAt: at })
        .where(and(eq(activations.id, row.id), isNull(activations.deactivatedAt), siteActivation));
      return { deactivated: true };
    },
  }),
  defineOp({
    name: "account.downloadLink",
    summary:
      "A one-hour download link for the latest version the signed-in customer's license gets. Select an included product for a bundle.",
    scope: "customer",
    input: z.object({ license: id("license"), product: id("product").optional() }),
    output: z.object({ url: z.string(), version: z.string(), filename: z.string() }),
    http: { method: "POST", path: "/v1/account/licenses/{license}/download-link" },
    handler: async (ctx, input) => {
      const { license, plan } = await ownLicense(ctx, input.license);
      const now = ctx.now();
      if (!mayDownload({ ...license, freeSites: 0, downloads: plan.downloads }, now)) {
        throw new Refusal("not_allowed", "Downloads stopped when this license expired", 403);
      }
      const expiresAt = Math.floor(now.getTime() / 1000) + downloadLinkSeconds;
      if (input.product !== undefined) {
        const [download] = await bundleDownloads(ctx, license, plan, now, input.product);
        if (!download) throw new Refusal("not_found", "No release yet", 404);
        return {
          url: await downloadUrl(ctx, license.id, download.assetId, expiresAt),
          version: download.file.version,
          filename: download.file.filename,
        };
      }
      const latest = await latestFor(ctx, license.productId, license.planId);
      if (!latest.release || !latest.asset) throw new Refusal("not_found", "No release yet", 404);
      return {
        url: await downloadUrl(ctx, license.id, latest.asset.id, expiresAt),
        version: latest.release.version,
        filename: latest.asset.filename,
      };
    },
  }),
  defineOp({
    name: "account.renew",
    summary:
      "A checkout to renew the signed-in customer's license at its locked price. Refused while a subscription on it will charge again.",
    scope: "customer",
    input: z.object({ license: id("license") }),
    output: z.object({ url: z.string() }),
    http: { method: "POST", path: "/v1/account/licenses/{license}/renew" },
    handler: async (ctx, input) => {
      await ownLicense(ctx, input.license);
      const checkout = await createRenewalCheckout(ctx, input.license);
      return { url: checkout.url as string };
    },
  }),
  defineOp({
    name: "account.manageSubscription",
    summary: "A link to the provider's page where the customer manages the license's subscription.",
    scope: "customer",
    input: z.object({ license: id("license"), return_url: z.url().max(1000).optional() }),
    output: z.object({ url: z.string() }),
    http: { method: "POST", path: "/v1/account/licenses/{license}/manage" },
    handler: async (ctx, input) => {
      const { license } = await ownLicense(ctx, input.license);
      const live = await liveSubscription(ctx, input.license);
      if (!live || !canManageSubscription(live)) {
        throw new Refusal("not_found", "No subscription to manage", 404);
      }
      const [connection] = await ctx.db
        .select(connectionColumns)
        .from(connections)
        .where(
          and(
            eq(connections.sellerId, ctx.auth.sellerId),
            eq(connections.id, live.sub.connectionId),
          ),
        );
      if (!connection) throw new Refusal("not_found", "No subscription to manage", 404);
      if (connection.provider === "lemonsqueezy") {
        if (connection.state === "closed") {
          throw new Refusal("not_found", "No subscription to manage", 404);
        }
        const client = await lemonSqueezyFor(ctx, connection);
        const kind = live.sub.status === "past_due" ? "update_payment_method" : "customer_portal";
        return { url: await client.subscriptionUrl(live.sub.externalSubscriptionId, kind) };
      }
      const [account] = await ctx.db
        .select({ external: customerAccounts.externalCustomerId })
        .from(customerAccounts)
        .where(
          and(
            eq(customerAccounts.connectionId, live.sub.connectionId),
            eq(customerAccounts.customerId, customerId(ctx)),
          ),
        )
        .limit(1);
      if (!account) throw new Refusal("not_found", "No subscription to manage", 404);
      const [brand] = await ctx.db
        .select({ brands })
        .from(brands)
        .innerJoin(products, eq(products.brandId, brands.id))
        .where(eq(products.id, license.productId))
        .limit(1);
      const back =
        brand && input.return_url !== undefined
          ? await signInTarget(ctx, brand.brands, input.return_url)
          : null;
      const url = await customerPortalUrl(await polarFor(ctx, connection), account.external, back);
      return { url };
    },
  }),
  defineOp({
    name: "sessions.createEmbed",
    summary:
      "Issue an embed token for one customer (1 hour) for the account iframe. Call it from the seller's server and pass the token to the iframe; never put the secret key in a browser.",
    scope: "admin",
    input: z.object({ customer: id("customer") }),
    output: z.object({ token: z.string(), expires_at: z.string() }),
    http: { method: "POST", path: "/v1/customers/{customer}/sessions" },
    handler: async (ctx, input) => {
      const customer = await findCustomer(ctx, input.customer);
      const issued = await issueSession(
        ctx.d1,
        "embed",
        ctx.auth.sellerId,
        customer.id,
        embedTokenMs,
        ctx.now(),
      );
      return { token: issued.token, expires_at: issued.expiresAt };
    },
  }),
  defineOp({
    name: "emails.sendSignInLink",
    summary: "Email a customer a sign-in link to a brand's hosted account page.",
    scope: "admin",
    input: z.object({ customer: id("customer"), brand: z.string().min(1).max(80) }),
    output: z.object({ sent: z.literal(true) }),
    http: { method: "POST", path: "/v1/customers/{customer}/sign-in-link" },
    handler: async (ctx, input) => {
      const customer = await findCustomer(ctx, input.customer);
      const brand = await brandOrRefuse(ctx, input.brand);
      const target = await signInTarget(ctx, brand, undefined);
      const { token } = await issueSession(
        ctx.d1,
        "signin_code",
        ctx.auth.sellerId,
        customer.id,
        signInCodeMs,
        ctx.now(),
      );
      await queueLoginLink(
        ctx,
        {
          sellerId: ctx.auth.sellerId,
          customerId: customer.id,
          brandId: brand.id,
          to: customer.email,
          link: `${target}#ownkey_code=${token}`,
        },
        false,
      );
      return { sent: true as const };
    },
  }),
];

export const emailOut = z.object({
  id: z.string(),
  template: z.string(),
  to: z.string(),
  status: z.string(),
  error: z.string().nullable(),
  sent_at: z.string().nullable(),
  license_id: z.string().nullable(),
  attempts: z.int(),
  ...timestamps,
});

export function toEmail(row: typeof emails.$inferSelect): z.input<typeof emailOut> {
  return {
    id: row.id,
    template: row.template,
    to: row.to,
    status: row.status,
    error: row.error,
    sent_at: row.sentAt,
    license_id: row.licenseId,
    attempts: row.attempts,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}
