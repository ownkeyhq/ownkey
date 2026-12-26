import { and, asc, count, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { hostedTierIds, licenseTier } from "../billing/tiers";
import {
  activations,
  brands,
  connections,
  licenses,
  matchQueue,
  payments,
  products,
  providerEvents,
  usageDaily,
} from "../db/schema";
import { productionSiteCounts, validLicenseCounts } from "../licenses/history";
import { keepsSalesOnly, paidProductId, salesOnlyPlanId } from "../licenses/sales-only";
import { paymentProviderName } from "../providers/payment-provider";
import type { OpContext } from "./context";
import { licenseStateAt } from "./licenses";
import { defineOp } from "./registry";
import {
  bucketNumber,
  chartBucket,
  reportBuckets,
  sampleCounts,
  sparklineBucket,
  splitDays,
} from "./report-buckets";
import {
  dashboardPeriod,
  dashboardWindow,
  firstDay,
  reportDates,
  reportPeriod,
  shiftDays,
  wholeRange,
  wholeRangeMessage,
} from "./report-period";
import { type ReportBasis, reportBasis, revenueScope } from "./seller-revenue";
import { currency as currencyCode, id, isoTime, nowIso, withProductFields } from "./shared";

const brandFilter = { brand: id("brand").optional() };
const summaryInput = z.object({
  period: reportPeriod.default("30d"),
  ...brandFilter,
  provider: z.enum(["lemonsqueezy", "polar", "paddle_classic", "edd"]).optional(),
});
const tier = z.enum([...hostedTierIds, "custom"]);

const summaryOutput = z.object({
  period: reportPeriod,
  from: isoTime,
  to: isoTime,
  previous_from: isoTime,
  previous_to: isoTime,
  revenue: z.array(
    z.object({
      currency: z.string(),
      amount: z.int(),
      previous_amount: z.int(),
      daily: z.array(z.object({ date: z.iso.date(), amount: z.int() })),
    }),
  ),
  new_licenses: z.object({
    count: z.int(),
    previous_count: z.int(),
    daily: z.array(z.object({ date: z.iso.date(), count: z.int() })),
  }),
  valid_licenses: z.object({
    count: z.int(),
    at_period_start: z.int().nullable(),
    seller_count: z.int(),
    tier,
  }),
  production_sites: z.int(),
  top_products: z.array(
    z.object({
      product_id: z.string(),
      name: z.string(),
      currency: z.string().nullable(),
      amount: z.int(),
      new_licenses: z.int(),
    }),
  ),
});

/** Null for chosen dates, and `ongoing` when the report includes today. */
const reportSpan = { period: reportPeriod.nullable(), ongoing: z.boolean() };

const dashboardSummaryOutput = summaryOutput.extend({
  ...reportSpan,
  revenue: z.array(
    summaryOutput.shape.revenue.element.extend({
      missing_count: z.int(),
      known_count: z.int(),
      previous_missing_count: z.int(),
      has_transactions: z.boolean(),
      daily: z.array(
        summaryOutput.shape.revenue.element.shape.daily.element.extend({
          missing_count: z.int(),
          known_count: z.int(),
        }),
      ),
    }),
  ),
  top_products: z.array(
    summaryOutput.shape.top_products.element.extend({
      missing_count: z.int(),
      known_count: z.int(),
      sales_only: z.boolean(),
    }),
  ),
});

const attentionConnection = z.object({
  id: z.string(),
  provider: z.string(),
  brand_id: z.string(),
});
const attentionOutput = z.object({
  failed_events: z.int(),
  pending_events: z.int(),
  open_matches: z.int(),
  closing_connections: z.array(attentionConnection.extend({ closes_at: isoTime })),
  brands_without_checkout: z.array(z.object({ id: z.string(), name: z.string() })),
  connections_without_secret: z.array(attentionConnection),
  past_due_licenses: z.int(),
});

const reportFields = summaryInput.extend({
  period: dashboardPeriod,
  ...reportDates,
  provider: paymentProviderName.optional(),
  basis: reportBasis.default("net"),
  currency: currencyCode.optional(),
});
const dashboardReportInput = reportFields.refine(wholeRange, wholeRangeMessage);
const chartInput = reportFields
  .extend({ bucket: z.enum(reportBuckets).optional() })
  .refine(wholeRange, wholeRangeMessage);
const amountCount = z.object({ amount: z.int(), count: z.int(), missing_count: z.int() });
const chartOutput = z.object({
  ...reportSpan,
  from: isoTime,
  to: isoTime,
  previous_from: isoTime,
  previous_to: isoTime,
  bucket: z.enum(reportBuckets),
  currencies: z.array(z.string()),
  currency: z.string().nullable(),
  amount: z.int(),
  previous_amount: z.int(),
  missing_count: z.int(),
  known_count: z.int(),
  previous_missing_count: z.int(),
  products: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      logo_url: z.string().nullable(),
      amount: z.int(),
      count: z.int(),
      missing_count: z.int(),
      new_licenses: z.int(),
    }),
  ),
  other: amountCount.extend({ products: z.int(), new_licenses: z.int() }),
  buckets: z.array(
    z.object({
      date: z.iso.date(),
      days: z.int(),
      new: amountCount,
      renewal: amountCount,
      upgrade: amountCount,
      refunds: amountCount,
      products: z.array(amountCount),
      product_refunds: z.array(z.int()),
      other: amountCount,
      /** The days of the earlier period this point compares with. */
      previous: z.object({ from: z.iso.date(), to: z.iso.date(), amount: z.int() }).nullable(),
    }),
  ),
});

