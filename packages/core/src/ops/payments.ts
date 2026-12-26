import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import type { Renewability } from "../billing/checkouts";
import { afterOrder } from "../billing/follow-up";
import { subscriptionLinkEligibility } from "../billing/subscription-link";
import {
  connectionColumns,
  connections,
  customers,
  externalRefs,
  historicalPaddleAdjustments,
  licenses,
  matchQueue,
  payments,
  providerEvents,
  refunds,
  subscriptions,
} from "../db/schema";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import { salesOnlyPlanId } from "../licenses/sales-only";
import { graceSnapshotColumns } from "../licenses/subscription-grace";
import { log } from "../log";
import { linkedCustomerId } from "../providers/customer-country";
import { type DashboardUrl, dashboardUrls } from "../providers/dashboard-links";
import { getPaddleSubscription } from "../providers/paddle-billing/subscription";
import { hasHistoricalPaddleAdjustments } from "../providers/paddle-classic/history";
import {
  importedPaddleOrder,
  paymentProvider,
  paymentProviderColumns,
  paymentProviderName,
} from "../providers/payment-provider";
import {
  parsePolarWebhook,
  polarSubscription,
  subscriptionLinkRecords,
  subscriptionRecords,
} from "../providers/polar/events";
import { paddleBillingFor } from "./connections";
import type { OpContext } from "./context";
import { containsText, customerQuery, customerSearchTerms } from "./customer-summary";
import { findCustomer } from "./customers";
import { paymentProductFilter, readPaymentProducts } from "./payment-products";
import { defineOp, Refusal } from "./registry";
import { paymentBrand, paymentOfBrand } from "./seller-revenue";
import { chunks, currency, findPaymentConnection, id, isoTime, timestamps } from "./shared";

const refundOut = z.object({
  id: z.string(),
  payment_id: z.string(),
  connection_id: z.string(),
  external_refund_id: z.string(),
  kind: z.enum(["refund", "chargeback"]),
  amount: z.int(),
  currency: z.string(),
  refunded_at: z.string(),
  ...timestamps,
});

const paymentOut = z.object({
  id: z.string(),
  customer_id: z.string().nullable(),
  license_id: z.string().nullable(),
  plan_id: z
    .string()
    .nullable()
    .describe("the plan of a sales-only product; null when the payment belongs to a license"),
  connection_id: z.string(),
  provider: z.string(),
  external_payment_id: z.string(),
  external_subscription_id: z.string().nullable(),
  external_order_id: z.string().nullable(),
  order_dashboard_url: z.string().nullable(),
  subscription_dashboard_url: z.string().nullable(),
  kind: z.enum(["new", "renewal", "upgrade"]),
  amount: z.int().describe("before tax, in minor units"),
  currency: z.string(),
  paid_at: z.string(),
  imported_at: z.string().nullable(),
  refunds: z.array(refundOut),
  ...timestamps,
});

const matchOut = z.object({
  id: z.string(),
  connection_id: z.string(),
  external_subscription_id: z.string(),
  payload: z.unknown(),
  reason: z.string(),
  candidates: z.array(z.string()).describe("ids of licenses that could be the match"),
  resolved_license_id: z.string().nullable(),
  resolved_at: z.string().nullable(),
  ...timestamps,
});

const migrationPayload = z.object({ provider: z.string(), provider_subscription_id: z.string() });

const subscriptionConflicts: Partial<Record<NonNullable<Renewability["reason"]>, string>> = {
  subscription_active:
    "This license already has a subscription that will charge again. Cancel it first or pick another license",
  past_due:
    "The provider is still retrying a payment on this license. Settle that subscription first or pick another license",
  subscription_paused:
    "A paused subscription on this license can still resume. Cancel it first or pick another license",
};

