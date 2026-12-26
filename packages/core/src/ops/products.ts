import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { changeProductLogo } from "../brands/logo";
import { connections, payments, products } from "../db/schema";
import { newId } from "../ids";
import { licenseHistory } from "../licenses/history";
import { paidProductId } from "../licenses/sales-only";
import { importPolarSales } from "../providers/polar/import-sales";
import type { OpContext } from "./context";
import { moneyOrder, newLicenseCount, paidDay } from "./overview";
import { defineOp, Refusal } from "./registry";
import { sampleCounts, sparklineBucket, splitDays } from "./report-buckets";
import {
  dashboardPeriod,
  dashboardWindow,
  reportDates,
  wholeRange,
  wholeRangeMessage,
} from "./report-period";
import { reportBasis, revenueScope } from "./seller-revenue";
import {
  currency as currencyCode,
  definedOnly,
  findBrand,
  findPaymentConnection,
  findProduct,
  id,
  missingProductColumn,
  nowIso,
  productColumns,
  ref,
  slug,
  timestamps,
  unique,
  withProductFields,
} from "./shared";

const keyPrefix = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{1,7}$/, "2 to 8 upper-case letters or digits, starting with a letter");
const instructionsInput = z.string().trim().max(2000).nullable().optional();

function rethrowProductWriteError(error: unknown): never {
  const missing = missingProductColumn(error);
  if (missing === "keyVisible") {
    throw new Refusal(
      "key_visibility_unavailable",
      "Key visibility is temporarily unavailable",
      503,
    );
  }
  if (missing === "installInstructions") {
    throw new Refusal(
      "install_instructions_unavailable",
      "Installation instructions are temporarily unavailable",
      503,
    );
  }
  if (missing === "activateInstructions") {
    throw new Refusal(
      "activate_instructions_unavailable",
      "Activation instructions are temporarily unavailable",
      503,
    );
  }
  if (missing === "salesOnly") {
    throw new Refusal(
      "sales_only_unavailable",
      "Sales-only products are temporarily unavailable",
      503,
    );
  }
  throw error;
}

const salesOnlyInput = z
  .boolean()
  .optional()
  .describe(
    "Record sales without issuing licenses. Refused while the product has licenses, shares a bundle, or is mapped to a provider other than Polar.",
  );

const salesOnlyConflicts = {
  licenses:
    "This product has licenses, so it cannot switch to sales only. Create another product for sales without licenses",
  bundle: "Remove this product from its bundles before switching it to sales only",
  provider: "Only Polar sales can be recorded without a license. Remove the other price mappings",
};

function salesOnlyConflict(sellerId: string, productId: string) {
  return sql<keyof typeof salesOnlyConflicts | null>`CASE
    WHEN EXISTS (SELECT 1 FROM licenses WHERE seller_id = ${sellerId} AND product_id = ${productId})
      THEN 'licenses'
    WHEN EXISTS (SELECT 1 FROM plan_grants g JOIN plans p ON p.id = g.plan_id
      WHERE ${productId} IN (g.product_id, p.product_id) AND g.product_id <> p.product_id)
      THEN 'bundle'
    WHEN EXISTS (SELECT 1 FROM provider_prices price JOIN plans p ON p.id = price.plan_id
      JOIN connections c ON c.id = price.connection_id
      WHERE p.product_id = ${productId} AND c.provider <> 'polar')
      THEN 'provider' END`;
}

const productOut = z.object({
  id: z.string(),
  brand_id: z.string(),
  slug: z.string(),
  name: z.string(),
  key_prefix: z.string().nullable(),
  key_visible: z.boolean().optional(),
  install_instructions: z.string().nullable(),
  activate_instructions: z.string().nullable(),
  logo_url: z.url().nullable(),
  sales_only: z.boolean().describe("true records sales without issuing licenses"),
  ...timestamps,
});

