import { and, asc, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { automationSuspended } from "../automation/commands";
import { type Renewability, renewability } from "../billing/checkouts";
import { hasTable } from "../db/migrated";
import {
  activations,
  customers,
  licensePeriods,
  licenses,
  migratedLicenseTable,
  plans,
  products,
  subscriptions,
} from "../db/schema";
import { newId } from "../ids";
import { accessStateAt, normalizeKey, pastDueAt, paymentGraceUntil } from "../licenses/access";
import { type SiteActivationRow, siteActivation, siteColumns } from "../licenses/activations";
import { addIntervalSql } from "../licenses/dates";
import { disabledSince, historyTotal, licenseHistory } from "../licenses/history";
import { buyerKeyVisible, hiddenBuyerPlans } from "../licenses/key-visibility";
import { settle, statement } from "../licenses/ledger";
import { keepsOffSpans, withOffSpan } from "../licenses/off-spans";
import { dashboardUrls } from "../providers/dashboard-links";
import type { OpContext } from "./context";
import { containsText, customerQuery, customerSearchTerms } from "./customer-summary";
import { findCustomer } from "./customers";
import { defineOp, Refusal } from "./registry";
import { chunks, currency, id, isoTime, money, nowIso, timestamps } from "./shared";

const interval = z.enum(["month", "year"]);

const licenseOut = z.object({
  id: z.string(),
  key: z.string(),
  key_visible: z.boolean().optional(),
  product_id: z.string(),
  plan_id: z.string(),
  customer_id: z.string(),
  paid_until: z.string().nullable().describe("null = lifetime"),
  support_until: z.string().nullable(),
  disabled_at: z.string().nullable(),
  disabled_reason: z.enum(["chargeback", "refund", "manual"]).nullable(),
  activation_limit: z.int().nullable().describe("null = unlimited"),
  free_sites: z.int().nullable().describe("null = the plan's free_sites"),
  site_exemption: z.boolean(),
  locked_renewal_amount: z.int().nullable(),
  locked_renewal_currency: z.string().nullable(),
  source: z.string(),
  external_license_id: z.string().nullable(),
  ...timestamps,
});

const periodOut = z.object({
  id: z.string(),
  payment_id: z.string().nullable().describe("null = a manual or imported period"),
  starts_at: z.string(),
  ends_at: z.string().nullable().describe("null = lifetime"),
  interval: interval.nullable(),
  interval_count: z.int().nullable(),
  voided_at: z.string().nullable(),
  origin: z
    .enum(["payment", "manual", "edd_import", "lemonsqueezy_import"])
    .describe("What created the period: an import, a recorded payment, or a person"),
  ...timestamps,
});

const importOrigins: Record<string, "edd_import" | "lemonsqueezy_import"> = {
  edd: "edd_import",
  lemonsqueezy: "lemonsqueezy_import",
};

const activationOut = z.object({
  id: z.string(),
  product_id: z.string(),
  instance_id: z.string(),
  site_url: z.string(),
  site_url_normalized: z.string(),
  kind: z.enum(["production", "staging", "local"]),
  reported_environment: z.string().nullable(),
  first_seen_at: z.string(),
  last_seen_at: z.string(),
  deactivated_at: z.string().nullable(),
  ...timestamps,
});

const subscriptionOut = z.object({
  id: z.string(),
  connection_id: z.string(),
  external_subscription_id: z.string(),
  dashboard_url: z.string().nullable(),
  status: z.enum(subscriptions.status.enumValues),
  cancel_at_period_end: z.boolean(),
  amount: z.int().nullable(),
  currency: z.string().nullable(),
  current_period_end: z.string().nullable(),
  payment_method: z.string().nullable(),
  provider_updated_at: z.string().nullable(),
  ...timestamps,
});

const licenseState = z.enum(["valid", "expiring", "past_due", "expired", "disabled"]);
const licenseDetailOut = licenseOut.extend({
  state: licenseState,
  payment_grace_until: z.iso.datetime().optional(),
  periods: z.array(periodOut),
  activations: z.array(activationOut),
  subscriptions: z.array(subscriptionOut),
  renewal: z.object({
    renewable: z.boolean(),
    reason: z
      .enum([
        "disabled",
        "lifetime",
        "subscription_active",
        "subscription_paused",
        "past_due",
        "edd_billing_unverified",
      ] satisfies Exclude<Renewability["reason"], null>[])
      .nullable(),
  }),
});

const licenseListOut = z.object({
  licenses: z.array(
    licenseOut.extend({
      state: licenseState,
      customer_email: z.string(),
      customer_name: z.string().nullable(),
      product_name: z.string(),
      plan_name: z.string(),
    }),
  ),
  counts: z.object({
    valid: z.int(),
    expiring: z.int(),
    past_due: z.int(),
    disabled: z.int(),
  }),
});

type LicenseRow = typeof licenses.$inferSelect;

export function licenseStateAt(now: string) {
  const expiringUntil = new Date(Date.parse(now) + 30 * 86_400_000).toISOString();
  return sql<z.output<typeof licenseState>>`CASE
    WHEN ${licenses.disabledAt} IS NOT NULL THEN 'disabled'
    WHEN ${pastDueAt(now)} THEN 'past_due'
    WHEN ${accessStateAt(now)} = 'expired' THEN 'expired'
    WHEN ${licenses.paidUntil} > ${now} AND ${licenses.paidUntil} <= ${expiringUntil} THEN 'expiring'
    ELSE 'valid'
  END`;
}

function toLicense(row: LicenseRow, keyVisible?: boolean): z.input<typeof licenseOut> {
  return {
    id: row.id,
    key: row.key,
    ...(keyVisible === undefined ? {} : { key_visible: keyVisible }),
    product_id: row.productId,
    plan_id: row.planId,
    customer_id: row.customerId,
    paid_until: row.paidUntil,
    support_until: row.supportUntil,
    disabled_at: row.disabledAt,
    disabled_reason: row.disabledReason,
    activation_limit: row.activationLimit,
    free_sites: row.freeSites,
    site_exemption: row.siteExemption,
    locked_renewal_amount: row.lockedRenewalAmount,
    locked_renewal_currency: row.lockedRenewalCurrency,
    source: row.source,
    external_license_id: row.externalLicenseId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function toActivation(row: SiteActivationRow): z.input<typeof activationOut> {
  return {
    id: row.id,
    product_id: row.productId,
    instance_id: row.instanceId,
    site_url: row.siteUrl,
    site_url_normalized: row.siteUrlNormalized,
    kind: row.kind,
    reported_environment: row.reportedEnvironment,
    first_seen_at: row.firstSeenAt,
    last_seen_at: row.lastSeenAt,
    deactivated_at: row.deactivatedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

async function findLicense(ctx: OpContext, licenseId: string): Promise<LicenseRow> {
  const [row] = await ctx.db
    .select()
    .from(licenses)
    .where(and(eq(licenses.sellerId, ctx.auth.sellerId), eq(licenses.id, licenseId)))
    .limit(1);
  if (!row) throw new Refusal("not_found", `No license "${licenseId}"`, 404);
  return row;
}

async function activationsOf(ctx: OpContext, licenseId: string) {
  const rows = await ctx.db
    .select(siteColumns)
    .from(activations)
    .where(
      and(
        eq(activations.sellerId, ctx.auth.sellerId),
        eq(activations.licenseId, licenseId),
        siteActivation,
      ),
    )
    .orderBy(asc(activations.firstSeenAt), asc(activations.id));
  return rows.map(toActivation);
}

async function licenseDetail(
  ctx: OpContext,
  licenseId: string,
): Promise<z.input<typeof licenseDetailOut>> {
  const now = nowIso(ctx);
  const [{ row, state, graceUntil, keyVisible }, periodRows, activationRows, subs, renewal] =
    await Promise.all([
      ctx.db
        .select({ row: licenses, state: licenseStateAt(now), graceUntil: paymentGraceUntil(now) })
        .from(licenses)
        .where(and(eq(licenses.sellerId, ctx.auth.sellerId), eq(licenses.id, licenseId)))
        .limit(1)
        .then(async ([found]) => {
          if (!found) throw new Refusal("not_found", `No license "${licenseId}"`, 404);
          const keyVisible = ctx.includeKeyVisibility
            ? await buyerKeyVisible(ctx.d1, found.row.planId)
            : undefined;
          return { ...found, keyVisible };
        }),
      ctx.db
        .select({
          id: licensePeriods.id,
          paymentId: licensePeriods.paymentId,
          startsAt: licensePeriods.startsAt,
          endsAt: licensePeriods.endsAt,
          interval: licensePeriods.interval,
          intervalCount: licensePeriods.intervalCount,
          voidedAt: licensePeriods.voidedAt,
          createdAt: licensePeriods.createdAt,
          updatedAt: licensePeriods.updatedAt,
        })
        .from(licensePeriods)
        .where(
          and(
            eq(licensePeriods.sellerId, ctx.auth.sellerId),
            eq(licensePeriods.licenseId, licenseId),
          ),
        )
        .orderBy(asc(licensePeriods.startsAt), asc(licensePeriods.id)),
      activationsOf(ctx, licenseId),
      ctx.db
        .select()
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.sellerId, ctx.auth.sellerId),
            eq(subscriptions.licenseId, licenseId),
          ),
        )
        .orderBy(asc(subscriptions.createdAt), asc(subscriptions.id))
        .then(async (rows) => ({
          rows,
          dashboardUrl: await dashboardUrls(
            ctx,
            rows.map((s) => s.connectionId),
          ),
        })),
      renewability(ctx, licenseId),
    ]);
  const importedPeriod = `per_${row.id.slice(4)}`;
  return {
    ...toLicense(row, keyVisible),
    state,
    ...(graceUntil === null ? {} : { payment_grace_until: graceUntil }),
    periods: periodRows.map((p) => ({
      id: p.id,
      payment_id: p.paymentId,
      starts_at: p.startsAt,
      ends_at: p.endsAt,
      interval: p.interval,
      interval_count: p.intervalCount,
      voided_at: p.voidedAt,
      origin:
        (p.id === importedPeriod && importOrigins[row.source]) ||
        (p.paymentId ? "payment" : "manual"),
      created_at: p.createdAt,
      updated_at: p.updatedAt,
    })),
    activations: activationRows,
    renewal,
    subscriptions: subs.rows.map((s) => ({
      id: s.id,
      connection_id: s.connectionId,
      external_subscription_id: s.externalSubscriptionId,
      dashboard_url: subs.dashboardUrl("subscription", s.connectionId, s.externalSubscriptionId),
      status: s.status,
      cancel_at_period_end: s.cancelAtPeriodEnd,
      amount: s.amount,
      currency: s.currency,
      current_period_end: s.currentPeriodEnd,
      payment_method: s.paymentMethod,
      provider_updated_at: s.providerUpdatedAt,
      created_at: s.createdAt,
      updated_at: s.updatedAt,
    })),
  };
}

const migratedLicenses = migratedLicenseTable();

async function updateLicense(
  ctx: OpContext,
  licenseId: string,
  set: SQLiteUpdateSetSource<typeof migratedLicenses>,
  only?: SQL,
) {
  const row = await findLicense(ctx, licenseId);
  if (row.source === "trial" && set.lockedRenewalAmount !== undefined) {
    throw new Refusal("conflict", "Trials have no renewal price", 409);
  }
  await ctx.db
    .update(migratedLicenses)
    .set({ ...set, updatedAt: nowIso(ctx) })
    .where(and(eq(licenses.id, row.id), only));
  const saved = await findLicense(ctx, row.id);
  return toLicense(
    saved,
    ctx.includeKeyVisibility ? await buyerKeyVisible(ctx.d1, saved.planId) : undefined,
  );
}

const licenseInput = z.object({ license: id("license") });

const licenseListInput = z.object({
  status: licenseState.optional(),
  product: id("product").optional(),
  brand: id("brand").optional(),
  before: id("license").optional(),
  limit: z.int().min(1).max(200).default(50),
  q: customerQuery.optional(),
  products: z.array(id("product")).max(50).optional(),
  statuses: z.array(licenseState).max(licenseState.options.length).optional(),
  sort: z.enum(["newest", "oldest", "expires", "sites"]).optional(),
  before_sites: z
    .int()
    .min(0)
    .optional()
    .describe("The production site count `before` had on the previous page, for the sites sort"),
});

const siteCounts = z.object({ production: z.int(), staging: z.int(), local: z.int() });
const dashboardLicenseListOut = licenseListOut.extend({
  licenses: z.array(
    licenseListOut.shape.licenses.element.extend({
      product_logo_url: z.string().nullable(),
      sites: siteCounts,
    }),
  ),
  query_has_key_match: z.boolean(),
});

function activeSites(license: SQL, kind: "production" | "staging" | "local") {
  return sql<number>`(SELECT count(*) FROM ${activations}
    WHERE ${activations.licenseId} = ${license} AND ${activations.kind} = ${kind}
      AND ${activations.deactivatedAt} IS NULL)`;
}

async function listLicenses(ctx: OpContext, input: z.output<typeof licenseListInput>) {
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const sort = input.sort ?? "newest";
  const expiration = sql`coalesce(${licenses.paidUntil}, '9999-12-31')`;
  const productionSites = activeSites(sql`${licenses.id}`, "production");
  const cursor =
    sort === "sites"
      ? sql`(${productionSites}, ${licenses.createdAt}, ${licenses.id}) < (SELECT ${input.before_sites ?? activeSites(sql`l.id`, "production")}, l.created_at, l.id FROM licenses l WHERE l.seller_id = ${sellerId} AND l.id = ${input.before}) AND ${licenses.id} <> ${input.before}`
      : sort === "expires"
        ? sql`(${expiration}, ${licenses.id}) > (SELECT coalesce(l.paid_until, '9999-12-31'), l.id FROM licenses l WHERE l.seller_id = ${sellerId} AND l.id = ${input.before})`
        : sort === "oldest"
          ? sql`(${licenses.createdAt}, ${licenses.id}) > (SELECT l.created_at, l.id FROM licenses l WHERE l.seller_id = ${sellerId} AND l.id = ${input.before})`
          : sql`(${licenses.createdAt}, ${licenses.id}) < (SELECT l.created_at, l.id FROM licenses l WHERE l.seller_id = ${sellerId} AND l.id = ${input.before})`;
  const ordering =
    sort === "sites"
      ? [desc(productionSites), desc(licenses.createdAt), desc(licenses.id)]
      : sort === "expires"
        ? [asc(expiration), asc(licenses.id)]
        : sort === "oldest"
          ? [asc(licenses.createdAt), asc(licenses.id)]
          : [desc(licenses.createdAt), desc(licenses.id)];
  const now = nowIso(ctx);
  const state = licenseStateAt(now);
  const validatesNow = eq(accessStateAt(now), "valid");
  const productIds = [...(input.product ? [input.product] : []), ...(input.products ?? [])];
  const catalog = and(
    eq(licenses.sellerId, sellerId),
    productIds.length ? inArray(licenses.productId, productIds) : undefined,
    input.brand === undefined ? undefined : eq(products.brandId, input.brand),
  );
  const statuses = [...(input.status ? [input.status] : []), ...(input.statuses ?? [])];
  const otherStatuses = statuses.filter((value) => value !== "valid");
  const status = statuses.length
    ? or(
        statuses.includes("valid") ? validatesNow : undefined,
        otherStatuses.length ? inArray(state, otherStatuses) : undefined,
      )
    : undefined;
  const terms = input.q === undefined ? undefined : customerSearchTerms(input.q);
  const search =
    terms &&
    or(
      terms.email,
      terms.name,
      terms.normalizedKey.length >= 3
        ? containsText(licenses.keyNormalized, terms.normalizedKey)
        : undefined,
    );
  const [[counts], rows] = await db.batch([
    db
      .select({
        valid: sql<number>`count(*) FILTER (WHERE ${validatesNow})`,
        expiring: sql<number>`count(*) FILTER (WHERE ${state} = 'expiring')`,
        past_due: sql<number>`count(*) FILTER (WHERE ${state} = 'past_due')`,
        disabled: sql<number>`count(*) FILTER (WHERE ${state} = 'disabled')`,
      })
      .from(licenses)
      .innerJoin(
        products,
        and(eq(products.id, licenses.productId), eq(products.sellerId, licenses.sellerId)),
      )
      .where(catalog),
    db
      .select({
        license: licenses,
        state,
        sortedSites: sort === "sites" ? productionSites : sql<null>`NULL`,
        customer_email: sql<string>`${customers.email}`.as("customer_email"),
        customer_name: sql<string | null>`${customers.name}`.as("customer_name"),
        product_name: sql<string>`${products.name}`.as("product_name"),
        plan_name: sql<string>`${plans.name}`.as("plan_name"),
      })
      .from(licenses)
      .innerJoin(
        products,
        and(eq(products.id, licenses.productId), eq(products.sellerId, licenses.sellerId)),
      )
      .innerJoin(plans, and(eq(plans.id, licenses.planId), eq(plans.sellerId, licenses.sellerId)))
      .innerJoin(
        customers,
        and(eq(customers.id, licenses.customerId), eq(customers.sellerId, licenses.sellerId)),
      )
      .where(and(catalog, status, search, input.before === undefined ? undefined : cursor))
      .orderBy(...ordering)
      .limit(input.limit),
  ]);
  return { rows, counts: counts ?? { valid: 0, expiring: 0, past_due: 0, disabled: 0 } };
}

type ListedLicense = Awaited<ReturnType<typeof listLicenses>>["rows"][number];

async function listedLicenses(ctx: OpContext, rows: ListedLicense[]) {
  const hidden = ctx.includeKeyVisibility
    ? await hiddenBuyerPlans(
        ctx.d1,
        rows.map(({ license }) => license.planId),
      )
    : null;
  return rows.map(({ license, sortedSites: _sortedSites, ...details }) => ({
    ...toLicense(license, hidden === null ? undefined : !hidden.has(license.planId)),
    ...details,
  }));
}

async function listDashboardLicenses(ctx: OpContext, input: z.output<typeof licenseListInput>) {
  const key = input.q === undefined ? "" : normalizeKey(input.q);
  const [list, keyMatch] = await Promise.all([
    listLicenses(ctx, input),
    key.length >= 3 && input.before === undefined
      ? ctx.db
          .select({ id: licenses.id })
          .from(licenses)
          .innerJoin(
            products,
            and(eq(products.id, licenses.productId), eq(products.sellerId, licenses.sellerId)),
          )
          .where(
            and(
              eq(licenses.sellerId, ctx.auth.sellerId),
              input.brand === undefined ? undefined : eq(products.brandId, input.brand),
              containsText(licenses.keyNormalized, key),
            ),
          )
          .limit(1)
      : [],
  ]);
  const ids = list.rows.map(({ license }) => license.id);
  const productIds = [...new Set(list.rows.map(({ license }) => license.productId))];
  const [listed, sites, logos] = await Promise.all([
    listedLicenses(ctx, list.rows),
    Promise.all(
      chunks(ids, 1).map((page) =>
        ctx.db
          .select({
            license: activations.licenseId,
            kind: activations.kind,
            count: sql<number>`count(*)`,
          })
          .from(activations)
          .where(
            and(
              eq(activations.sellerId, ctx.auth.sellerId),
              inArray(activations.licenseId, page),
              siteActivation,
              isNull(activations.deactivatedAt),
            ),
          )
          .groupBy(activations.licenseId, activations.kind),
      ),
    ).then((pages) => pages.flat()),
    Promise.all(
      chunks(productIds, 1).map((page) =>
        ctx.db
          .select({ id: products.id, logo: products.logoUrl })
          .from(products)
          .where(and(eq(products.sellerId, ctx.auth.sellerId), inArray(products.id, page))),
      ),
    ).then((pages) => pages.flat()),
  ]);
  const logoOf = new Map(logos.map(({ id, logo }) => [id, logo]));
  const sortedSites = new Map(list.rows.map((row) => [row.license.id, row.sortedSites]));
  const sitesOf = new Map(ids.map((id) => [id, { production: 0, staging: 0, local: 0 }]));
  for (const { license, kind, count } of sites) {
    const counts = sitesOf.get(license);
    if (counts && kind !== "machine") counts[kind] = count;
  }
  return {
    counts: list.counts,
    licenses: listed.map((license) => {
      const sites = sitesOf.get(license.id) ?? { production: 0, staging: 0, local: 0 };
      const sorted = sortedSites.get(license.id);
      return {
        ...license,
        product_logo_url: logoOf.get(license.product_id) ?? null,
        sites: sorted == null ? sites : { ...sites, production: sorted },
      };
    }),
    query_has_key_match: keyMatch.length > 0,
  };
}

const statusHistoryInput = z.object({
  brand: id("brand").optional(),
  products: z.array(id("product")).min(1).max(50).optional(),
});
const statusHistoryOutput = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  daily: z.array(
    z.object({ date: z.iso.date(), valid: z.int(), expiring: z.int(), disabled: z.int() }),
  ),
});