/** Without a first day the history covers all time. */
const historyInput = z
  .object({ from: z.iso.date().optional(), to: z.iso.date(), ...brandFilter })
  .refine(({ from, to }) => from === undefined || wholeRange({ from, to }), wholeRangeMessage);
const historyOutput = z.object({
  daily: z.array(z.object({ date: z.iso.date(), count: z.int() })),
});

export const paidDay = sql<string>`substr(${payments.paidAt}, 1, 10)`;
export const newLicenseCount = sql<number>`count(*) FILTER (WHERE ${payments.kind} = 'new' AND ${salesOnlyPlanId()} IS NULL)`;

const soldWithoutLicenses = sql<number>`min(${salesOnlyPlanId()} IS NOT NULL)`.as("sales_only");

type CurrencyTotals = {
  hasActivity: boolean;
  hasTransactions: boolean;
  missing: number;
  amount: number;
  previousAmount: number;
  currency: string;
};

export function moneyOrder(a: CurrencyTotals, b: CurrencyTotals) {
  return (
    Number(b.hasActivity) - Number(a.hasActivity) ||
    (a.hasActivity ? 0 : Number(b.missing > 0) - Number(a.missing > 0)) ||
    Number(b.hasTransactions) - Number(a.hasTransactions) ||
    b.amount - a.amount ||
    b.previousAmount - a.previousAmount ||
    a.currency.localeCompare(b.currency)
  );
}

