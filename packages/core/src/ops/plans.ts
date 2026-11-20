import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { planGrants, plans, products, providerPrices } from "../db/schema";
import { newId } from "../ids";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import {
  chunks,
  currency,
  definedOnly,
  findPaymentConnection,
  findPlan,
  findProduct,
  id,
  money,
  nowIso,
  ref,
  timestamps,
  unique,
} from "./shared";

const interval = z.enum(["month", "year"]);
const kind = z.enum(["single", "bundle"]);
const downloads = z.enum(["while_paid", "lifetime"]);
const limit = z.int().min(1).max(100_000);

const providerPriceOut = z.object({
  id: z.string(),
  connection_id: z.string(),
  kind: z.enum(["new", "renewal", "locked"]),
  amount: z.int(),
  currency: z.string(),
  interval: interval.nullable(),
  interval_count: z.int().nullable(),
  external_product_id: z.string().nullable(),
  external_price_id: z.string().nullable(),
});

const planOut = z.object({
  id: z.string(),
  product_id: z.string(),
  name: z.string(),
  kind,
  activation_limit: z.int().nullable(),
  free_sites: z.int(),
  interval: interval.nullable(),
  interval_count: z.int(),
  downloads,
  support_interval: interval.nullable(),
  support_interval_count: z.int().nullable(),
  price_amount: z.int().nullable(),
  renewal_amount: z.int().nullable(),
  currency: z.string().nullable(),
  grants: z.array(z.string()).describe("ids of the products this plan grants"),
  provider_prices: z.array(providerPriceOut),
  ...timestamps,
});

const fields = {
  name: z.string().min(1).max(120),
  kind,
  activation_limit: limit.nullable().describe("null = unlimited, applied per granted product"),
  free_sites: z.int().min(0).max(1000),
  interval: interval.nullable().describe("null = lifetime"),
  interval_count: z.int().min(1).max(36),
  downloads,
  support_interval: interval.nullable(),
  support_interval_count: z.int().min(1).max(36).nullable(),
  price_amount: money.nullable(),
  renewal_amount: money.nullable(),
  currency: currency.nullable(),
};

type PlanRow = typeof plans.$inferSelect;
type PriceRow = typeof providerPrices.$inferSelect;