function toMatch(row: typeof matchQueue.$inferSelect): z.output<typeof matchOut> {
  return {
    id: row.id,
    connection_id: row.connectionId,
    external_subscription_id: row.externalSubscriptionId,
    payload: row.payload,
    reason: row.reason,
    candidates: row.candidates,
    resolved_license_id: row.resolvedLicenseId,
    resolved_at: row.resolvedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function normalizeProvider(provider: string): string {
  return provider.toLowerCase().replace(/[^a-z]/g, "");
}

async function finishMatch(ctx: OpContext, row: typeof matchQueue.$inferSelect, license: string) {
  const payment = await ctx.db
    .select({ orderId: payments.externalPaymentId, connection: connectionColumns })
    .from(payments)
    .innerJoin(connections, eq(connections.id, payments.connectionId))
    .where(
      and(
        eq(connections.sellerId, ctx.auth.sellerId),
        eq(payments.sellerId, ctx.auth.sellerId),
        eq(payments.connectionId, row.connectionId),
        eq(payments.externalSubscriptionId, row.externalSubscriptionId),
        eq(payments.licenseId, license),
      ),
    )
    .orderBy(desc(payments.paidAt), desc(payments.id))
    .get();
  if (payment) {
    await afterOrder(ctx, payment.connection, {
      orderId: payment.orderId,
      subscriptionId: row.externalSubscriptionId,
    });
  }
}

async function resolveMatch(ctx: OpContext, { item, license }: { item: string; license: string }) {
  const sellerId = ctx.auth.sellerId;
  const matchKey = and(eq(matchQueue.sellerId, sellerId), eq(matchQueue.id, item));
  const readItem = () => ctx.db.select().from(matchQueue).where(matchKey).get();
  const row = await readItem();
  if (!row) throw new Refusal("not_found", `No match item "${item}"`, 404);

  const resolvedElsewhere = "This subscription is already linked to another license";
  if (row.resolvedAt !== null) {
    if (row.resolvedLicenseId === license) return toMatch(row);
    throw new Refusal("conflict", resolvedElsewhere, 409);
  }

  const selectedLicense = await ctx.db
    .select({ id: licenses.id, customerId: licenses.customerId })
    .from(licenses)
    .where(and(eq(licenses.sellerId, sellerId), eq(licenses.id, license)))
    .get();
  if (!selectedLicense) throw new Refusal("not_found", `No license "${license}"`, 404);

  const { connectionId, externalSubscriptionId } = row;
  const subscriptionKey = sql`${subscriptions.connectionId} = ${connectionId} AND ${subscriptions.externalSubscriptionId} = ${externalSubscriptionId}`;
  const existing = await ctx.db
    .select({ licenseId: subscriptions.licenseId, provider: connections.provider })
    .from(subscriptions)
    .innerJoin(connections, eq(connections.id, subscriptions.connectionId))
    .where(subscriptionKey)
    .get();
  const renewsElsewhere = "This subscription already renews another license";
  if (existing?.licenseId != null && existing.licenseId !== license) {
    throw new Refusal("conflict", renewsElsewhere, 409);
  }

  const payload = migrationPayload.safeParse(row.payload);
  const oldSubscriptions = payload.success
    ? await ctx.db
        .select({ id: subscriptions.id, provider: connections.provider })
        .from(subscriptions)
        .innerJoin(connections, eq(connections.id, subscriptions.connectionId))
        .where(
          and(
            eq(subscriptions.sellerId, sellerId),
            eq(subscriptions.licenseId, license),
            eq(subscriptions.externalSubscriptionId, payload.data.provider_subscription_id),
            sql`NOT (${subscriptionKey})`,
          ),
        )
        .orderBy(asc(subscriptions.id))
    : [];
  const old = payload.success
    ? oldSubscriptions.find(
        (sub) => normalizeProvider(sub.provider) === normalizeProvider(payload.data.provider),
      )
    : undefined;

  const { reason, checkedAt, snapshotMatches } = await subscriptionLinkEligibility(
    ctx,
    sellerId,
    license,
    subscriptionKey,
    old?.id ?? null,
  );
  const message = reason === null ? undefined : subscriptionConflicts[reason];
  if (message) throw new Refusal("conflict", message, 409);

  const renewsAnotherLicense = sql`EXISTS (SELECT 1 FROM subscriptions
    WHERE ${subscriptionKey} AND license_id <> ${license})`;
  const now = checkedAt.toISOString();
  const scope = { d1: ctx.d1, sellerId, connectionId, now };
  let paddleCustomer: string | null = null;
  if (existing?.provider === "paddle_billing") {
    const connection = await findPaymentConnection(ctx, connectionId);
    const paddle = await paddleBillingFor(ctx, connection);
    paddleCustomer = (await getPaddleSubscription(paddle, externalSubscriptionId)).customer_id;
  }
  const linkedBuyer = paddleCustomer ? linkedCustomerId(scope, paddleCustomer) : sql`NULL`;
  const compatibleCustomer = paddleCustomer
    ? sql`(${linkedBuyer} IS NULL OR ${linkedBuyer} = ${selectedLicense.customerId})
    AND EXISTS (SELECT 1 FROM licenses WHERE id = ${license} AND seller_id = ${sellerId} AND customer_id = ${selectedLicense.customerId})`
    : sql`1`;
  if (
    paddleCustomer &&
    !(await ctx.db.get<{ allowed: number }>(sql`SELECT (${compatibleCustomer}) AS allowed`)).allowed
  ) {
    throw new Refusal("conflict", "The Paddle Billing customer is linked to another buyer", 409);
  }
  const won = sql`EXISTS (SELECT 1 FROM match_queue WHERE ${matchKey}
    AND resolved_license_id = ${license} AND resolved_at = ${now}) AND ${snapshotMatches}`;
  const targetLicense = sql`${license}`;
  let linkRecords: ReturnType<typeof subscriptionRecords>;
  if (existing) {
    linkRecords = subscriptionLinkRecords(scope, externalSubscriptionId, targetLicense, won);
  } else {
    const stored = await ctx.db
      .select({ body: providerEvents.body })
      .from(providerEvents)
      .where(
        and(
          eq(providerEvents.sellerId, sellerId),
          eq(providerEvents.connectionId, connectionId),
          eq(providerEvents.type, "subscription.migrated"),
          isNotNull(providerEvents.body),
          sql`CASE WHEN json_valid(${providerEvents.body}) THEN json_extract(${providerEvents.body}, '$.data.id') END = ${externalSubscriptionId}`,
        ),
      )
      .orderBy(desc(providerEvents.receivedAt), desc(providerEvents.id))
      .get();
    const event = stored?.body ? parsePolarWebhook(stored.body) : null;
    const sub = polarSubscription.safeParse(event?.data);
    if (event?.type !== "subscription.migrated" || !sub.success) {
      throw new Refusal(
        "conflict",
        "Ownkey has no copy of this subscription yet. It can be linked after the provider sends its next update for it",
        409,
      );
    }
    linkRecords = subscriptionRecords(
      { ...scope, graceColumns: await graceSnapshotColumns(ctx.d1) },
      sub.data,
      targetLicense,
      won,
    );
  }

  const [updated] = await ctx.d1.batch([
    statement(
      ctx.d1,
      sql`UPDATE match_queue SET resolved_license_id = ${license}, resolved_at = ${now}, updated_at = ${now}
        WHERE ${matchKey} AND resolved_at IS NULL AND NOT ${renewsAnotherLicense} AND ${snapshotMatches} AND (${compatibleCustomer})`,
    ),
    ...linkRecords,
    ...(paddleCustomer
      ? [
          statement(
            ctx.d1,
            sql`
      INSERT INTO customer_accounts (id, seller_id, connection_id, external_customer_id, customer_id, created_at, updated_at)
      SELECT ${newId("cac")}, ${sellerId}, ${connectionId}, ${paddleCustomer}, l.customer_id, ${now}, ${now}
      FROM licenses l JOIN subscriptions sub ON sub.license_id = l.id AND sub.seller_id = l.seller_id
      WHERE l.id = ${license} AND l.seller_id = ${sellerId} AND sub.connection_id = ${connectionId}
        AND sub.external_subscription_id = ${externalSubscriptionId} AND ${won}
      ON CONFLICT (connection_id, external_customer_id) DO NOTHING`,
          ),
        ]
      : []),
    ...(old
      ? [
          statement(
            ctx.d1,
            sql`UPDATE subscriptions SET migrated_from_id = ${old.id}, updated_at = ${now}
          WHERE ${subscriptionKey} AND migrated_from_id IS NULL AND ${won}`,
          ),
        ]
      : []),
  ]);

  const resolved = await readItem();
  if (resolved?.resolvedAt === null) {
    const { moved } = await ctx.db.get<{ moved: number }>(
      sql`SELECT ${renewsAnotherLicense} AS moved`,
    );
    throw new Refusal(
      "conflict",
      moved ? renewsElsewhere : "This license changed while linking. Try again",
      409,
    );
  }
  if (resolved?.resolvedLicenseId === license) {
    if (updated?.meta.changes === 1) {
      try {
        await finishMatch(ctx, resolved, license);
      } catch (error) {
        log("error", "match follow-up failed", { connectionId, itemId: item, error });
      }
    }
    return toMatch(resolved);
  }
  throw new Refusal("conflict", resolvedElsewhere, 409);
}

const {
  taxAmount,
  feeAmount,
  netAmount,
  taxBehavior: _paymentTaxBehavior,
  ...paymentColumns
} = getTableColumns(payments);
const publicPaymentColumns = { ...paymentColumns, planId: salesOnlyPlanId() };
const paymentMoneyColumns = { ...publicPaymentColumns, taxAmount, feeAmount, netAmount };
const paymentWithMoneyOut = paymentOut.extend({
  tax_amount: z.int().nullable(),
  fee_amount: z.int().nullable(),
  net_amount: z.int().nullable(),
});
const paymentProducts = z.array(
  z.object({ id: z.string(), name: z.string(), logo_url: z.string().nullable() }),
);
const sellerPaymentOut = paymentWithMoneyOut.extend({
  customer_email: z.string().nullable(),
  customer_name: z.string().nullable(),
});
type PaymentRow = Pick<typeof payments.$inferSelect, keyof typeof paymentColumns> &
  Partial<Pick<typeof payments.$inferSelect, "taxAmount" | "feeAmount" | "netAmount">> & {
    planId: string | null;
    provider: string;
    paddleConnectionId: string | null;
    paddleOrderId: string | null;
  };
const {
  taxAmount: _refundTax,
  feeAmount: _refundFee,
  netAmount: _refundNet,
  taxBehavior: _refundTaxBehavior,
  ...refundColumns
} = getTableColumns(refunds);

function toRefund(
  row: Pick<typeof refunds.$inferSelect, keyof typeof refundColumns>,
): z.input<typeof refundOut> {
  return {
    id: row.id,
    payment_id: row.paymentId,
    connection_id: row.connectionId,
    external_refund_id: row.externalRefundId,
    kind: row.kind,
    amount: row.amount,
    currency: row.currency,
    refunded_at: row.refundedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function groupRefunds(rows: Parameters<typeof toRefund>[0][]) {
  const byPayment = new Map<string, z.input<typeof refundOut>[]>();
  for (const row of rows) {
    const list = byPayment.get(row.paymentId);
    if (list) list.push(toRefund(row));
    else byPayment.set(row.paymentId, [toRefund(row)]);
  }
  return byPayment;
}

async function readRefunds(ctx: OpContext, sourcePayments: Pick<PaymentRow, "id" | "amount">[]) {
  if (sourcePayments.length === 0) return [];
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const archive = historicalPaddleAdjustments;
  const archiveAvailable = await hasHistoricalPaddleAdjustments(ctx.d1);
  const {
    externalOrderId: _order,
    taxAmount: _tax,
    ...historicalColumns
  } = getTableColumns(archive);
  const pages = chunks(
    sourcePayments.map((payment) => payment.id),
    1,
  );
  const [live, historical] = await Promise.all([
    Promise.all(
      pages.map((ids) =>
        db
          .select(refundColumns)
          .from(refunds)
          .where(and(eq(refunds.sellerId, sellerId), inArray(refunds.paymentId, ids))),
      ),
    ),
    Promise.all(
      archiveAvailable
        ? pages.map((ids) =>
            db
              .select(historicalColumns)
              .from(archive)
              .where(and(eq(archive.sellerId, sellerId), inArray(archive.paymentId, ids))),
          )
        : [],
    ),
  ]);
  const amounts = new Map(sourcePayments.map(({ id, amount }) => [id, amount]));
  const remaining = new Map<string, number>();
  const archived = historical.flat();
  for (const row of archived) {
    remaining.set(
      row.paymentId,
      (remaining.get(row.paymentId) ?? amounts.get(row.paymentId) ?? 0) - row.amount,
    );
  }
  const oldestFirst = (a: Parameters<typeof toRefund>[0], b: Parameters<typeof toRefund>[0]) =>
    a.refundedAt.localeCompare(b.refundedAt) || a.id.localeCompare(b.id);
  const current = live
    .flat()
    .sort(oldestFirst)
    .map((row) => {
      const balance = remaining.get(row.paymentId);
      if (balance === undefined) return row;
      const amount = Math.min(row.amount, Math.max(0, balance));
      remaining.set(row.paymentId, balance - amount);
      return { ...row, amount };
    });
  return [...archived, ...current].sort(oldestFirst);
}

function toPayment(
  p: PaymentRow,
  paymentRefunds: z.input<typeof refundOut>[],
  dashboardUrl: DashboardUrl,
) {
  return {
    id: p.id,
    customer_id: p.customerId,
    license_id: p.licenseId,
    plan_id: p.planId,
    connection_id: p.connectionId,
    provider: p.provider,
    external_payment_id: p.externalPaymentId,
    external_subscription_id: p.externalSubscriptionId,
    external_order_id: p.externalOrderId,
    order_dashboard_url: dashboardUrl(
      "order",
      p.paddleConnectionId ?? p.connectionId,
      p.paddleOrderId ?? p.externalOrderId,
    ),
    subscription_dashboard_url: dashboardUrl(
      "subscription",
      p.connectionId,
      p.externalSubscriptionId,
    ),
    kind: p.kind,
    amount: p.amount,
    currency: p.currency,
    tax_amount: p.taxAmount ?? null,
    fee_amount: p.feeAmount ?? null,
    net_amount: p.netAmount ?? null,
    paid_at: p.paidAt,
    imported_at: p.importedAt,
    refunds: paymentRefunds,
    created_at: p.createdAt,
    updated_at: p.updatedAt,
  };
}

async function paymentDetails(ctx: OpContext, rows: PaymentRow[], withProducts: boolean) {
  const [byPayment, dashboardUrl, products] = await Promise.all([
    readRefunds(ctx, rows).then(groupRefunds),
    dashboardUrls(
      ctx,
      rows.flatMap((row) =>
        row.paddleConnectionId ? [row.connectionId, row.paddleConnectionId] : [row.connectionId],
      ),
    ),
    withProducts
      ? readPaymentProducts(
          ctx,
          rows.map(({ id }) => id),
        )
      : undefined,
  ]);
  return { byPayment, dashboardUrl, products };
}

async function sellerPayments(
  ctx: OpContext,
  limit: number,
  filters: (SQL | undefined)[],
  ordering: SQL[] = [desc(payments.paidAt), desc(payments.id)],
  withProducts = false,
) {
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const rows = await db
    .select({
      ...paymentMoneyColumns,
      ...paymentProviderColumns,
      customer_email: customers.email,
      customer_name: customers.name,
    })
    .from(payments)
    .innerJoin(
      connections,
      and(eq(connections.id, payments.connectionId), eq(connections.sellerId, sellerId)),
    )
    .leftJoin(externalRefs, importedPaddleOrder)
    .leftJoin(
      customers,
      and(eq(customers.id, payments.customerId), eq(customers.sellerId, sellerId)),
    )
    .where(and(eq(payments.sellerId, sellerId), ...filters))
    .orderBy(...ordering)
    .limit(limit);
  const { byPayment, dashboardUrl, products } = await paymentDetails(ctx, rows, withProducts);
  return rows.map(({ customer_email, customer_name, ...p }) => ({
    ...toPayment(p, byPayment.get(p.id) ?? [], dashboardUrl),
    import_provider: p.paddleOrderId === null ? null : ("edd" as const),
    dashboard_order_id: p.paddleOrderId ?? p.externalOrderId,
    customer_email,
    customer_name,
    products: products?.get(p.id) ?? [],
  }));
}

function paidAtBoundary(time: string) {
  const fraction = time.split(".")[1]?.slice(0, -1) ?? "";
  return new Date(Date.parse(time) + (/[1-9]/.test(fraction.slice(3)) ? 1 : 0)).toISOString();
}

const paymentType = z.enum(["new", "renewal", "upgrade", "refunded"]);
const sellerPaymentListInput = z
  .object({
    brand: id("brand").optional(),
    provider: paymentProviderName.optional(),
    from: isoTime.optional().describe("Include payments on or after this time."),
    to: isoTime.optional().describe("Include payments before this time."),
    before: id("payment").optional(),
    limit: z.int().min(1).max(200).default(50),
    q: customerQuery.optional(),
    product: id("product").optional(),
    products: z.array(id("product")).max(50).optional(),
    providers: z.array(paymentProviderName).max(paymentProviderName.options.length).optional(),
    types: z.array(paymentType).max(paymentType.options.length).optional(),
    sort: z.enum(["newest", "oldest", "amount"]).default("newest"),
    currency: currency
      .optional()
      .describe("Required when sorting by amount. Omit for other sorts."),
  })
  .refine(({ sort, currency }) => (sort === "amount") === (currency !== undefined), {
    path: ["currency"],
    message: "Specify a currency when sorting by amount.",
  });

function sellerPaymentFilters(ctx: OpContext, input: z.output<typeof sellerPaymentListInput>) {
  const compare = input.sort === "oldest" ? gt : lt;
  return [
    input.brand === undefined ? undefined : paymentOfBrand(input.brand),
    input.from === undefined ? undefined : gte(payments.paidAt, paidAtBoundary(input.from)),
    input.to === undefined ? undefined : lt(payments.paidAt, paidAtBoundary(input.to)),
    input.before === undefined || input.sort === "amount"
      ? undefined
      : compare(
          sql`(${payments.paidAt}, ${payments.id})`,
          sql`(SELECT p.paid_at, p.id FROM payments p WHERE p.seller_id = ${ctx.auth.sellerId} AND p.id = ${input.before})`,
        ),
  ];
}

async function listCustomerPayments(ctx: OpContext, customerId: string, forDashboard = false) {
  const mine = and(eq(payments.sellerId, ctx.auth.sellerId), eq(payments.customerId, customerId));
  const [rows] = await Promise.all([
    (forDashboard
      ? ctx.db.select({ ...paymentMoneyColumns, ...paymentProviderColumns, brand_id: paymentBrand })
      : ctx.db.select({
          ...publicPaymentColumns,
          ...paymentProviderColumns,
          brand_id: paymentBrand,
        })
    )
      .from(payments)
      .innerJoin(
        connections,
        and(eq(connections.id, payments.connectionId), eq(connections.sellerId, payments.sellerId)),
      )
      .leftJoin(externalRefs, importedPaddleOrder)
      .where(mine)
      .orderBy(desc(payments.paidAt), desc(payments.id)),
    findCustomer(ctx, customerId),
  ]);
  const { byPayment, dashboardUrl, products } = await paymentDetails(ctx, rows, forDashboard);
  return {
    payments: rows.map((p) => ({
      ...toPayment(p, byPayment.get(p.id) ?? [], dashboardUrl),
      brand_id: p.brand_id,
      products: products?.get(p.id) ?? [],
    })),
  };
}

function paymentSearch(q: string) {
  const { email, name } = customerSearchTerms(q);
  return or(
    email,
    name,
    containsText(payments.externalOrderId, q),
    containsText(externalRefs.externalId, q),
  );
}

async function listSellerPayments(
  ctx: OpContext,
  input: z.output<typeof sellerPaymentListInput>,
  forDashboard = false,
) {
  const sellerId = ctx.auth.sellerId;
  const byAmount = input.sort === "amount";
  const amountKey = forDashboard
    ? sql`(${payments.netAmount} IS NOT NULL, coalesce(${payments.netAmount}, 0), ${payments.id})`
    : sql`(${payments.amount}, ${payments.id})`;
  const cursorAmount = forDashboard
    ? sql`p.net_amount IS NOT NULL, coalesce(p.net_amount, 0)`
    : sql`p.amount`;
  const oldestFirst = input.sort === "oldest";
  const providers = [...(input.provider ? [input.provider] : []), ...(input.providers ?? [])];
  const productIds = [...(input.product ? [input.product] : []), ...(input.products ?? [])];
  const types = input.types ?? [];
  const kinds = types.filter((type) => type !== "refunded");
  const refunded = types.includes("refunded")
    ? or(
        sql`EXISTS (SELECT 1 FROM ${refunds}
          WHERE ${refunds.sellerId} = ${sellerId} AND ${refunds.paymentId} = ${payments.id})`,
        (await hasHistoricalPaddleAdjustments(ctx.d1))
          ? sql`EXISTS (SELECT 1 FROM ${historicalPaddleAdjustments}
            WHERE ${historicalPaddleAdjustments.sellerId} = ${sellerId}
              AND ${historicalPaddleAdjustments.paymentId} = ${payments.id})`
          : undefined,
      )
    : undefined;
  const search = input.q === undefined ? undefined : paymentSearch(input.q);
  return sellerPayments(
    ctx,
    input.limit,
    [
      ...sellerPaymentFilters(ctx, input),
      providers.length ? inArray(paymentProvider, providers) : undefined,
      productIds.length ? paymentProductFilter(productIds) : undefined,
      types.length
        ? or(kinds.length ? inArray(payments.kind, kinds) : undefined, refunded)
        : undefined,
      search,
      input.currency === undefined ? undefined : eq(payments.currency, input.currency),
      byAmount && input.before !== undefined
        ? lt(
            amountKey,
            sql`(SELECT ${cursorAmount}, p.id FROM payments p WHERE p.seller_id = ${sellerId} AND p.id = ${input.before})`,
          )
        : undefined,
    ],
    byAmount
      ? [desc(forDashboard ? payments.netAmount : payments.amount), desc(payments.id)]
      : oldestFirst
        ? [asc(payments.paidAt), asc(payments.id)]
        : [desc(payments.paidAt), desc(payments.id)],
    forDashboard,
  );
}

async function listDashboardPayments(
  ctx: OpContext,
  input: z.output<typeof sellerPaymentListInput>,
) {
  const sellerId = ctx.auth.sellerId;
  const brand = input.brand === undefined ? undefined : paymentOfBrand(input.brand);
  const [rows, currencies] = await Promise.all([
    listSellerPayments(ctx, input, true),
    input.before === undefined
      ? ctx.db
          .selectDistinct({ currency: payments.currency })
          .from(payments)
          .innerJoin(
            connections,
            and(eq(connections.id, payments.connectionId), eq(connections.sellerId, sellerId)),
          )
          .where(and(eq(payments.sellerId, sellerId), brand))
          .orderBy(asc(payments.currency))
      : [],
  ]);
  return {
    payments: rows,
    currencies: currencies.map(({ currency }) => currency),
  };
}

const matchListInput = z.object({ resolved: z.boolean().default(false) });
const dashboardMatchListInput = matchListInput.extend({
  brand: id("brand").optional(),
  connection: id("connection").optional(),
  sort: z.enum(["newest", "oldest"]).optional(),
});
const matchListOutput = z.object({ items: z.array(matchOut) });

async function listMatches(ctx: OpContext, input: z.output<typeof dashboardMatchListInput>) {
  const seller = ctx.auth.sellerId;
  const order = input.sort === "oldest" ? asc : desc;
  const rows = await ctx.db
    .select()
    .from(matchQueue)
    .where(
      and(
        eq(matchQueue.sellerId, seller),
        input.resolved ? isNotNull(matchQueue.resolvedAt) : isNull(matchQueue.resolvedAt),
        input.connection ? eq(matchQueue.connectionId, input.connection) : undefined,
        input.brand
          ? sql`EXISTS (SELECT 1 FROM ${connections}
        WHERE ${connections.sellerId} = ${seller}
          AND ${connections.id} = ${matchQueue.connectionId}
          AND ${connections.brandId} = ${input.brand})`
          : undefined,
      ),
    )
    .orderBy(order(matchQueue.createdAt), order(matchQueue.id))
    .limit(200);
  return { items: rows.map(toMatch) };
}

export const dashboardPaymentOps = [
  defineOp({
    name: "matchQueue.listForDashboard",
    summary: "List provider subscription matches by brand, connection, and date order.",
    scope: "read",
    input: dashboardMatchListInput,
    output: matchListOutput,
    http: { method: "POST", path: "/app/ops/matchQueue.listForDashboard" },
    handler: listMatches,
  }),
  defineOp({
    name: "payments.listDashboard",
    summary:
      "List the seller's payments by search, providers, products and types, with their products, money amounts, and refunds.",
    scope: "read",
    input: sellerPaymentListInput,
    output: z.object({
      payments: z.array(
        sellerPaymentOut.extend({
          products: paymentProducts,
        }),
      ),
      currencies: z
        .array(currency)
        .describe("Currencies of the brand's payments; empty after the first page"),
    }),
    http: { method: "POST", path: "/app/ops/payments.listDashboard" },
    handler: listDashboardPayments,
  }),
  defineOp({
    name: "payments.listByCustomerWithMoney",
    summary: "List a customer's payments and their recorded tax, fee, and net amounts.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: z.object({
      payments: z.array(
        paymentWithMoneyOut.extend({ brand_id: z.string(), products: paymentProducts }),
      ),
    }),
    http: { method: "POST", path: "/app/ops/payments.listByCustomerWithMoney" },
    handler: (ctx, input) => listCustomerPayments(ctx, input.customer, true),
  }),
];

export const paymentOps = [
  defineOp({
    name: "payments.list",
    summary:
      "List the seller's payments with optional search, filters and sorting. Defaults to newest first.",
    scope: "read",
    input: sellerPaymentListInput,
    output: z.object({ payments: z.array(sellerPaymentOut) }),
    http: { method: "GET", path: "/v1/payments" },
    handler: async (ctx, input) => ({
      payments: await listSellerPayments(ctx, input),
    }),
  }),
  defineOp({
    name: "payments.get",
    summary: "Get one payment with its money amounts and refunds.",
    scope: "read",
    input: z.object({ payment: id("payment") }),
    output: sellerPaymentOut.extend({
      import_provider: z.literal("edd").nullable(),
      dashboard_order_id: z.string().nullable(),
    }),
    http: { method: "GET", path: "/v1/payments/{payment}" },
    handler: async (ctx, input) => {
      const [payment] = await sellerPayments(ctx, 1, [eq(payments.id, input.payment)]);
      if (!payment) throw new Refusal("not_found", `No payment "${input.payment}"`, 404);
      return payment;
    },
  }),
  defineOp({
    name: "payments.listByCustomer",
    summary: "List a customer's payments, newest first, each with its refunds.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: z.object({ payments: z.array(paymentOut) }),
    http: { method: "GET", path: "/v1/customers/{customer}/payments" },
    handler: (ctx, input) => listCustomerPayments(ctx, input.customer),
  }),
  defineOp({
    name: "payments.listRefunds",
    summary: "List the refunds and chargebacks of one payment, oldest first.",
    scope: "read",
    input: z.object({ payment: id("payment") }),
    output: z.object({ refunds: z.array(refundOut) }),
    http: { method: "GET", path: "/v1/payments/{payment}/refunds" },
    handler: async (ctx, input) => {
      const [payment] = await ctx.db
        .select({ id: payments.id, amount: payments.amount })
        .from(payments)
        .where(and(eq(payments.sellerId, ctx.auth.sellerId), eq(payments.id, input.payment)))
        .limit(1);
      if (!payment) throw new Refusal("not_found", `No payment "${input.payment}"`, 404);
      const rows = await readRefunds(ctx, [payment]);
      return { refunds: rows.map(toRefund) };
    },
  }),
  defineOp({
    name: "matchQueue.list",
    summary:
      "List provider subscriptions that could not be matched to a license, newest first. By default only the unresolved ones.",
    scope: "read",
    input: matchListInput,
    output: matchListOutput,
    http: { method: "GET", path: "/v1/match-queue" },
    handler: listMatches,
  }),
  defineOp({
    name: "matchQueue.resolve",
    summary:
      "Link a match queue item's provider subscription to any license of the seller and mark the item resolved. Candidates are only suggestions. Repeating the same call returns the same item.",
    scope: "admin",
    input: z.object({ item: id("match item"), license: id("license") }),
    output: matchOut,
    http: { method: "POST", path: "/v1/match-queue/{item}/resolve" },
    handler: resolveMatch,
  }),
];