function toProduct(
  row: Awaited<ReturnType<typeof findProduct>>,
  includeVisibility?: boolean,
): z.input<typeof productOut> {
  return {
    id: row.id,
    brand_id: row.brandId,
    slug: row.slug,
    name: row.name,
    key_prefix: row.keyPrefix,
    ...(includeVisibility ? { key_visible: row.keyVisible } : {}),
    install_instructions: row.installInstructions,
    activate_instructions: row.activateInstructions,
    logo_url: row.logoUrl,
    sales_only: row.salesOnly,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export const productOps = [
  defineOp({
    name: "products.list",
    summary: "List products, optionally of one brand.",
    scope: "read",
    input: z.object({ brand: ref("brand").optional() }),
    output: z.object({ products: z.array(productOut) }),
    http: { method: "GET", path: "/v1/products" },
    handler: async (ctx, input) => {
      const brandId = input.brand === undefined ? null : (await findBrand(ctx, input.brand)).id;
      const rows = await withProductFields((fields) =>
        ctx.db
          .select({ ...productColumns, ...fields })
          .from(products)
          .where(
            and(
              eq(products.sellerId, ctx.auth.sellerId),
              brandId === null ? undefined : eq(products.brandId, brandId),
            ),
          )
          .orderBy(asc(products.slug)),
      );
      return { products: rows.map((row) => toProduct(row, ctx.includeKeyVisibility)) };
    },
  }),
  defineOp({
    name: "products.get",
    summary: "Get one product by id or slug.",
    scope: "read",
    input: z.object({ product: ref("product") }),
    output: productOut,
    http: { method: "GET", path: "/v1/products/{product}" },
    handler: async (ctx, input) =>
      toProduct(await findProduct(ctx, input.product), ctx.includeKeyVisibility),
  }),
  defineOp({
    name: "products.create",
    summary: "Create a product of a brand. The slug is unique per seller.",
    scope: "admin",
    input: z.object({
      brand: ref("brand"),
      slug,
      name: z.string().min(1).max(120),
      key_prefix: keyPrefix.nullable().optional(),
      key_visible: z.boolean().optional(),
      install_instructions: instructionsInput,
      activate_instructions: instructionsInput,
      sales_only: salesOnlyInput,
    }),
    output: productOut,
    http: { method: "POST", path: "/v1/products" },
    handler: async (ctx, input) => {
      const brand = await findBrand(ctx, input.brand);
      const id = newId("prd");
      const install = input.install_instructions;
      const activate = input.activate_instructions || null;
      await unique(
        ctx.db.run(sql`
          INSERT INTO ${products} (id, seller_id, brand_id, slug, name, key_prefix
            ${install == null ? sql`` : sql`, install_instructions`}
            ${activate === null ? sql`` : sql`, activate_instructions`}
            ${input.key_visible === false ? sql`, key_visible` : sql``}
            ${input.sales_only ? sql`, sales_only` : sql``})
          VALUES (${id}, ${ctx.auth.sellerId}, ${brand.id}, ${input.slug}, ${input.name},
            ${input.key_prefix ?? null}
            ${install == null ? sql`` : sql`, ${install}`}
            ${activate === null ? sql`` : sql`, ${activate}`}
            ${input.key_visible === false ? sql`, 0` : sql``}
            ${input.sales_only ? sql`, 1` : sql``})
        `),
        `A product with slug "${input.slug}" already exists`,
      ).catch(rethrowProductWriteError);
      return toProduct(
        await findProduct(ctx, id),
        ctx.includeKeyVisibility || input.key_visible !== undefined,
      );
    },
  }),
  defineOp({
    name: "products.update",
    summary:
      "Change a product's name, key prefix, buyer instructions, key visibility, or whether it only records sales.",
    scope: "admin",
    input: z.object({
      product: ref("product"),
      name: z.string().min(1).max(120).optional(),
      key_prefix: keyPrefix.nullable().optional(),
      key_visible: z.boolean().optional(),
      install_instructions: instructionsInput,
      activate_instructions: instructionsInput,
      sales_only: salesOnlyInput,
    }),
    output: productOut,
    http: { method: "PATCH", path: "/v1/products/{product}" },
    handler: async (ctx, input) => {
      const row = await findProduct(ctx, input.product);
      const set = definedOnly({
        name: input.name,
        keyPrefix: input.key_prefix,
        keyVisible: input.key_visible,
        installInstructions: input.install_instructions,
        activateInstructions:
          input.activate_instructions === undefined
            ? undefined
            : input.activate_instructions || null,
        salesOnly: input.sales_only === row.salesOnly ? undefined : input.sales_only,
      });
      const conflict = set.salesOnly
        ? salesOnlyConflict(ctx.auth.sellerId, row.id)
        : sql<null>`NULL`;
      const now = nowIso(ctx);
      const updatedAt = sql`max(
        ${now},
        coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', ${products.updatedAt}, '+0.001 seconds'), ${now})
      )`;
      while (Object.keys(set).length > 0) {
        try {
          const [updated] = await ctx.db
            .update(products)
            .set({ ...set, updatedAt })
            .where(and(eq(products.id, row.id), sql`${conflict} IS NULL`))
            .returning({ id: products.id });
          if (updated) break;
          const found = await ctx.db.get<{ reason: keyof typeof salesOnlyConflicts | null }>(
            sql`SELECT ${conflict} AS reason`,
          );
          throw new Refusal("conflict", salesOnlyConflicts[found?.reason ?? "licenses"], 409);
        } catch (error) {
          const field = missingProductColumn(error);
          if (field === "keyVisible" && set.keyVisible === true) {
            delete set.keyVisible;
            continue;
          }
          if (!field || field === "logoUrl" || set[field] !== null) {
            rethrowProductWriteError(error);
          }
          delete set[field];
        }
      }
      return toProduct(
        await findProduct(ctx, row.id),
        ctx.includeKeyVisibility || input.key_visible !== undefined,
      );
    },
  }),
  defineOp({
    name: "products.importPolarSales",
    summary:
      "Record a page of a sales-only product's past Polar orders, with their customers, refunds and subscriptions. Sends no notifications and can be repeated. Continue with next_page until it is null.",
    scope: "admin",
    input: z.object({
      product: ref("product"),
      connection: id("Polar connection"),
      page: z.int().min(1).max(100_000).default(1),
    }),
    output: z.object({
      imported: z.int().describe("orders on this page that Ownkey did not have"),
      next_page: z.int().nullable(),
    }),
    http: { method: "POST", path: "/v1/products/{product}/import-polar-sales" },
    handler: async (ctx, input) => {
      const product = await findProduct(ctx, input.product);
      const connection = await findPaymentConnection(ctx, input.connection);
      if (!product.salesOnly) {
        throw new Refusal("conflict", "Only a sales-only product imports past Polar sales", 409);
      }
      if (connection.provider !== "polar") {
        throw new Refusal("invalid_input", "Choose a Polar connection", 400);
      }
      if (ctx.providerMode !== undefined && connection.mode !== ctx.providerMode) {
        throw new Refusal("invalid_input", "This environment uses sandbox connections only", 400);
      }
      const { imported, nextPage } = await importPolarSales(
        ctx,
        connection,
        product.id,
        input.page,
      );
      return { imported, next_page: nextPage };
    },
  }),
  defineOp({
    name: "products.uploadLogo",
    summary:
      "Upload a PNG, JPEG or WebP logo, up to 1 MB, if the product still has the supplied updated_at.",
    scope: "admin",
    input: z.object({ product: ref("product"), expected_updated_at: z.string().min(1).max(50) }),
    output: productOut,
    http: { method: "PUT", path: "/v1/products/{product}/logo" },
    upload: true,
    mcp: false,
    handler: async (ctx, input, upload) =>
      toProduct(
        await changeProductLogo(
          ctx,
          await findProduct(ctx, input.product),
          input.expected_updated_at,
          upload,
        ),
        ctx.includeKeyVisibility,
      ),
  }),
  defineOp({
    name: "products.removeLogo",
    summary: "Remove the current product logo if the product still has the supplied updated_at.",
    scope: "admin",
    input: z.object({ product: ref("product"), expected_updated_at: z.string().min(1).max(50) }),
    output: productOut,
    http: { method: "DELETE", path: "/v1/products/{product}/logo" },
    handler: async (ctx, input) =>
      toProduct(
        await changeProductLogo(
          ctx,
          await findProduct(ctx, input.product),
          input.expected_updated_at,
          null,
        ),
        ctx.includeKeyVisibility,
      ),
  }),
];

const statsInput = z
  .object({
    period: dashboardPeriod,
    ...reportDates,
    brand: id("brand").optional(),
    basis: reportBasis.default("net"),
    currency: currencyCode.optional(),
  })
  .refine(wholeRange, wholeRangeMessage);
const statsOutput = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  currency: z.string().nullable(),
  currencies: z.array(z.string()),
  products: z.array(
    z.object({
      id: z.string(),
      revenue: z.int(),
      missing_count: z.int(),
      known_count: z.int(),
      new_licenses: z.int(),
      valid_licenses: z.int(),
      daily: z.array(z.object({ date: z.iso.date(), revenue: z.int(), valid: z.int() })),
    }),
  ),
});