function toPlan(row: PlanRow, grants: string[], prices: PriceRow[]): z.input<typeof planOut> {
  return {
    id: row.id,
    product_id: row.productId,
    name: row.name,
    kind: row.kind,
    activation_limit: row.activationLimit,
    free_sites: row.freeSites,
    interval: row.interval,
    interval_count: row.intervalCount,
    downloads: row.downloads,
    support_interval: row.supportInterval,
    support_interval_count: row.supportIntervalCount,
    price_amount: row.priceAmount,
    renewal_amount: row.renewalAmount,
    currency: row.currency,
    grants,
    provider_prices: prices.map((p) => ({
      id: p.id,
      connection_id: p.connectionId,
      kind: p.kind,
      amount: p.amount,
      currency: p.currency,
      interval: p.interval,
      interval_count: p.intervalCount,
      external_product_id: p.externalProductId,
      external_price_id: p.externalPriceId,
    })),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

async function loadPlans(ctx: OpContext, rows: PlanRow[]) {
  const grants: { planId: string; productId: string }[] = [];
  const prices: PriceRow[] = [];
  for (const ids of chunks(
    rows.map((r) => r.id),
    1,
  )) {
    grants.push(
      ...(await ctx.db
        .select({ planId: planGrants.planId, productId: planGrants.productId })
        .from(planGrants)
        .where(and(eq(planGrants.sellerId, ctx.auth.sellerId), inArray(planGrants.planId, ids)))
        .orderBy(asc(planGrants.productId))),
    );
    prices.push(
      ...(await ctx.db
        .select()
        .from(providerPrices)
        .where(
          and(eq(providerPrices.sellerId, ctx.auth.sellerId), inArray(providerPrices.planId, ids)),
        )
        .orderBy(asc(providerPrices.id))),
    );
  }
  return rows.map((row) =>
    toPlan(
      row,
      grants.filter((g) => g.planId === row.id).map((g) => g.productId),
      prices.filter((p) => p.planId === row.id),
    ),
  );
}

async function loadPlan(ctx: OpContext, planId: string) {
  const [plan] = await loadPlans(ctx, [await findPlan(ctx, planId)]);
  return plan as z.input<typeof planOut>;
}

function checkPrices(
  plan: Partial<Record<"price_amount" | "renewal_amount" | "currency", unknown>>,
) {
  const priced = plan.price_amount != null || plan.renewal_amount != null;
  if (priced && plan.currency == null) {
    throw new Refusal("invalid_input", "currency: required with a price", 400);
  }
}

function planColumns(
  input: { [K in keyof typeof fields]?: z.output<(typeof fields)[K]> | undefined },
) {
  return definedOnly({
    name: input.name,
    kind: input.kind,
    activationLimit: input.activation_limit,
    freeSites: input.free_sites,
    interval: input.interval,
    intervalCount: input.interval_count,
    downloads: input.downloads,
    supportInterval: input.support_interval,
    supportIntervalCount: input.support_interval_count,
    priceAmount: input.price_amount,
    renewalAmount: input.renewal_amount,
    currency: input.currency,
  });
}

async function createPlan(
  ctx: OpContext,
  productId: string,
  input: z.output<z.ZodObject<typeof fields>>,
): Promise<string> {
  checkPrices(input);
  const planId = newId("pln");
  await ctx.db.batch([
    ctx.db.insert(plans).values({
      id: planId,
      sellerId: ctx.auth.sellerId,
      productId,
      ...planColumns(input),
      name: input.name,
    }),
    ctx.db.insert(planGrants).values({
      id: newId("pgr"),
      sellerId: ctx.auth.sellerId,
      planId,
      productId,
    }),
  ]);
  return planId;
}

export const planOps = [
  defineOp({
    name: "plans.list",
    summary:
      "List plans with their granted products and provider prices, optionally of one product.",
    scope: "read",
    input: z.object({ product: ref("product").optional() }),
    output: z.object({ plans: z.array(planOut) }),
    http: { method: "GET", path: "/v1/plans" },
    handler: async (ctx, input) => {
      const productId =
        input.product === undefined ? null : (await findProduct(ctx, input.product)).id;
      const rows = await ctx.db
        .select()
        .from(plans)
        .where(
          and(
            eq(plans.sellerId, ctx.auth.sellerId),
            productId === null ? undefined : eq(plans.productId, productId),
          ),
        )
        .orderBy(asc(plans.productId), asc(plans.priceAmount), asc(plans.name));
      return { plans: await loadPlans(ctx, rows) };
    },
  }),
  defineOp({
    name: "plans.create",
    summary: "Create a plan of a product. It grants its own product.",
    scope: "admin",
    input: z.object({
      product: ref("product"),
      ...fields,
      kind: kind.default("single"),
      activation_limit: fields.activation_limit,
      free_sites: fields.free_sites.default(10),
      interval_count: fields.interval_count.default(1),
      downloads: downloads.default("while_paid"),
      support_interval: fields.support_interval.default(null),
      support_interval_count: fields.support_interval_count.default(null),
      price_amount: fields.price_amount.default(null),
      renewal_amount: fields.renewal_amount.default(null),
      currency: fields.currency.default(null),
    }),
    output: planOut,
    http: { method: "POST", path: "/v1/plans" },
    handler: async (ctx, input) => {
      const product = await findProduct(ctx, input.product);
      return loadPlan(ctx, await createPlan(ctx, product.id, input));
    },
  }),
  defineOp({
    name: "plans.update",
    summary:
      "Change a plan. A price change applies to new purchases only; existing licenses keep their locked price.",
    scope: "admin",
    input: z.object({ plan: id("plan"), ...z.object(fields).partial().shape }),
    output: planOut,
    http: { method: "PATCH", path: "/v1/plans/{plan}" },
    handler: async (ctx, input) => {
      const row = await findPlan(ctx, input.plan);
      const set = planColumns(input);
      checkPrices({
        price_amount: set.priceAmount === undefined ? row.priceAmount : set.priceAmount,
        renewal_amount: set.renewalAmount === undefined ? row.renewalAmount : set.renewalAmount,
        currency: set.currency === undefined ? row.currency : set.currency,
      });
      if (set.kind === "single") {
        const grants = await ctx.db
          .select({ productId: planGrants.productId })
          .from(planGrants)
          .where(eq(planGrants.planId, row.id));
        if (grants.length > 1) {
          throw new Refusal("conflict", "A plan that grants several products is a bundle", 409);
        }
      }
      if (Object.keys(set).length > 0) {
        await ctx.db
          .update(plans)
          .set({ ...set, updatedAt: nowIso(ctx) })
          .where(eq(plans.id, row.id));
      }
      return loadPlan(ctx, row.id);
    },
  }),
  defineOp({
    name: "plans.setGrants",
    summary:
      "Set the products a plan grants. The plan's own product is always kept; several products need a bundle plan.",
    scope: "admin",
    input: z.object({ plan: id("plan"), products: z.array(ref("product")).max(200) }),
    output: planOut,
    http: { method: "PUT", path: "/v1/plans/{plan}/grants" },
    handler: async (ctx, input) => {
      const plan = await findPlan(ctx, input.plan);
      const wanted = new Set<string>([plan.productId]);
      for (const productRef of input.products) wanted.add((await findProduct(ctx, productRef)).id);
      if (wanted.size > 1 && plan.kind !== "bundle") {
        throw new Refusal("conflict", "Only a bundle plan grants several products", 409);
      }
      const ids = [...wanted];
      const rows = ids.map((productId) => ({
        id: newId("pgr"),
        sellerId: ctx.auth.sellerId,
        planId: plan.id,
        productId,
      }));
      await ctx.db.batch([
        ctx.db.delete(planGrants).where(eq(planGrants.planId, plan.id)),
        ...chunks(rows, 4).map((part) =>
          ctx.db.insert(planGrants).values(part).onConflictDoNothing(),
        ),
      ]);
      return loadPlan(ctx, plan.id);
    },
  }),
  defineOp({
    name: "plans.mapProviderPrice",
    summary:
      "Map a plan to a provider's product and price on one of its brand's connections. The same external price on a connection maps to one plan.",
    scope: "admin",
    input: z.object({
      plan: id("plan"),
      connection_id: id("connection"),
      kind: z.enum(["new", "renewal", "locked"]),
      amount: money,
      currency,
      interval: interval.nullable().default(null),
      interval_count: z.int().min(1).max(36).nullable().default(null),
      external_product_id: z.string().min(1).max(120).nullable().default(null),
      external_price_id: z.string().min(1).max(120).nullable().default(null),
    }),
    output: planOut,
    http: { method: "POST", path: "/v1/plans/{plan}/provider-prices" },
    handler: async (ctx, input) => {
      const plan = await findPlan(ctx, input.plan);
      const connection = await findPaymentConnection(ctx, input.connection_id);
      const [product] = await ctx.db
        .select({ brandId: products.brandId })
        .from(products)
        .where(eq(products.id, plan.productId));
      if (product?.brandId !== connection.brandId) {
        throw new Refusal("conflict", "The connection belongs to another brand", 409);
      }
      const values = {
        planId: plan.id,
        amount: input.amount,
        currency: input.currency,
        interval: input.interval,
        intervalCount: input.interval_count,
        externalProductId: input.external_product_id,
      };
      await unique(
        ctx.db
          .insert(providerPrices)
          .values({
            id: newId("ppr"),
            sellerId: ctx.auth.sellerId,
            connectionId: connection.id,
            kind: input.kind,
            externalPriceId: input.external_price_id,
            ...values,
          })
          .onConflictDoUpdate({
            target: [
              providerPrices.connectionId,
              providerPrices.kind,
              providerPrices.externalPriceId,
            ],
            set: { ...values, updatedAt: nowIso(ctx) },
          }),
        "This provider price is mapped already",
      );
      return loadPlan(ctx, plan.id);
    },
  }),
];