async function summarize(
  ctx: OpContext,
  {
    brand,
    provider,
    ...chosen
  }: Pick<z.output<typeof dashboardReportInput>, "period" | "from" | "to" | "brand" | "provider">,
  basis: ReportBasis | "legacy" = "legacy",
  wanted?: string,
): Promise<z.output<typeof dashboardSummaryOutput>> {
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const now = nowIso(ctx);
  const window = await dashboardWindow(ctx, brand, chosen);
  const { period, from, to, previousFrom, previousTo, ongoing } = window;
  const unit = sparklineBucket(from, to);
  const points = splitDays(from, to, unit);
  const pointOf = (day: string) =>
    points[bucketNumber(day, unit) - bucketNumber(from, unit)]?.date ?? day;

  const {
    adjustments,
    paymentTotals,
    refundTotals,
    refundedDay,
    paymentConnection,
    refundConnection,
    paymentWindow,
    refundWindow,
  } = await revenueScope(ctx, brand, provider, basis);
  const dailyPayments = (start: string, end: string) =>
    db
      .select({
        date: paidDay,
        currency: payments.currency,
        ...paymentTotals,
        newLicenses: newLicenseCount,
      })
      .from(payments)
      .innerJoin(connections, paymentConnection)
      .where(paymentWindow(start, end))
      .groupBy(paidDay, payments.currency);
  const dailyRefunds = (start: string, end: string) =>
    db
      .with(adjustments)
      .select({
        date: refundedDay,
        currency: adjustments.currency,
        ...refundTotals,
      })
      .from(adjustments)
      .innerJoin(connections, refundConnection)
      .where(refundWindow(start, end))
      .groupBy(refundedDay, adjustments.currency);

  const productOfLicense = and(
    eq(products.id, licenses.productId),
    eq(products.sellerId, sellerId),
  );
  const productOfPayment = and(eq(products.id, paidProductId), eq(products.sellerId, sellerId));
  const productBrand = brand === undefined ? undefined : eq(products.brandId, brand);

  const usageAtStart = db
    .select({ count: usageDaily.validLicenses })
    .from(usageDaily)
    .where(and(eq(usageDaily.sellerId, sellerId), eq(usageDaily.date, from.slice(0, 10))))
    .limit(1);
  const [
    currentPayments,
    currentRefunds,
    previousPayments,
    previousRefunds,
    [valid],
    [sites],
    productPayments,
    productRefunds,
    usage,
  ] = await db.batch([
    dailyPayments(from, to),
    dailyRefunds(from, to),
    dailyPayments(previousFrom, previousTo),
    dailyRefunds(previousFrom, previousTo),
    db
      .select({
        count:
          productBrand === undefined
            ? count()
            : sql<number>`count(*) FILTER (WHERE ${productBrand})`,
        sellerCount: count().as("seller_count"),
      })
      .from(licenses)
      .innerJoin(products, productOfLicense)
      .where(
        and(
          eq(licenses.sellerId, sellerId),
          ne(licenses.source, "trial"),
          isNull(licenses.disabledAt),
          or(isNull(licenses.paidUntil), gt(licenses.paidUntil, now)),
        ),
      ),
    db
      .select({ count: count() })
      .from(activations)
      .innerJoin(
        products,
        and(eq(products.id, activations.productId), eq(products.sellerId, sellerId)),
      )
      .where(
        and(
          eq(activations.sellerId, sellerId),
          eq(activations.kind, "production"),
          isNull(activations.deactivatedAt),
          productBrand,
        ),
      ),
    db
      .select({
        productId: products.id,
        name: products.name,
        currency: payments.currency,
        ...paymentTotals,
        newLicenses: newLicenseCount,
        salesOnly: soldWithoutLicenses,
      })
      .from(payments)
      .innerJoin(connections, paymentConnection)
      .innerJoin(products, productOfPayment)
      .where(paymentWindow(from, to))
      .groupBy(products.id, payments.currency),
    db
      .with(adjustments)
      .select({
        productId: products.id,
        name: products.name,
        currency: adjustments.currency,
        ...refundTotals,
        newLicenses: sql<number>`0`.as("new_licenses"),
        salesOnly: soldWithoutLicenses,
      })
      .from(adjustments)
      .innerJoin(connections, refundConnection)
      .innerJoin(
        payments,
        and(eq(payments.id, adjustments.paymentId), eq(payments.sellerId, sellerId)),
      )
      .innerJoin(products, productOfPayment)
      .where(refundWindow(from, to))
      .groupBy(products.id, adjustments.currency),
    ...(brand === undefined ? ([usageAtStart] as const) : ([] as const)),
  ]);

  const money = new Map<
    string,
    {
      amount: number;
      previousAmount: number;
      missing: number;
      known: number;
      previousMissing: number;
      daily: Map<string, { amount: number; missing_count: number; known_count: number }>;
    }
  >();
  for (const [previous, rows] of [
    [false, [...currentPayments, ...currentRefunds]],
    [true, [...previousPayments, ...previousRefunds]],
  ] as const) {
    for (const { currency, date, amount, missing, known } of rows) {
      const totals = money.get(currency) ?? {
        amount: 0,
        previousAmount: 0,
        missing: 0,
        known: 0,
        previousMissing: 0,
        daily: new Map<string, { amount: number; missing_count: number; known_count: number }>(),
      };
      if (previous) {
        totals.previousAmount += amount;
        totals.previousMissing += missing;
      } else {
        totals.amount += amount;
        totals.missing += missing;
        totals.known += known;
        const point = pointOf(date);
        const day = totals.daily.get(point) ?? { amount: 0, missing_count: 0, known_count: 0 };
        day.amount += amount;
        day.missing_count += missing;
        day.known_count += known;
        totals.daily.set(point, day);
      }
      money.set(currency, totals);
    }
  }
  const revenue = [...money]
    .map(([currency, totals]) => ({
      currency,
      ...totals,
      hasActivity:
        totals.amount !== 0 || [...totals.daily.values()].some((day) => day.amount !== 0),
      hasTransactions: basis !== "legacy" && totals.daily.size > 0,
    }))
    .sort(
      (a, b) => Number(b.currency === wanted) - Number(a.currency === wanted) || moneyOrder(a, b),
    )
    .map(
      ({
        currency,
        amount,
        previousAmount,
        missing,
        known,
        previousMissing,
        daily,
        hasTransactions,
      }) => ({
        currency,
        amount,
        previous_amount: previousAmount,
        missing_count: missing,
        known_count: known,
        previous_missing_count: previousMissing,
        has_transactions: hasTransactions,
        daily: points.map(({ date }) => ({
          date,
          ...(daily.get(date) ?? { amount: 0, missing_count: 0, known_count: 0 }),
        })),
      }),
    );

  const newByDay = new Map<string, number>();
  for (const row of currentPayments) {
    const point = pointOf(row.date);
    newByDay.set(point, (newByDay.get(point) ?? 0) + row.newLicenses);
  }

  const currency = revenue[0]?.currency ?? null;
  const byProduct = new Map<
    string,
    z.output<typeof dashboardSummaryOutput>["top_products"][number]
  >();
  for (const row of [...productPayments, ...productRefunds]) {
    const product = byProduct.get(row.productId) ?? {
      product_id: row.productId,
      name: row.name,
      currency,
      amount: 0,
      missing_count: 0,
      known_count: 0,
      new_licenses: 0,
      sales_only: true,
    };
    if (row.currency === currency) {
      product.amount += row.amount;
      product.missing_count += row.missing;
      product.known_count += row.known;
    }
    product.new_licenses += row.newLicenses;
    product.sales_only &&= row.salesOnly === 1;
    byProduct.set(row.productId, product);
  }
  const topProducts = [...byProduct.values()]
    .filter(
      (product) =>
        (basis === "legacy" || product.known_count + product.missing_count > 0) &&
        (product.amount !== 0 || product.missing_count > 0 || product.new_licenses > 0),
    )
    .sort(
      (a, b) =>
        b.amount - a.amount || b.new_licenses - a.new_licenses || a.name.localeCompare(b.name),
    )
    .slice(0, 5);

  const sellerCount = valid?.sellerCount ?? 0;
  return {
    period,
    ongoing,
    from,
    to,
    previous_from: previousFrom,
    previous_to: previousTo,
    revenue,
    new_licenses: {
      count: currentPayments.reduce((sum, row) => sum + row.newLicenses, 0),
      previous_count: previousPayments.reduce((sum, row) => sum + row.newLicenses, 0),
      daily: points.map(({ date }) => ({ date, count: newByDay.get(date) ?? 0 })),
    },
    valid_licenses: {
      count: valid?.count ?? 0,
      at_period_start: usage?.[0]?.count ?? null,
      seller_count: sellerCount,
      tier: licenseTier(sellerCount),
    },
    production_sites: sites?.count ?? 0,
    top_products: topProducts,
  };
}

