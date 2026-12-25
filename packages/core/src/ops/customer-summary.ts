import { and, eq, or, type SQLWrapper, sql } from "drizzle-orm";
import { z } from "zod";
import { customers, payments, products } from "../db/schema";
import { normalizeKey } from "../licenses/access";
import { keepsSalesOnly, salesOnlyPlanId } from "../licenses/sales-only";
import type { OpContext } from "./context";
import { paymentOfBrand, reportBasis, revenueScope } from "./seller-revenue";
import { currency, id, timestamps } from "./shared";

export const customerOut = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  country: z.string().nullable(),
  ...timestamps,
});

export const customerMatch = z.enum(["email", "name", "key"]);
export const customerQuery = z.string().trim().min(3).max(320);

export function containsText(column: SQLWrapper, value: string) {
  return sql`instr(lower(${column}), lower(${value})) > 0`;
}

export function customerSearchTerms(q: string) {
  const lower = q.toLowerCase();
  const titleAfterFirst = lower.replace(/[\s-]\p{L}/gu, (wordStart) => wordStart.toUpperCase());
  const title = titleAfterFirst.replace(/^\p{L}/u, (letter) => letter.toUpperCase());
  const nameForms = new Set([q, lower, q.toUpperCase(), title, titleAfterFirst]);
  return {
    normalizedKey: normalizeKey(q),
    email: containsText(customers.email, lower),
    name: or(...Array.from(nameForms, (form) => containsText(customers.name, form))),
  };
}

const customerStatus = z.enum(["active", "past_due", "paused", "canceled", "ended", "none"]);
const sortOrder = z.enum(["activity", "payments", "licenses", "revenue"]);
const cursor = z.object({ id: id("customer"), value: z.union([z.string(), z.int()]) });

export const dashboardCustomersInput = z
  .object({
    customer: id("customer").optional(),
    brand: id("brand").optional(),
    product: id("product").optional(),
    status: customerStatus.optional(),
    q: customerQuery.optional(),
    sort: sortOrder.default("activity"),
    basis: reportBasis.default("net"),
    currency: currency.optional(),
    before: cursor.optional(),
    limit: z.int().min(1).max(200).default(50),
  })
  .refine(({ sort, currency }) => (sort === "revenue") === (currency !== undefined), {
    path: ["currency"],
    message: "Specify a currency when sorting by revenue.",
  })
  .refine(
    ({ sort, before }) =>
      before === undefined || (typeof before.value === "string") === (sort === "activity"),
    { path: ["before"], message: "The cursor must match the sort order." },
  );

const summary = customerOut.extend({
  status: customerStatus,
  activity_at: z.string(),
  payment_count: z.int().nonnegative(),
  license_count: z.int().nonnegative(),
  revenue: z.array(
    z.object({ currency, amount: z.int(), missing_count: z.int(), known_count: z.int() }),
  ),
  matched: customerMatch.nullable(),
  license_id: z.string().nullable(),
  license_key: z.string().nullable(),
});

export const dashboardCustomersOutput = z.object({
  customers: z.array(summary),
  currencies: z.array(currency),
  next_cursor: cursor.nullable(),
  exact_license_id: z.string().nullable(),
  query_has_key_match: z.boolean(),
});

export type DashboardCustomersInput = z.input<typeof dashboardCustomersInput>;
export type DashboardCustomersOutput = z.output<typeof dashboardCustomersOutput>;

type CustomerSummaryRow = Omit<z.output<typeof summary>, "revenue"> & {
  revenue_json: string;
  sort_value: string | number;
};

async function sellsWithoutLicense({ db, d1, auth: { sellerId } }: OpContext) {
  if (!(await keepsSalesOnly(d1))) return false;
  const [product] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.sellerId, sellerId), eq(products.salesOnly, true)))
    .limit(1);
  return product !== undefined;
}