async function statusHistory(
  ctx: OpContext,
  { brand, products: productIds }: z.output<typeof statusHistoryInput>,
): Promise<z.output<typeof statusHistoryOutput>> {
  const now = nowIso(ctx);
  const sellerId = ctx.auth.sellerId;
  const to = now.slice(0, 10);
  const from = new Date(Date.parse(to) - 29 * 86_400_000).toISOString().slice(0, 10);
  const [history, current] = await Promise.all([
    licenseHistory(
      ctx,
      { sellerId, brand, products: productIds, from, to, now },
      { series: ["valid", "expiring", "disabled"], pastDue: pastDueAt(now) },
    ),
    ctx.db
      .select({ valid: sql<number>`count(*)` })
      .from(licenses)
      .innerJoin(
        products,
        and(eq(products.id, licenses.productId), eq(products.sellerId, licenses.sellerId)),
      )
      .where(
        and(
          eq(licenses.sellerId, sellerId),
          brand === undefined ? undefined : eq(products.brandId, brand),
          productIds?.length ? inArray(licenses.productId, productIds) : undefined,
          eq(accessStateAt(now), "valid"),
        ),
      )
      .get(),
  ]);
  const [valid, expiring, disabled] = (["valid", "expiring", "disabled"] as const).map((series) =>
    historyTotal(history, series),
  );
  return {
    from,
    to,
    daily: history.days.map((date, index) => ({
      date,
      valid: (date === to ? current?.valid : valid?.[index]) ?? 0,
      expiring: expiring?.[index] ?? 0,
      disabled: disabled?.[index] ?? 0,
    })),
  };
}