/** The days of a history, up to today. */
async function historyDays(
  ctx: OpContext,
  brand: string | undefined,
  from: string | undefined,
  to: string,
) {
  const now = nowIso(ctx);
  const today = now.slice(0, 10);
  return { from: from ?? (await firstDay(ctx, brand)), to: to < today ? to : today, now };
}

async function attention(
  ctx: OpContext,
  { brand }: { brand?: string | undefined },
): Promise<z.output<typeof attentionOutput>> {
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const now = nowIso(ctx);
  const pendingBefore = new Date(Date.parse(now) - 10 * 60_000).toISOString();
  const closingBefore = shiftDays(now, 180);
  const connectionSeller = eq(connections.sellerId, sellerId);
  const connectionBrand = brand === undefined ? undefined : eq(connections.brandId, brand);
  const connectionFields = {
    id: connections.id,
    provider: connections.provider,
    brand_id: connections.brandId,
  };
  const closesAt = sql<number>`julianday(${connections.closesAt})`;
  const pending = and(
    eq(providerEvents.status, "pending"),
    lte(providerEvents.receivedAt, pendingBefore),
  );
  const failed = eq(providerEvents.status, "failed");
  const licensedProducts = (await keepsSalesOnly(ctx.d1))
    ? sql`(SELECT count(*) = 0 OR min(${products.salesOnly}) = 0 FROM ${products}
        WHERE ${products.brandId} = ${brands.id})`
    : undefined;

  const [[events], [matches], closing, withoutCheckout, withoutSecret, [pastDue]] = await db.batch([
    db
      .select({
        failed: sql<number>`count(*) FILTER (WHERE ${failed})`,
        pending: sql<number>`count(*) FILTER (WHERE ${pending})`,
      })
      .from(providerEvents)
      .innerJoin(
        connections,
        and(eq(connections.id, providerEvents.connectionId), connectionSeller),
      )
      .where(and(eq(providerEvents.sellerId, sellerId), connectionBrand, or(failed, pending))),
    db
      .select({ count: count() })
      .from(matchQueue)
      .innerJoin(connections, and(eq(connections.id, matchQueue.connectionId), connectionSeller))
      .where(
        and(eq(matchQueue.sellerId, sellerId), isNull(matchQueue.resolvedAt), connectionBrand),
      ),
    db
      .select({ ...connectionFields, closes_at: sql<string>`${connections.closesAt}` })
      .from(connections)
      .where(
        and(
          connectionSeller,
          connectionBrand,
          inArray(connections.state, ["active", "legacy"]),
          sql`${closesAt} > julianday(${now})`,
          sql`${closesAt} <= julianday(${closingBefore})`,
        ),
      )
      .orderBy(asc(closesAt), asc(connections.id))
      .limit(100),
    db
      .select({ id: brands.id, name: brands.name })
      .from(brands)
      .leftJoin(connections, and(eq(connections.id, brands.checkoutConnectionId), connectionSeller))
      .where(
        and(
          eq(brands.sellerId, sellerId),
          brand === undefined ? undefined : eq(brands.id, brand),
          or(isNull(connections.id), ne(connections.state, "active")),
          licensedProducts,
        ),
      )
      .orderBy(asc(brands.name), asc(brands.id))
      .limit(100),
    db
      .select(connectionFields)
      .from(connections)
      .where(
        and(
          connectionSeller,
          connectionBrand,
          inArray(connections.state, ["active", "legacy"]),
          isNull(connections.webhookSecret),
          ne(connections.provider, "edd"),
        ),
      )
      .orderBy(asc(connections.id))
      .limit(100),
    db
      .select({ count: count() })
      .from(licenses)
      .innerJoin(
        products,
        and(eq(products.id, licenses.productId), eq(products.sellerId, sellerId)),
      )
      .where(
        and(
          eq(licenses.sellerId, sellerId),
          eq(licenseStateAt(now), "past_due"),
          brand === undefined ? undefined : eq(products.brandId, brand),
        ),
      ),
  ]);

  return {
    failed_events: events?.failed ?? 0,
    pending_events: events?.pending ?? 0,
    open_matches: matches?.count ?? 0,
    closing_connections: closing,
    brands_without_checkout: withoutCheckout,
    connections_without_secret: withoutSecret,
    past_due_licenses: pastDue?.count ?? 0,
  };
}