async function productStats(
  ctx: OpContext,
  { brand, basis, currency: wanted, ...chosen }: z.output<typeof statsInput>,
): Promise<z.output<typeof statsOutput>> {
  const {
    db,
    auth: { sellerId },
  } = ctx;
  const now = nowIso(ctx);
  const { from, to, previousFrom, previousTo } = await dashboardWindow(ctx, brand, chosen);
  const {
    adjustments,
    paymentTotals,
    refundTotals,
    refundedDay,
    paymentConnection,
    refundConnection,
    paymentWindow,
    refundWindow,
  } = await revenueScope(ctx, brand, undefined, basis);
  const productOfPayment = and(eq(products.id, paidProductId), eq(products.sellerId, sellerId));
  const currencyPayments = (start: string, end: string) =>
    db
      .select({
        date: paidDay,
        currency: payments.currency,
        ...paymentTotals,
      })
      .from(payments)
      .innerJoin(connections, paymentConnection)
      .where(paymentWindow(start, end))
      .groupBy(paidDay, payments.currency);
  const currencyRefunds = (start: string, end: string) =>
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

  const [catalog, current, currentRefunds, previous, previousRefunds, sales, returns] =
    await db.batch([
      db
        .select({ id: products.id })
        .from(products)
        .where(
          and(
            eq(products.sellerId, sellerId),
            brand === undefined ? undefined : eq(products.brandId, brand),
          ),
        )
        .orderBy(asc(products.id)),
      currencyPayments(from, to),
      currencyRefunds(from, to),
      currencyPayments(previousFrom, previousTo),
      currencyRefunds(previousFrom, previousTo),
      db
        .select({
          productId: products.id,
          date: paidDay,
          currency: payments.currency,
          ...paymentTotals,
          newLicenses: newLicenseCount,
        })
        .from(payments)
        .innerJoin(connections, paymentConnection)
        .innerJoin(products, productOfPayment)
        .where(paymentWindow(from, to))
        .groupBy(products.id, paidDay, payments.currency),
      db
        .with(adjustments)
        .select({
          productId: products.id,
          date: refundedDay,
          currency: adjustments.currency,
          ...refundTotals,
        })
        .from(adjustments)
        .innerJoin(connections, refundConnection)
        .innerJoin(
          payments,
          and(eq(payments.id, adjustments.paymentId), eq(payments.sellerId, sellerId)),
        )
        .innerJoin(products, productOfPayment)
        .where(refundWindow(from, to))
        .groupBy(products.id, refundedDay, adjustments.currency),
    ]);

  const money = new Map<
    string,
    {
      currency: string;
      amount: number;
      previousAmount: number;
      missing: number;
      daily: Map<string, number>;
    }
  >();
  const entry = (currency: string) => {
    const found = money.get(currency) ?? {
      currency,
      amount: 0,
      previousAmount: 0,
      missing: 0,
      daily: new Map<string, number>(),
    };
    money.set(currency, found);
    return found;
  };
  for (const row of [...current, ...currentRefunds]) {
    const found = entry(row.currency);
    found.amount += row.amount;
    found.missing += row.missing;
    found.daily.set(row.date, (found.daily.get(row.date) ?? 0) + row.amount);
  }
  for (const row of [...previous, ...previousRefunds]) {
    entry(row.currency).previousAmount += row.amount;
  }
  const ranked = [...money.values()]
    .map((found) => ({
      ...found,
      hasActivity: found.amount !== 0 || [...found.daily.values()].some((amount) => amount !== 0),
      hasTransactions: found.daily.size > 0,
    }))
    .sort(moneyOrder);
  const currencies = ranked.filter((entry) => entry.hasTransactions).map((entry) => entry.currency);
  const currency =
    (wanted && currencies.includes(wanted) ? wanted : currencies[0]) ?? ranked[0]?.currency ?? null;

  const history = await licenseHistory(
    ctx,
    { sellerId, brand, from: from.slice(0, 10), to: to.slice(0, 10), now },
    { series: ["valid"] },
  );
  const index = new Map(history.days.map((date, position) => [date, position]));
  const rows = new Map(
    catalog.map(({ id: productId }) => [
      productId,
      { revenue: history.days.map(() => 0), missing: 0, known: 0, newLicenses: 0 },
    ]),
  );
  for (const row of sales) {
    const product = rows.get(row.productId);
    if (product) product.newLicenses += row.newLicenses;
  }
  for (const row of [...sales, ...returns]) {
    const product = rows.get(row.productId);
    const position = index.get(row.date);
    if (!product) continue;
    if (row.currency !== currency || position === undefined) continue;
    product.missing += row.missing;
    product.known += row.known;
    product.revenue[position] = (product.revenue[position] ?? 0) + row.amount;
  }

  const points = splitDays(from, to, sparklineBucket(from, to));
  return {
    from: history.days[0] ?? from.slice(0, 10),
    to: to.slice(0, 10),
    currency,
    currencies,
    products: [...rows].map(([productId, { revenue, missing, known, newLicenses }]) => {
      const valid = history.byProduct.get(productId)?.valid ?? history.days.map(() => 0);
      const counts = sampleCounts(
        history.days.map((date, position) => ({ date, count: valid[position] ?? 0 })),
      );
      return {
        id: productId,
        revenue: revenue.reduce((sum, amount) => sum + amount, 0),
        missing_count: missing,
        known_count: known,
        new_licenses: newLicenses,
        valid_licenses: valid.at(-1) ?? 0,
        daily: points.map(({ date, days }, position) => {
          const start = index.get(date) ?? 0;
          return {
            date,
            revenue: revenue.slice(start, start + days).reduce((sum, amount) => sum + amount, 0),
            valid: counts[position]?.count ?? 0,
          };
        }),
      };
    }),
  };
}

export const dashboardProductOps = [
  defineOp({
    name: "products.statsForDashboard",
    summary: "Sum each product's revenue, new licenses and valid licenses over a period, per day.",
    scope: "read",
    input: statsInput,
    output: statsOutput,
    http: { method: "POST", path: "/app/ops/products.statsForDashboard" },
    handler: productStats,
  }),
];
