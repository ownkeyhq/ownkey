import { and, asc, desc, eq, getTableName, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { publicBrand, signInTarget } from "../account/brand";
import {
  bundleDownloadOut,
  bundleDownloads,
  bundleDownloadsFor,
  downloadUrl,
} from "../account/downloads";
import { purchaseSignInReference } from "../account/purchase";
import { archivedReceiptLink, hasArchivedReceipt } from "../account/receipt-archive";
import { browserAudienceParts } from "../auth/browser-sessions";
import {
  claimSignInCode,
  customerSessionMs,
  embedTokenMs,
  issueSession,
  signInCodeMs,
} from "../auth/sessions";
import { createRenewalCheckout, renewability, renewalPrice } from "../billing/checkouts";
import { eddLicenseBinding } from "../billing/import-bindings";
import {
  activations,
  brands,
  connectionColumns,
  connections,
  customers,
  type emailDeliveries,
  emailDeliveryStatuses,
  type emails,
  externalRefs,
  historicalPaddleAdjustments,
  licenses,
  payments,
  plans,
  products,
  refunds,
  subscriptions,
} from "../db/schema";
import { downloadLinkSeconds } from "../downloads/token";
import { sendLoginLink } from "../emails/service";
import { accessStateAt, fileDenial, fileStateAt, paymentGraceUntil } from "../licenses/access";
import { deviceLabel, siteActivation, siteColumns } from "../licenses/activations";
import { hiddenBuyerPlans } from "../licenses/key-visibility";
import { hasPaymentReceiptColumn } from "../licenses/ledger";
import { log } from "../log";
import { adapterFor, managePages, type ReceiptPayment } from "../providers/adapter";
import { importedPaddleOrder, paymentProvider } from "../providers/payment-provider";
import { receiptUrl } from "../providers/receipt-url";
import { buyerInstructions, buyerInstructionsOut } from "./buyer-instructions";
import type { OpContext } from "./context";
import { findCustomer } from "./customers";
import { defineOp, Refusal, testPurchaseRefusal } from "./registry";
import { accountReleases, latestFor, version } from "./releases";
import { id, timestamps, withProductFields } from "./shared";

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

const deviceOut = z.object({
  id: z.string(),
  label: z.string(),
  platform: z.string().nullable(),
  first_seen_at: z.string(),
  last_seen_at: z.string(),
});

const accountReleaseOut = z.object({
  version: z.string(),
  released_at: z.string(),
});

const accountPaymentOut = z.object({
  id: z.string(),
  paid_at: z.string(),
  kind: z.enum(payments.kind.enumValues),
  amount: z.int(),
  currency: z.string(),
  provider: z.string(),
  refunded_amount: z.int(),
  receipt: z.enum(["stored", "on_request"]).nullable(),
  receipt_url: receiptUrl.optional(),
});

const accountLicenseOut = z.object({
  id: z.string(),
  key: z.string(),
  product: z.object({
    id: z.string(),
    name: z.string(),
    logo_url: z.url().nullable(),
    ...buyerInstructionsOut,
  }),
  plan: z.object({
    id: z.string(),
    name: z.string(),
    interval: z.enum(["month", "year"]).nullable(),
    interval_count: z.int(),
  }),
  status: z.enum(["valid", "expired", "disabled"]),
  trial: z.literal(true).optional(),
  test_purchase: z
    .literal(true)
    .optional()
    .describe("release files are closed because a sandbox connection paid for this time"),
  paid_until: z.string().nullable().describe("null = lifetime"),
  payment_grace_until: z.iso.datetime().optional(),
  support_until: z.string().nullable(),
  activation_limit: z.int().nullable(),
  site_exemption: z.boolean(),

  sites: z.array(siteOut),
  devices: z.array(deviceOut),
  payments: z.array(accountPaymentOut),
  renewal_price: z.object({ amount: z.int(), currency: z.string() }).nullable(),
  disabled_reason: z.enum(["chargeback", "refund", "manual"]).nullable(),
  renewable: z.boolean(),
  renew_blocked_by: z
    .enum(["disabled", "lifetime", "subscription_active", "past_due", "subscription_paused"])
    .nullable(),
  subscription: z
    .object({
      status: z.enum(subscriptions.status.enumValues),
      provider: z.string(),
      amount: z.int().nullable(),
      currency: z.string().nullable(),
      cancel_at_period_end: z.boolean(),
      current_period_end: z.string().nullable(),
      manageable: z.boolean().describe("the provider offers a page to manage it"),
      manage_pages: z
        .array(z.enum(managePages))
        .describe(
          "provider pages account.manageSubscription opens, first is the default: portal, update_payment, cancel",
        ),
      renew_page: z
        .enum(managePages)
        .nullable()
        .describe(
          "the provider page that renews the license by resuming its paused subscription; the provider charges at once",
        ),
    })
    .nullable(),
  latest_release: accountReleaseOut.nullable(),
  latest_version: z.string().nullable().describe("the version a download gives, when allowed"),
  bundle_downloads: z
    .array(bundleDownloadOut)
    .nullable()
    .describe("eligible ZIPs included in a bundle plan"),
});

function brandNamed(ctx: OpContext, ref: string) {
  return and(eq(brands.sellerId, ctx.auth.sellerId), or(eq(brands.id, ref), eq(brands.slug, ref)));
}

async function brandOrRefuse(ctx: OpContext, ref: string): Promise<BrandRow> {
  const [row] = await ctx.db.select().from(brands).where(brandNamed(ctx, ref)).limit(1);
  if (!row) throw new Refusal("not_found", "No such brand", 404);
  return row;
}

function customerId(ctx: OpContext): string {
  if (!ctx.auth.customerId) throw new Refusal("forbidden", "Sign in first", 403);
  return ctx.auth.customerId;
}

/** One buyer must not use up the request limit the provider gives the seller. */
async function limitProviderRequests(ctx: OpContext) {
  if (!(await ctx.rateLimit("key", `account-provider:${customerId(ctx)}`))) {
    throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
  }
}

async function ownLicense(ctx: OpContext, licenseId: string, now = ctx.now()) {
  const [row] = await ctx.db
    .select({
      license: licenses,
      plan: plans,
      state: accessStateAt(now.toISOString()),
      fileState: fileStateAt(now.toISOString(), ctx),
    })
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

function managePagesOf(live: NonNullable<Awaited<ReturnType<typeof liveSubscription>>>) {
  return adapterFor(live).manage?.pages(live.sub, live) ?? [];
}

function renewPageOf(live: NonNullable<Awaited<ReturnType<typeof liveSubscription>>>) {
  const page = adapterFor(live).manage?.resumePage;
  return live.sub.status === "paused" && page && managePagesOf(live).includes(page) ? page : null;
}

const machineActivation = eq(activations.kind, "machine");

function legacyReceiptLink(payment: { url: string | null; state: string }) {
  return payment.state === "closed" ? undefined : receiptUrl.safeParse(payment.url).data;
}

function receiptOf(
  payment: ReceiptPayment & {
    url: string | null;
    provider: string;
    state: string;
    archived?: boolean;
  },
) {
  const adapter = adapterFor(payment);
  if (adapter.receiptArchive) {
    return payment.archived || legacyReceiptLink(payment)
      ? ({ kind: "on_request" } as const)
      : null;
  }
  const stored = receiptUrl.safeParse(payment.url);
  if (stored.success) return { kind: "stored", url: stored.data } as const;
  if (payment.state === "closed") return null;
  return adapter.receipt?.available(payment) ? ({ kind: "on_request" } as const) : null;
}

function customerPayments(
  ctx: OpContext,
  owner: string,
  licenseIds: string[],
  historyAvailable: boolean,
  receiptColumn: boolean,
) {
  const archived = historyAvailable
    ? sql`coalesce((SELECT sum(${historicalPaddleAdjustments.amount})
        FROM ${historicalPaddleAdjustments}
        WHERE ${historicalPaddleAdjustments.paymentId} = ${payments.id}
          AND ${historicalPaddleAdjustments.sellerId} = ${payments.sellerId}
          AND ${historicalPaddleAdjustments.currency} = ${payments.currency}), 0)`
    : sql`0`;
  return ctx.db
    .select({
      licenseId: payments.licenseId,
      id: payments.id,
      paid_at: payments.paidAt,
      kind: payments.kind,
      amount: payments.amount,
      currency: payments.currency,
      provider: paymentProvider,
      receiptData: {
        provider: connections.provider,
        url: receiptColumn ? payments.receiptUrl : sql<null>`NULL`,
        archived: hasArchivedReceipt(),
        state: connections.state,
        externalPaymentId: payments.externalPaymentId,
        externalSubscriptionId: payments.externalSubscriptionId,
      },
      refunded_amount: sql<number>`min(${payments.amount},
        coalesce((SELECT sum(${refunds.amount})
          FROM ${refunds}
          WHERE ${refunds.paymentId} = ${payments.id}
            AND ${refunds.sellerId} = ${payments.sellerId}
            AND ${refunds.currency} = ${payments.currency}), 0)
        + ${archived}
      )`.mapWith(Number),
    })
    .from(payments)
    .innerJoin(
      connections,
      and(eq(connections.id, payments.connectionId), eq(connections.sellerId, payments.sellerId)),
    )
    .leftJoin(externalRefs, importedPaddleOrder)
    .where(
      and(
        eq(payments.sellerId, ctx.auth.sellerId),
        eq(payments.customerId, owner),
        inArray(
          payments.licenseId,
          sql`(SELECT value FROM json_each(${JSON.stringify(licenseIds)}))`,
        ),
      ),
    )
    .orderBy(desc(payments.paidAt), desc(payments.id));
}

function requireDownload(
  { license, state, fileState, plan }: Awaited<ReturnType<typeof ownLicense>>,
  explicitVersion: boolean,
) {
  const denial = fileDenial({
    state,
    fileState,
    source: license.source,
    downloads: plan.downloads,
  });
  if (explicitVersion ? fileState === "valid" : denial === null) return;
  if (denial === "test_purchase" || state === "valid") throw testPurchaseRefusal();
  throw new Refusal("not_allowed", "Downloads stopped when this license expired", 403);
}

const accountInput = z.object({ brand: z.string().min(1).max(80) });
const accountOut = z.object({
  customer: z.object({ email: z.string(), name: z.string().nullable() }),
  licenses: z.array(accountLicenseOut),
});

async function ownedLicenses(ctx: OpContext, brand: string, now: Date) {
  const owner = customerId(ctx);
  const licensesRead = withProductFields((fields) =>
    ctx.db
      .select({
        license: licenses,
        plan: plans,
        state: accessStateAt(now.toISOString()),
        fileState: fileStateAt(now.toISOString(), ctx),
        graceUntil: paymentGraceUntil(now.toISOString()),
        eddBound: eddLicenseBinding(ctx.db, ctx.auth.sellerId),
        historyAvailable: sql<boolean>`exists (
          SELECT 1 FROM sqlite_master
          WHERE type = 'table' AND name = ${getTableName(historicalPaddleAdjustments)}
        )`.mapWith(Boolean),
        receiptColumn: sql<boolean>`exists (
          SELECT 1 FROM pragma_table_info('payments') WHERE name = 'receipt_url'
        )`.mapWith(Boolean),
        product: {
          id: products.id,
          name: products.name,
          ...fields,
        },
      })
      .from(licenses)
      .innerJoin(plans, eq(plans.id, licenses.planId))
      .innerJoin(products, eq(products.id, licenses.productId))
      .where(
        and(
          eq(licenses.sellerId, ctx.auth.sellerId),
          eq(licenses.customerId, owner),
          eq(products.sellerId, ctx.auth.sellerId),
          eq(
            products.brandId,
            ctx.db.select({ id: brands.id }).from(brands).where(brandNamed(ctx, brand)).limit(1),
          ),
        ),
      )
      .orderBy(asc(licenses.createdAt), asc(licenses.id)),
  );
  const [customer, rows] = await Promise.all([
    findCustomer(ctx, owner),
    licensesRead,
    brandOrRefuse(ctx, brand),
  ]);
  return { customer, rows };
}

async function accountOf(
  ctx: OpContext,
  { customer, rows }: Awaited<ReturnType<typeof ownedLicenses>>,
  now: Date,
): Promise<z.input<typeof accountOut>> {
  const buyer = { email: customer.email, name: customer.name };
  const [first] = rows;
  if (!first) return { customer: buyer, licenses: [] };

  const ids = rows.map(({ license }) => license.id);
  const active = and(
    inArray(activations.licenseId, sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`),
    isNull(activations.deactivatedAt),
  );
  const recordsRead = ctx.db.batch([
    ctx.db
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
      .where(and(active, siteActivation))
      .orderBy(asc(activations.firstSeenAt)),
    ctx.db
      .select({
        id: activations.id,
        licenseId: activations.licenseId,
        label: deviceLabel,
        first_seen_at: activations.firstSeenAt,
        last_seen_at: activations.lastSeenAt,
      })
      .from(activations)
      .where(and(active, machineActivation))
      .orderBy(asc(activations.firstSeenAt), asc(activations.id)),
    customerPayments(ctx, customer.id, ids, first.historyAvailable, first.receiptColumn),
  ]);
  const entriesRead = Promise.all(
    rows.map(async (row) => {
      const { license, plan, eddBound, state, fileState } = row;
      const denial = fileDenial({
        state,
        fileState,
        source: license.source,
        downloads: plan.downloads,
      });
      const terms = await Promise.all([
        renewability(ctx, license.id),
        liveSubscription(ctx, license.id),
        plan.kind === "single" && denial === null
          ? latestFor(ctx, license.productId, license.planId)
          : Promise.resolve(null),
        renewalPrice(ctx, license, plan, Boolean(eddBound)),
      ]);
      return { ...row, denial, terms };
    }),
  );
  const [[sites, devices, paymentHistory], bundleFiles, entries] = await Promise.all([
    recordsRead,
    bundleDownloadsFor(ctx, ctx.auth.sellerId, rows, now),
    entriesRead,
  ]);
  const out = [];
  for (const { license, plan, product, state, denial, graceUntil, terms } of entries) {
    const [r, live, latest, renewal] = terms;
    out.push({
      id: license.id,
      key: license.key,
      product: {
        id: product.id,
        name: product.name,
        logo_url: product.logoUrl,
        ...buyerInstructions(product),
      },
      plan: {
        id: plan.id,
        name: plan.name,
        interval: plan.interval,
        interval_count: plan.intervalCount,
      },
      status: state,
      ...(license.source === "trial" ? { trial: true as const } : {}),
      ...(denial === "test_purchase" ? { test_purchase: true as const } : {}),
      paid_until: license.paidUntil,
      ...(graceUntil === null ? {} : { payment_grace_until: graceUntil }),
      support_until: license.supportUntil,
      activation_limit: license.activationLimit,
      site_exemption: license.siteExemption,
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
      devices: devices
        .filter((device) => device.licenseId === license.id)
        .map(({ licenseId: _, ...device }) => ({
          ...device,
          platform: null,
        })),
      payments: paymentHistory
        .filter((payment) => payment.licenseId === license.id)
        .map(({ licenseId: _, receiptData, ...payment }) => {
          const receipt = receiptOf({ ...receiptData, kind: payment.kind });
          return {
            ...payment,
            receipt:
              receipt === null
                ? null
                : receipt.kind === "stored"
                  ? ("stored" as const)
                  : ("on_request" as const),
            ...(receipt?.kind === "stored" ? { receipt_url: receipt.url } : {}),
          };
        }),
      disabled_reason: license.disabledReason,
      renewal_price: renewal,
      renewable: r.renewable,
      renew_blocked_by: r.reason === "edd_billing_unverified" ? null : r.reason,
      subscription: live
        ? {
            status: live.sub.status,
            provider: live.provider,
            amount: live.sub.amount,
            currency: live.sub.currency,
            cancel_at_period_end: live.sub.cancelAtPeriodEnd,
            current_period_end: live.sub.currentPeriodEnd,
            manageable: managePagesOf(live).length > 0,
            manage_pages: [...managePagesOf(live)],
            renew_page: r.reason === "subscription_paused" ? renewPageOf(live) : null,
          }
        : null,
      latest_release:
        latest?.asset && latest.release
          ? { version: latest.release.version, released_at: latest.release.released_at }
          : null,
      latest_version: latest?.asset ? (latest.release?.version ?? null) : null,
      bundle_downloads:
        plan.kind === "bundle" ? (bundleFiles.get(license.id) ?? []).map(({ file }) => file) : null,
    });
  }
  return { customer: buyer, licenses: out };
}

export const accountOps = [
  defineOp({
    name: "account.requestSignIn",
    summary:
      "Email a customer a single-use sign-in link for a brand's account page. The link works once, for one hour, and carries its code in the URL fragment. The answer is the same whether the email is known or not.",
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
      await ctx.verifyBuyerSignIn?.(input.email);
      const audience = await ctx.signInAudience?.();
      const brand = await publicBrand(ctx, audience?.brandId ?? input.brand);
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
          audience === undefined ? undefined : browserAudienceParts(audience),
        );
        await sendLoginLink(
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
      })().catch((error: unknown) => {
        ctx.reportLinkFailure?.(error, "prepare");
        log("error", "sign-in link failed", { error });
      });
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
      "The signed-in customer's licenses for one brand: keys, sites, devices, payments, renewal and available downloads.",
    scope: "customer",
    input: accountInput,
    output: accountOut,
    http: { method: "GET", path: "/v1/account" },
    handler: async (ctx, input) => {
      const now = ctx.now();
      const owned = await ownedLicenses(ctx, input.brand, now);
      // This legacy response requires a string key and keeps existing paid purchases unchanged.
      const trials = owned.rows.filter(({ license }) => license.source === "trial");
      const hidden = await hiddenBuyerPlans(
        ctx.d1,
        trials.map(({ plan }) => plan.id),
      );
      for (const { license } of trials) {
        if (hidden.has(license.planId)) license.key = "";
      }
      return accountOf(ctx, owned, now);
    },
  }),
  defineOp({
    name: "account.getForBuyer",
    summary: "Read a signed-in buyer's account with product key visibility applied.",
    scope: "customer",
    input: accountInput,
    output: accountOut.extend({
      licenses: z.array(
        accountLicenseOut.extend({ key: z.string().optional(), key_visible: z.boolean() }),
      ),
    }),
    http: { method: "GET", path: "/app/account/{brand}/view" },
    handler: async (ctx, input) => {
      const now = ctx.now();
      const owned = await ownedLicenses(ctx, input.brand, now);
      const [account, hidden] = await Promise.all([
        accountOf(ctx, owned, now),
        hiddenBuyerPlans(
          ctx.d1,
          owned.rows.map(({ plan }) => plan.id),
        ),
      ]);
      return {
        ...account,
        licenses: account.licenses.map(({ key, product, ...license }) => {
          const visible = !hidden.has(license.plan.id);
          return {
            ...license,
            key_visible: visible,
            ...(visible ? { key } : {}),
            product: visible
              ? product
              : { ...product, activate_instructions: null, activate_html: null },
          };
        }),
      };
    },
  }),
  defineOp({
    name: "account.receiptLink",
    summary: "Get a receipt link for a payment belonging to the signed-in customer.",
    scope: "customer",
    input: z.object({ payment: id("payment") }),
    output: z.object({ url: z.url({ protocol: /^https?$/ }) }),
    http: { method: "POST", path: "/v1/account/payments/{payment}/receipt-link" },
    handler: async (ctx, input) => {
      const owner = customerId(ctx);
      const receiptColumn = await hasPaymentReceiptColumn(ctx.d1);
      const [row] = await ctx.db
        .select({
          url: receiptColumn ? payments.receiptUrl : sql<null>`NULL`,
          kind: payments.kind,
          externalPaymentId: payments.externalPaymentId,
          externalSubscriptionId: payments.externalSubscriptionId,
          connection: connectionColumns,
        })
        .from(payments)
        .innerJoin(
          licenses,
          and(
            eq(licenses.id, payments.licenseId),
            eq(licenses.sellerId, payments.sellerId),
            eq(licenses.customerId, owner),
          ),
        )
        .innerJoin(products, eq(products.id, licenses.productId))
        .innerJoin(
          connections,
          and(
            eq(connections.id, payments.connectionId),
            eq(connections.sellerId, payments.sellerId),
          ),
        )
        .where(
          and(
            eq(payments.id, input.payment),
            eq(payments.sellerId, ctx.auth.sellerId),
            eq(payments.customerId, owner),
            ctx.auth.customerBrandId === undefined
              ? undefined
              : eq(products.brandId, ctx.auth.customerBrandId),
          ),
        )
        .limit(1);
      const unavailable = () =>
        new Refusal("not_found", "No receipt is available for this payment", 404);
      if (!row) throw unavailable();
      const adapter = adapterFor(row.connection);
      if (adapter.receiptArchive) {
        const legacy = legacyReceiptLink({ url: row.url, state: row.connection.state });
        const archived = await archivedReceiptLink(ctx, input.payment).catch((error: unknown) => {
          if (!legacy) throw error;
          return null;
        });
        if (archived) return archived;
        if (legacy) return { url: legacy };
        throw unavailable();
      }
      const receipt = receiptOf({ ...row, ...row.connection });
      if (receipt === null) throw unavailable();
      if (receipt.kind === "stored") return { url: receipt.url };
      const fetchReceipt = adapter.receipt?.fetch;
      if (!fetchReceipt) throw unavailable();
      await limitProviderRequests(ctx);
      return fetchReceipt(ctx, row.connection, row);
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
    name: "account.deactivateDevice",
    summary: "Deactivate one of the signed-in customer's devices, freeing its slot.",
    scope: "customer",
    input: z.object({ activation: id("activation") }),
    output: z.object({ deactivated: z.boolean() }),
    http: { method: "POST", path: "/v1/account/devices/{activation}/deactivate" },
    handler: async (ctx, input) => {
      const owned = ctx.db
        .select({ id: licenses.id })
        .from(licenses)
        .innerJoin(products, eq(products.id, licenses.productId))
        .where(
          and(
            eq(licenses.sellerId, ctx.auth.sellerId),
            eq(licenses.customerId, customerId(ctx)),
            ctx.auth.customerBrandId === undefined
              ? undefined
              : eq(products.brandId, ctx.auth.customerBrandId),
          ),
        );
      const at = ctx.now().toISOString();
      const [row] = await ctx.db
        .update(activations)
        .set({
          deactivatedAt: sql`coalesce(${activations.deactivatedAt}, ${at})`,
          updatedAt: sql`case when ${activations.deactivatedAt} is null then ${at} else ${activations.updatedAt} end`,
        })
        .where(
          and(
            eq(activations.id, input.activation),
            machineActivation,
            inArray(activations.licenseId, owned),
          ),
        )
        .returning({ id: activations.id });
      if (!row) throw new Refusal("not_found", "No such device", 404);
      return { deactivated: true };
    },
  }),
  defineOp({
    name: "account.releases",
    summary: "List the stable, downloadable releases of the signed-in customer's licensed product.",
    scope: "customer",
    input: z.object({ license: id("license") }),
    output: z.object({
      releases: z.array(accountReleaseOut.extend({ notes_summary: z.string().nullable() })),
    }),
    http: { method: "GET", path: "/v1/account/licenses/{license}/releases" },
    handler: async (ctx, input) => {
      const purchase = await ownLicense(ctx, input.license);
      requireDownload(purchase, true);
      const { license, plan } = purchase;
      if (plan.kind === "bundle") return { releases: [] };
      return {
        releases: (await accountReleases(ctx, license.productId, license.planId)).map(
          ({ release }) => ({
            version: release.version,
            released_at: release.released_at,
            notes_summary: release.notes?.split(/\r?\n/, 1)[0]?.trim() || null,
          }),
        ),
      };
    },
  }),
  defineOp({
    name: "account.downloadLink",
    summary:
      "A one-hour download link for the selected or latest version the signed-in customer's license gets. Select an included product for a bundle.",
    scope: "customer",
    input: z.object({
      license: id("license"),
      product: id("product").optional(),
      version: version.optional(),
    }),
    output: z.object({ url: z.string(), version: z.string(), filename: z.string() }),
    http: { method: "POST", path: "/v1/account/licenses/{license}/download-link" },
    handler: async (ctx, input) => {
      const now = ctx.now();
      const purchase = await ownLicense(ctx, input.license, now);
      requireDownload(purchase, input.version !== undefined);
      const { license, plan } = purchase;
      const expiresAt = Math.floor(now.getTime() / 1000) + downloadLinkSeconds;
      if (input.version !== undefined) {
        if (plan.kind === "bundle" || input.product !== undefined) {
          throw new Refusal(
            "invalid_input",
            "Select a version only for a single-product license",
            400,
          );
        }
        const [selected] = await accountReleases(
          ctx,
          license.productId,
          license.planId,
          input.version,
        );
        if (!selected) throw new Refusal("not_found", "No release yet", 404);
        return {
          url: await downloadUrl(ctx, license.id, selected.asset.id, expiresAt),
          version: selected.release.version,
          filename: selected.asset.filename,
        };
      }
      if (input.product !== undefined) {
        const [download] = await bundleDownloads(ctx, purchase, now, input.product);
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
    input: z.object({
      license: id("license"),
      return_url: z.url().max(1000).optional(),
      page: z
        .enum(managePages)
        .optional()
        .describe("one of the subscription's manage_pages; the first one when absent"),
    }),
    output: z.object({ url: z.string() }),
    http: { method: "POST", path: "/v1/account/licenses/{license}/manage" },
    handler: async (ctx, input) => {
      const { license } = await ownLicense(ctx, input.license);
      const live = await liveSubscription(ctx, input.license);
      const pages = live ? managePagesOf(live) : [];
      const page = input.page ?? pages[0];
      if (!live || page === undefined || !pages.includes(page)) {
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
      const manage = adapterFor(connection).manage;
      if (!manage) throw new Refusal("not_found", "No subscription to manage", 404);
      const returnUrl = async () => {
        const [brand] = await ctx.db
          .select({ brands })
          .from(brands)
          .innerJoin(products, eq(products.brandId, brands.id))
          .where(eq(products.id, license.productId))
          .limit(1);
        return brand && input.return_url !== undefined
          ? await signInTarget(ctx, brand.brands, input.return_url)
          : null;
      };
      await limitProviderRequests(ctx);
      const url = await manage.link(ctx, connection, {
        sub: live.sub,
        page,
        customerId: customerId(ctx),
        returnUrl,
      });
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
      const sent = await sendLoginLink(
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
      if (!sent) {
        throw new Refusal(
          "rate_limited",
          "Your sign-in links for today are used up. Send more tomorrow, or let the customer request one on the account page.",
          429,
        );
      }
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
  delivery_status: z
    .enum(emailDeliveryStatuses)
    .nullable()
    .describe("What happened after sending. Null until the provider reports it."),
  delivered_at: z
    .string()
    .nullable()
    .describe("When the recipient's mail server first accepted the email."),
  delivery_error: z
    .string()
    .nullable()
    .describe("Why the email was last delayed or not delivered, without addresses."),
  license_id: z.string().nullable(),
  attempts: z.int(),
  ...timestamps,
});

export function toEmail(
  row: typeof emails.$inferSelect,
  delivery: typeof emailDeliveries.$inferSelect | null = null,
): z.input<typeof emailOut> {
  return {
    id: row.id,
    template: row.template,
    to: row.to,
    status: row.status,
    error: row.error,
    sent_at: row.sentAt,
    delivery_status: delivery?.status ?? null,
    delivered_at: delivery?.deliveredAt ?? null,
    delivery_error: delivery?.error ?? null,
    license_id: row.licenseId,
    attempts: row.attempts,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}