type AmountCount = z.output<typeof amountCount>;
type ChartBucket = z.output<typeof chartOutput>["buckets"][number];

async function chart(
  ctx: OpContext,
  {
    brand,
    provider,
    basis,
    currency: wanted,
    bucket: chosenBucket,
    ...dates
  }: z.output<typeof chartInput>,
): Promise<z.output<typeof chartOutput>> {
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const window = await dashboardWindow(ctx, brand, dates);
  const { period, from, to, previousFrom, previousTo, ongoing } = window;
  const unit = chartBucket(from, to, chosenBucket);

  const {
    adjustments,
    paymentTotals,
    refundTotals,
    refundedDay,
    paymentConnection,
    refundConnection,
    paymentWindow,
    refundWindow,
  } = await revenueScope(ctx, brand, provider, basis);

  const [kindRows, refundRows, productRows, previousPayments, previousRefunds] = await db.batch([
    db
      .select({
        date: paidDay,
        currency: payments.currency,
        kind: payments.kind,
        ...paymentTotals,
        count: count(),
        newLicenses: newLicenseCount,
      })
      .from(payments)
      .innerJoin(connections, paymentConnection)
      .where(paymentWindow(from, to))
      .groupBy(paidDay, payments.currency, payments.kind),
    db
      .with(adjustments)
      .select({
        date: refundedDay,
        currency: adjustments.currency,
        productId: products.id,
        name: products.name,
        ...refundTotals,
        count: count(),
      })
      .from(adjustments)
      .innerJoin(connections, refundConnection)
      .leftJoin(
        payments,
        and(eq(payments.id, adjustments.paymentId), eq(payments.sellerId, sellerId)),
      )
      .leftJoin(products, and(eq(products.id, paidProductId), eq(products.sellerId, sellerId)))
      .where(refundWindow(from, to))
      .groupBy(refundedDay, adjustments.currency, products.id),
    db
      .select({
        date: paidDay,
        currency: payments.currency,
        productId: products.id,
        name: products.name,
        ...paymentTotals,
        count: count(),
        newLicenses: newLicenseCount,
      })
      .from(payments)
      .innerJoin(connections, paymentConnection)
      .innerJoin(products, and(eq(products.id, paidProductId), eq(products.sellerId, sellerId)))
      .where(paymentWindow(from, to))
      .groupBy(paidDay, payments.currency, products.id),
    db
      .select({ date: paidDay, currency: payments.currency, ...paymentTotals })
      .from(payments)
      .innerJoin(connections, paymentConnection)
      .where(paymentWindow(previousFrom, previousTo))
      .groupBy(paidDay, payments.currency),
    db
      .with(adjustments)
      .select({ date: refundedDay, currency: adjustments.currency, ...refundTotals })
      .from(adjustments)
      .innerJoin(connections, refundConnection)
      .where(refundWindow(previousFrom, previousTo))
      .groupBy(refundedDay, adjustments.currency),
  ]);

  const money = new Map<
    string,
    {
      currency: string;
      amount: number;
      previousAmount: number;
      missing: number;
      known: number;
      previousMissing: number;
      daily: Map<string, number>;
    }
  >();
  const totals = (code: string) => {
    const entry = money.get(code) ?? {
      currency: code,
      amount: 0,
      previousAmount: 0,
      missing: 0,
      known: 0,
      previousMissing: 0,
      daily: new Map(),
    };
    money.set(code, entry);
    return entry;
  };
  for (const row of [...kindRows, ...refundRows]) {
    const entry = totals(row.currency);
    entry.amount += row.amount;
    entry.missing += row.missing;
    entry.known += row.known;
    entry.daily.set(row.date, (entry.daily.get(row.date) ?? 0) + row.amount);
  }
  for (const row of [...previousPayments, ...previousRefunds]) {
    const entry = totals(row.currency);
    entry.previousAmount += row.amount;
    entry.previousMissing += row.missing;
  }
  const ranked = [...money.values()]
    .map((entry) => ({
      ...entry,
      hasActivity: entry.amount !== 0 || [...entry.daily.values()].some((amount) => amount !== 0),
      hasTransactions: entry.daily.size > 0,
    }))
    .sort(moneyOrder);
  const chosen = ranked.find((entry) => entry.currency === wanted) ?? ranked[0];
  const currency = chosen?.currency ?? null;

  const byProduct = new Map<
    string,
    {
      id: string;
      name: string;
      amount: number;
      net: number;
      count: number;
      missing: number;
      newLicenses: number;
      allNewLicenses: number;
      missingRefund: boolean;
      charted: boolean;
    }
  >();
  const productOf = (id: string, name: string) => {
    const product = byProduct.get(id) ?? {
      id,
      name,
      amount: 0,
      net: 0,
      count: 0,
      missing: 0,
      newLicenses: 0,
      allNewLicenses: 0,
      missingRefund: false,
      charted: false,
    };
    byProduct.set(id, product);
    return product;
  };
  for (const row of productRows) {
    const product = productOf(row.productId, row.name);
    product.allNewLicenses += row.newLicenses;
    if (row.currency !== currency) continue;
    product.charted = true;
    product.amount += row.amount;
    product.net += row.amount;
    product.count += row.count;
    product.missing += row.missing;
    product.newLicenses += row.newLicenses;
  }
  for (const row of refundRows) {
    if (row.productId === null || row.name === null || row.currency !== currency) continue;
    const product = productOf(row.productId, row.name);
    product.charted = true;
    product.net += row.amount;
    product.missingRefund ||= row.missing > 0;
  }
  const top = [...byProduct.values()]
    .filter(
      (product) =>
        product.charted &&
        (product.net !== 0 ||
          product.missing > 0 ||
          product.missingRefund ||
          product.allNewLicenses > 0),
    )
    .sort(
      (a, b) =>
        b.net - a.net || b.allNewLicenses - a.allNewLicenses || a.name.localeCompare(b.name),
    )
    .slice(0, 5);
  const logos = new Map<string, string | null>();
  if (top.length) {
    const rows = await withProductFields(({ logoUrl }) =>
      db
        .select({ id: products.id, logoUrl })
        .from(products)
        .where(
          and(
            eq(products.sellerId, sellerId),
            inArray(
              products.id,
              top.map((product) => product.id),
            ),
          ),
        ),
    );
    for (const row of rows) logos.set(row.id, row.logoUrl);
  }

  const bucketOf = (date: string) => bucketNumber(date, unit) - bucketNumber(from, unit);
  const empty = (): AmountCount => ({ amount: 0, count: 0, missing_count: 0 });
  const buckets = splitDays(from, to, unit).map(
    (part): ChartBucket => ({
      ...part,
      new: empty(),
      renewal: empty(),
      upgrade: empty(),
      refunds: empty(),
      products: top.map(empty),
      product_refunds: top.map(() => 0),
      other: empty(),
      previous: null,
    }),
  );
  const comparedWith = (day: string) => {
    const compared = window.comparedDay(day, unit);
    return compared === undefined ? undefined : buckets[bucketOf(compared)];
  };
  for (const { date } of splitDays(previousFrom, previousTo, "day")) {
    const point = comparedWith(date);
    if (point) point.previous = { from: point.previous?.from ?? date, to: date, amount: 0 };
  }
  for (const row of [...previousPayments, ...previousRefunds]) {
    const previous = row.currency === currency ? comparedWith(row.date)?.previous : undefined;
    if (previous) previous.amount += row.amount;
  }
  const add = (target: AmountCount, amount: number, count: number, missing: number) => {
    target.amount += amount;
    target.count += count;
    target.missing_count += missing;
  };
  for (const row of kindRows) {
    const bucket = row.currency === currency ? buckets[bucketOf(row.date)] : undefined;
    if (!bucket) continue;
    add(bucket[row.kind], row.amount, row.count, row.missing);
    add(bucket.other, row.amount, row.count, row.missing);
  }
  const topIndex = new Map(top.map((product, index) => [product.id, index]));
  for (const row of refundRows) {
    const bucket = row.currency === currency ? buckets[bucketOf(row.date)] : undefined;
    if (!bucket) continue;
    add(bucket.refunds, row.amount, row.count, row.missing);
    const index = row.productId === null ? undefined : topIndex.get(row.productId);
    if (index !== undefined)
      bucket.product_refunds[index] = (bucket.product_refunds[index] ?? 0) + row.amount;
  }
  for (const row of productRows) {
    const index = topIndex.get(row.productId);
    const bucket = row.currency === currency ? buckets[bucketOf(row.date)] : undefined;
    const slot = index === undefined ? undefined : bucket?.products[index];
    if (!bucket || !slot) continue;
    add(slot, row.amount, row.count, row.missing);
    add(bucket.other, -row.amount, -row.count, -row.missing);
  }

  const kindTotal = kindRows
    .filter((row) => row.currency === currency)
    .reduce(
      (sum, row) => ({
        amount: sum.amount + row.amount,
        count: sum.count + row.count,
        missing: sum.missing + row.missing,
        newLicenses: sum.newLicenses + row.newLicenses,
      }),
      { amount: 0, count: 0, missing: 0, newLicenses: 0 },
    );
  const topTotal = top.reduce(
    (sum, product) => ({
      amount: sum.amount + product.amount,
      count: sum.count + product.count,
      missing: sum.missing + product.missing,
      newLicenses: sum.newLicenses + product.newLicenses,
    }),
    { amount: 0, count: 0, missing: 0, newLicenses: 0 },
  );

  return {
    period,
    ongoing,
    from,
    to,
    previous_from: previousFrom,
    previous_to: previousTo,
    bucket: unit,
    currencies: ranked.filter((entry) => entry.hasTransactions).map((entry) => entry.currency),
    currency,
    amount: chosen?.amount ?? 0,
    previous_amount: chosen?.previousAmount ?? 0,
    missing_count: chosen?.missing ?? 0,
    known_count: chosen?.known ?? 0,
    previous_missing_count: chosen?.previousMissing ?? 0,
    products: top.map((product) => ({
      id: product.id,
      name: product.name,
      logo_url: logos.get(product.id) ?? null,
      amount: product.amount,
      count: product.count,
      missing_count: product.missing,
      new_licenses: product.newLicenses,
    })),
    other: {
      products:
        [...byProduct.values()].filter((product) => product.count > 0).length -
        top.filter((product) => product.count > 0).length,
      amount: kindTotal.amount - topTotal.amount,
      count: kindTotal.count - topTotal.count,
      missing_count: kindTotal.missing - topTotal.missing,
      new_licenses: kindTotal.newLicenses - topTotal.newLicenses,
    },
    buckets,
  };
}