export async function readCustomerSummaries(
  ctx: OpContext,
  {
    customer,
    brand,
    product,
    status,
    q,
    basis,
    sort,
    currency,
    before,
    limit,
  }: z.output<typeof dashboardCustomersInput>,
): Promise<DashboardCustomersOutput> {
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const search = q === undefined ? undefined : customerSearchTerms(q);
  const key = search && search.normalizedKey.length >= 3 ? search.normalizedKey : undefined;
  const { adjustmentRows, paymentAmount, paymentConfirmed } = await revenueScope(
    ctx,
    undefined,
    undefined,
    basis,
  );
  const paymentDebits = sql`FROM (${adjustmentRows(sql`${payments.id}`).getSQL()}) r
    WHERE r.currency = ${payments.currency}`;
  const paymentScope = sql`
    JOIN connections ON connections.id = payments.connection_id
      AND connections.seller_id = payments.seller_id
    WHERE payments.seller_id = ${sellerId} ${brand ? sql`AND ${paymentOfBrand(brand)}` : sql.empty()}`;
  // The payments that paymentOfBrand picks, read from the brand's licenses. Looking up the license
  // of every payment of the seller takes several times longer.
  const brandPayments = sql`
      SELECT payments.customer_id, payments.currency, payments.paid_at
      FROM licenses CROSS JOIN payments ON payments.license_id = licenses.id
      WHERE licenses.seller_id = ${sellerId} AND payments.seller_id = ${sellerId}
        AND licenses.product_id IN (
          SELECT id FROM products WHERE seller_id = ${sellerId} AND brand_id = ${brand})
      UNION ALL
      SELECT payments.customer_id, payments.currency, payments.paid_at
      FROM connections CROSS JOIN payments ON payments.connection_id = connections.id
      WHERE connections.seller_id = ${sellerId} AND connections.brand_id = ${brand}
        AND payments.seller_id = ${sellerId} AND payments.license_id IS NULL`;
  const scoped = sql`
    scoped_licenses AS NOT MATERIALIZED (
      SELECT l.* FROM licenses l
      JOIN products p ON p.id = l.product_id AND p.seller_id = l.seller_id
      WHERE l.seller_id = ${sellerId} ${brand ? sql`AND p.brand_id = ${brand}` : sql.empty()}
    ),
    scoped_payments AS NOT MATERIALIZED (
      ${
        brand && !customer
          ? brandPayments
          : sql`SELECT payments.customer_id, payments.currency, payments.paid_at
      FROM payments ${paymentScope}`
      }
    )`;
  const productClause = product ? sql`AND l.product_id = ${product}` : sql.empty();
  const licenseMatch = key ? sql`instr(l.key_normalized, ${key}) > 0 ${productClause}` : sql`0`;
  const matchingLicense = key
    ? sql`SELECT l.id FROM scoped_licenses l
          WHERE l.customer_id = customers.id AND ${licenseMatch}
          ORDER BY (l.key_normalized = ${key}) DESC, l.created_at DESC, l.id DESC LIMIT 1`
    : sql`NULL`;

  const totals = brand
    ? {
        cte: sql`totals AS MATERIALIZED (
        SELECT customer_id, max(paid_at) AS activity_at, count(*) AS payment_count
        FROM scoped_payments ${customer ? sql`WHERE customer_id = ${customer}` : sql.empty()}
        GROUP BY customer_id
      ),`,
        join: sql`LEFT JOIN totals ON totals.customer_id = customers.id`,
        activityAt: sql`totals.activity_at`,
        paymentCount: sql`coalesce(totals.payment_count, 0)`,
      }
    : {
        cte: sql.empty(),
        join: sql.empty(),
        // Without statistics, SQLite can choose the seller-wide paid-time index for MAX.
        activityAt: sql`(SELECT max(payments.paid_at) FROM payments
          INDEXED BY payments_customer_idx ${paymentScope} AND payments.customer_id = customers.id)`,
        paymentCount: sql`(SELECT count(*) FROM scoped_payments p WHERE p.customer_id = customers.id)`,
      };
  const sales = (await sellsWithoutLicense(ctx))
    ? sql`FROM payments ${paymentScope} AND payments.customer_id = customers.id
        AND ${salesOnlyPlanId()} IS NOT NULL`
    : undefined;
  const subscriptionStatuses = sql`SELECT s.status FROM scoped_licenses l
    JOIN subscriptions s ON s.license_id = l.id AND s.seller_id = ${sellerId}
    WHERE l.customer_id = customers.id`;
  const sortValue = {
    activity: sql`activity_at`,
    payments: sql`payment_count`,
    licenses: sql`license_count`,
    revenue: sql`coalesce((SELECT sum(p.net_amount) FROM net_payments p
      WHERE p.customer_id = eligible.id AND p.currency = ${currency ?? null}), 0)`,
  }[sort];

  const [rows, currencies, keyMatches] = await Promise.all([
    db.all<CustomerSummaryRow>(sql`
      WITH ${scoped}, ${totals.cte}
      net_payments AS NOT MATERIALIZED (
        SELECT payments.customer_id, payments.currency,
          coalesce(${paymentAmount}, 0) - coalesce((SELECT sum(debit) ${paymentDebits}), 0) AS net_amount,
          (${paymentConfirmed} IS NULL) + (SELECT count(*) - count(confirmed) ${paymentDebits}) AS missing_count,
          (${paymentConfirmed} IS NOT NULL) + (SELECT count(confirmed) ${paymentDebits}) AS known_count
        FROM payments INDEXED BY payments_customer_idx ${paymentScope}
      ),
      eligible AS NOT MATERIALIZED (
        SELECT customers.id, customers.email, customers.name, customers.country,
          customers.created_at, customers.updated_at,
          coalesce(${totals.activityAt}, customers.created_at) AS activity_at,
          ${totals.paymentCount} AS payment_count,
          (SELECT count(*) FROM scoped_licenses l WHERE l.customer_id = customers.id) AS license_count,
          coalesce((SELECT status FROM (${subscriptionStatuses}
            ${
              sales
                ? sql`UNION ALL SELECT s.status FROM subscriptions s
              WHERE s.license_id IS NULL AND (s.connection_id, s.external_subscription_id) IN (
                SELECT payments.connection_id, payments.external_subscription_id ${sales})`
                : sql.empty()
            })
            ORDER BY CASE status
              WHEN 'active' THEN 0 WHEN 'past_due' THEN 1 WHEN 'paused' THEN 2
              WHEN 'canceled' THEN 3 WHEN 'ended' THEN 4 END
            LIMIT 1), 'none') AS status,
          ${
            search
              ? sql`CASE WHEN ${search.email} THEN 'email' WHEN ${search.name} THEN 'name'
            ELSE 'key' END`
              : sql`NULL`
          } AS matched,
          m.id AS license_id, m.key AS license_key
        FROM customers
        LEFT JOIN licenses m ON m.id = (${matchingLicense})
        ${totals.join}
        WHERE customers.seller_id = ${sellerId}
          ${customer ? sql`AND customers.id = ${customer}` : sql.empty()}
          ${
            product
              ? sql`AND (EXISTS (SELECT 1 FROM scoped_licenses l
            WHERE l.customer_id = customers.id ${productClause})
            ${
              sales
                ? sql`OR EXISTS (SELECT 1 ${sales} AND EXISTS (SELECT 1 FROM plans
              WHERE plans.id = ${salesOnlyPlanId()} AND plans.product_id = ${product}))`
                : sql.empty()
            })`
              : sql.empty()
          }
          ${
            brand && !customer && !product
              ? sql`AND (
            EXISTS (SELECT 1 FROM scoped_licenses l WHERE l.customer_id = customers.id)
            OR totals.customer_id IS NOT NULL
          )`
              : sql.empty()
          }
          ${search ? sql`AND (${search.email} OR ${search.name} OR m.id IS NOT NULL)` : sql.empty()}
      ),
      ordered AS NOT MATERIALIZED (
        SELECT eligible.*, ${sortValue} AS sort_value FROM eligible
        ${status ? sql`WHERE status = ${status}` : sql.empty()}
      ),
      page AS (
        SELECT * FROM ordered
        ${before ? sql`WHERE (sort_value, id) < (${before.value}, ${before.id})` : sql.empty()}
        ORDER BY sort_value DESC, id DESC LIMIT ${limit + 1}
      )
      SELECT page.*, (SELECT json_group_array(json_object(
          'currency', currency, 'amount', amount, 'missing_count', missing_count, 'known_count', known_count))
        FROM (SELECT p.currency, coalesce(sum(p.net_amount), 0) AS amount,
          sum(p.missing_count) AS missing_count, sum(p.known_count) AS known_count FROM net_payments p
          WHERE p.customer_id = page.id GROUP BY p.currency ORDER BY p.currency)
      ) AS revenue_json
      FROM page ORDER BY sort_value DESC, id DESC`),
    before || customer
      ? []
      : db.all<{ currency: string }>(sql`WITH ${scoped}
        SELECT DISTINCT currency FROM scoped_payments WHERE customer_id IS NOT NULL ORDER BY currency`),
    key && !before
      ? db.get<{ exact: string | null; matches: number }>(sql`WITH ${scoped}
        SELECT max(CASE WHEN l.key_normalized = ${key} THEN l.id END) AS exact, count(*) AS matches
        FROM scoped_licenses l WHERE ${licenseMatch}`)
      : undefined,
  ]);
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  return {
    customers: rows.slice(0, limit).map(({ revenue_json, sort_value: _sortValue, ...row }) => ({
      ...row,
      revenue: JSON.parse(revenue_json),
    })),
    currencies: currencies.map(({ currency }) => currency),
    next_cursor: last ? { id: last.id, value: last.sort_value } : null,
    exact_license_id: keyMatches?.exact ?? null,
    query_has_key_match: (keyMatches?.matches ?? 0) > 0,
  };
}