export const dashboardLicenseOps = [
  defineOp({
    name: "licenses.statusHistory",
    summary:
      "Count the seller's valid, expiring and disabled licenses on each of the last 30 days.",
    scope: "read",
    input: statusHistoryInput,
    output: statusHistoryOutput,
    http: { method: "POST", path: "/app/ops/licenses.statusHistory" },
    handler: statusHistory,
  }),
  defineOp({
    name: "licenses.listForDashboard",
    summary:
      "List licenses by search, statuses and products, with a selected sort order and active site counts.",
    scope: "read",
    input: licenseListInput,
    output: dashboardLicenseListOut,
    http: { method: "POST", path: "/app/ops/licenses.listForDashboard" },
    handler: listDashboardLicenses,
  }),
];

export const licenseOps = [
  defineOp({
    name: "licenses.list",
    summary:
      "List the seller's licenses and count their states for the selected product and brand.",
    scope: "read",
    input: licenseListInput,
    output: licenseListOut,
    http: { method: "GET", path: "/v1/licenses" },
    handler: async (ctx, input) => {
      const { rows, counts } = await listLicenses(ctx, input);
      return { licenses: await listedLicenses(ctx, rows), counts };
    },
  }),
  defineOp({
    name: "licenses.find",
    summary: "Find a license by its key. Spaces and letter case in the key do not matter.",
    scope: "read",
    input: z.object({ key: z.string().min(1).max(200).describe("the license key") }),
    output: licenseOut,
    http: { method: "GET", path: "/v1/licenses/find" },
    handler: async (ctx, input) => {
      const [row] = await ctx.db
        .select()
        .from(licenses)
        .where(
          and(
            eq(licenses.sellerId, ctx.auth.sellerId),
            eq(licenses.keyNormalized, normalizeKey(input.key)),
          ),
        )
        .limit(1);
      if (!row) throw new Refusal("not_found", "No license with this key", 404);
      return toLicense(
        row,
        ctx.includeKeyVisibility ? await buyerKeyVisible(ctx.d1, row.planId) : undefined,
      );
    },
  }),
  defineOp({
    name: "licenses.get",
    summary: "Get one license with its periods, activations and subscriptions.",
    scope: "read",
    input: licenseInput,
    output: licenseDetailOut,
    http: { method: "GET", path: "/v1/licenses/{license}" },
    handler: (ctx, input) => licenseDetail(ctx, input.license),
  }),
  defineOp({
    name: "licenses.listByCustomer",
    summary: "List a customer's licenses, oldest first.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: z.object({ licenses: z.array(licenseOut) }),
    http: { method: "GET", path: "/v1/customers/{customer}/licenses" },
    handler: async (ctx, input) => {
      const [rows] = await Promise.all([
        ctx.db
          .select()
          .from(licenses)
          .where(
            and(eq(licenses.sellerId, ctx.auth.sellerId), eq(licenses.customerId, input.customer)),
          )
          .orderBy(asc(licenses.createdAt), asc(licenses.id)),
        findCustomer(ctx, input.customer),
      ]);
      const hidden = ctx.includeKeyVisibility
        ? await hiddenBuyerPlans(
            ctx.d1,
            rows.map((row) => row.planId),
          )
        : null;
      return {
        licenses: rows.map((row) =>
          toLicense(row, hidden === null ? undefined : !hidden.has(row.planId)),
        ),
      };
    },
  }),
  defineOp({
    name: "licenses.addPeriod",
    summary:
      "Add paid time to a license by hand. With an interval, the period starts at paid_until when that is in the future, else now. With starts_at and ends_at, it covers exactly those dates. paid_until is recomputed in the same batch.",
    scope: "admin",
    input: z.object({
      license: id("license"),
      interval: interval.optional(),
      interval_count: z.int().min(1).max(120).default(1),
      starts_at: isoTime.optional(),
      ends_at: isoTime.optional(),
    }),
    output: licenseDetailOut,
    http: { method: "POST", path: "/v1/licenses/{license}/periods" },
    handler: async (ctx, input) => {
      const explicit = input.starts_at !== undefined || input.ends_at !== undefined;
      if (explicit === (input.interval !== undefined)) {
        throw new Refusal("invalid_input", "Send either interval, or starts_at and ends_at", 400);
      }
      if (explicit && (input.starts_at === undefined || input.ends_at === undefined)) {
        throw new Refusal("invalid_input", "Send both starts_at and ends_at", 400);
      }
      const starts = input.starts_at === undefined ? null : new Date(input.starts_at).toISOString();
      const ends = input.ends_at === undefined ? null : new Date(input.ends_at).toISOString();
      if (starts !== null && ends !== null && ends <= starts) {
        throw new Refusal("invalid_input", "ends_at must be after starts_at", 400);
      }
      const row = await findLicense(ctx, input.license);
      if (row.source === "trial") {
        throw new Refusal("conflict", "A trial has a fixed end date", 409);
      }
      if (row.paidUntil === null) {
        throw new Refusal("conflict", "This license is lifetime, it needs no more time", 409);
      }
      const now = nowIso(ctx);
      const base = sql`max(${now}, l.paid_until)`;
      const iv = input.interval ?? null;
      const ic = iv === null ? null : input.interval_count;
      const startsAt = starts === null ? base : sql`${starts}`;
      const endsAt = ends === null ? addIntervalSql(base, sql`${iv}`, sql`${ic}`) : sql`${ends}`;
      await ctx.d1.batch([
        statement(
          ctx.d1,
          sql`
          INSERT INTO license_periods
            (id, seller_id, license_id, payment_id, starts_at, ends_at, interval, interval_count, created_at, updated_at)
          SELECT ${newId("per")}, l.seller_id, l.id, NULL, ${startsAt}, ${endsAt}, ${iv}, ${ic}, ${now}, ${now}
          FROM licenses l WHERE l.id = ${row.id} AND l.paid_until IS NOT NULL`,
        ),
        ...settle(ctx.d1, sql`${row.id}`, now),
      ]);
      return licenseDetail(ctx, row.id);
    },
  }),
  defineOp({
    name: "licenses.setLimit",
    summary: "Set how many production sites a license can activate. null = unlimited.",
    scope: "admin",
    input: z.object({
      license: id("license"),
      activation_limit: z.int().min(0).max(1_000_000).nullable(),
    }),
    output: licenseOut,
    http: { method: "PUT", path: "/v1/licenses/{license}/limit" },
    handler: async (ctx, input) =>
      updateLicense(ctx, input.license, {
        activationLimit: input.activation_limit,
        ...((await hasTable(ctx.d1, "automation_commands")) ? { manualLimitAt: nowIso(ctx) } : {}),
      }),
  }),
  defineOp({
    name: "licenses.setLockedPrice",
    summary: "Set the price this license renews at, whatever the plan's current price.",
    scope: "admin",
    input: z.object({ license: id("license"), amount: money, currency }),
    output: licenseOut,
    http: { method: "PUT", path: "/v1/licenses/{license}/locked-price" },
    handler: (ctx, input) =>
      updateLicense(ctx, input.license, {
        lockedRenewalAmount: input.amount,
        lockedRenewalCurrency: input.currency,
      }),
  }),
  defineOp({
    name: "licenses.disable",
    summary:
      "Disable a license by hand. Keep any existing date and reason. An automation suspension becomes a manual block.",
    scope: "admin",
    input: licenseInput,
    output: licenseOut,
    http: { method: "POST", path: "/v1/licenses/{license}/disable" },
    handler: async (ctx, input) =>
      updateLicense(
        ctx,
        input.license,
        {
          disabledAt: sql`coalesce(licenses.disabled_at, ${nowIso(ctx)})`,
          disabledReason: "manual",
        },
        or(
          isNull(licenses.disabledAt),
          (await hasTable(ctx.d1, "automation_commands")) ? automationSuspended : undefined,
        ),
      ),
  }),
  defineOp({
    name: "licenses.enable",
    summary:
      "Enable a disabled license again. Refunds and chargebacks recorded before now no longer disable it.",
    scope: "admin",
    input: licenseInput,
    output: licenseOut,
    http: { method: "POST", path: "/v1/licenses/{license}/enable" },
    handler: async (ctx, input) => {
      const now = nowIso(ctx);
      return updateLicense(
        ctx,
        input.license,
        {
          disabledAt: null,
          disabledReason: null,
          enabledAt: now,
          ...((await keepsOffSpans(ctx.d1)) && {
            disabledSpans: withOffSpan(sql`licenses.disabled_spans`, disabledSince(), now),
          }),
        },
        isNotNull(licenses.disabledAt),
      );
    },
  }),
  defineOp({
    name: "activations.list",
    summary: "List a license's activations, deactivated ones included, oldest first.",
    scope: "read",
    input: licenseInput,
    output: z.object({ activations: z.array(activationOut) }),
    http: { method: "GET", path: "/v1/licenses/{license}/activations" },
    handler: async (ctx, input) => {
      const row = await findLicense(ctx, input.license);
      return { activations: await activationsOf(ctx, row.id) };
    },
  }),
  defineOp({
    name: "activations.deactivate",
    summary: "Deactivate a site, freeing its slot. Deactivating it again changes nothing.",
    scope: "admin",
    input: z.object({ activation: id("activation") }),
    output: activationOut,
    http: { method: "POST", path: "/v1/activations/{activation}/deactivate" },
    handler: async (ctx, input) => {
      const where = and(
        eq(activations.sellerId, ctx.auth.sellerId),
        eq(activations.id, input.activation),
        siteActivation,
      );
      const now = nowIso(ctx);
      await ctx.db
        .update(activations)
        .set({ deactivatedAt: now, updatedAt: now })
        .where(and(where, isNull(activations.deactivatedAt)));
      const [row] = await ctx.db.select(siteColumns).from(activations).where(where).limit(1);
      if (!row) throw new Refusal("not_found", `No activation "${input.activation}"`, 404);
      return toActivation(row);
    },
  }),
];