export const overviewOps = [
  defineOp({
    name: "overview.summary",
    summary: "Summarize revenue, new and valid licenses, production sites, and top products.",
    scope: "read",
    input: summaryInput,
    output: summaryOutput,
    http: { method: "GET", path: "/v1/overview" },
    handler: async (ctx, input) => ({ ...(await summarize(ctx, input)), period: input.period }),
  }),
  defineOp({
    name: "overview.attention",
    summary: "List and count the items that need the seller's attention.",
    scope: "read",
    input: z.object(brandFilter),
    output: attentionOutput,
    http: { method: "GET", path: "/v1/overview/attention" },
    handler: attention,
  }),
];

export const dashboardOverviewOps = [
  defineOp({
    name: "overview.summaryForDashboard",
    summary: "Summarize verified seller revenue, licenses, production sites, and top products.",
    scope: "read",
    input: dashboardReportInput,
    output: dashboardSummaryOutput,
    http: { method: "POST", path: "/app/ops/overview.summaryForDashboard" },
    handler: (ctx, input) => summarize(ctx, input, input.basis, input.currency),
  }),
  defineOp({
    name: "overview.validLicenseHistory",
    summary: "List the seller's daily valid-license counts, from license periods.",
    scope: "read",
    input: historyInput,
    output: historyOutput,
    http: { method: "POST", path: "/app/ops/overview.validLicenseHistory" },
    handler: async (ctx, { from, to, brand }) => ({
      daily: sampleCounts(
        await validLicenseCounts(ctx, {
          sellerId: ctx.auth.sellerId,
          brand,
          ...(await historyDays(ctx, brand, from, to)),
        }),
      ),
    }),
  }),
  defineOp({
    name: "overview.productionSiteHistory",
    summary: "List the seller's daily active production site counts, from activations.",
    scope: "read",
    input: historyInput,
    output: historyOutput,
    http: { method: "POST", path: "/app/ops/overview.productionSiteHistory" },
    handler: async (ctx, { from, to, brand }) => ({
      daily: sampleCounts(
        await productionSiteCounts(ctx, {
          sellerId: ctx.auth.sellerId,
          brand,
          ...(await historyDays(ctx, brand, from, to)),
        }),
      ),
    }),
  }),
  defineOp({
    name: "overview.chart",
    summary:
      "Chart the seller's revenue per day, week or month by payment kind and by top product, beside the period before.",
    scope: "read",
    input: chartInput,
    output: chartOutput,
    http: { method: "POST", path: "/app/ops/overview.chart" },
    handler: chart,
  }),
];
