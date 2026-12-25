import { and, asc, eq, inArray, isNotNull, ne, notExists, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { planGrants, plans, providerPrices } from "../db/schema";
import { sha256Hex } from "../encoding";
import { newId } from "../ids";
import { adapterFor } from "../providers/adapter";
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
  isUniqueViolation,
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
  revision: z.string(),
});

const mappingInput = {
  plan: id("current plan"),
  mapping: id("provider price mapping"),
  revision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .describe("revision from plans.list"),
};

const mappingPath = "/v1/plans/{plan}/provider-prices/{mapping}";
const providerId = z.string().min(1).max(120);
const correctedProviderId = z.string().trim().min(1).max(120);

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

async function toPlan(
  row: PlanRow,
  grants: string[],
  prices: PriceRow[],
): Promise<z.input<typeof planOut>> {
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
    provider_prices: await Promise.all(
      prices.map(async (p) => ({
        id: p.id,
        connection_id: p.connectionId,
        kind: p.kind,
        amount: p.amount,
        currency: p.currency,
        interval: p.interval,
        interval_count: p.intervalCount,
        external_product_id: p.externalProductId,
        external_price_id: p.externalPriceId,
        revision: await priceRevision(p),
      })),
    ),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

async function loadPlans(ctx: OpContext, rows: PlanRow[]) {
  const pages = chunks(
    rows.map((r) => r.id),
    1,
  );
  const [grants, prices] = await Promise.all([
    Promise.all(
      pages.map((ids) =>
        ctx.db
          .select({ planId: planGrants.planId, productId: planGrants.productId })
          .from(planGrants)
          .where(and(eq(planGrants.sellerId, ctx.auth.sellerId), inArray(planGrants.planId, ids)))
          .orderBy(asc(planGrants.productId)),
      ),
    ).then((found) => found.flat()),
    Promise.all(
      pages.map((ids) =>
        ctx.db
          .select()
          .from(providerPrices)
          .where(
            and(
              eq(providerPrices.sellerId, ctx.auth.sellerId),
              inArray(providerPrices.planId, ids),
            ),
          )
          .orderBy(asc(providerPrices.id)),
      ),
    ).then((found) => found.flat()),
  ]);
  return Promise.all(
    rows.map((row) =>
      toPlan(
        row,
        grants.filter((g) => g.planId === row.id).map((g) => g.productId),
        prices.filter((p) => p.planId === row.id),
      ),
    ),
  );
}

async function loadPlan(ctx: OpContext, planId: string) {
  const [plan] = await loadPlans(ctx, [await findPlan(ctx, planId)]);
  return plan as z.input<typeof planOut>;
}

async function checkMappingBrand(
  ctx: OpContext,
  plan: PlanRow,
  connection: { brandId: string; provider: string },
) {
  const product = await findProduct(ctx, plan.productId);
  if (product.salesOnly && connection.provider !== "polar") {
    throw new Refusal("conflict", "Only Polar sales can be recorded without a license", 409);
  }
  if (adapterFor(connection).sharedAcrossBrands) return;
  if (product.brandId !== connection.brandId) {
    throw new Refusal("conflict", "The connection belongs to another brand", 409);
  }
}

async function findMapping(ctx: OpContext, mapping: string) {
  const [row] = await ctx.db
    .select()
    .from(providerPrices)
    .where(and(eq(providerPrices.id, mapping), eq(providerPrices.sellerId, ctx.auth.sellerId)));
  return row;
}

const mappingRevisionFields = [
  "id",
  "sellerId",
  "connectionId",
  "kind",
  "planId",
  "externalProductId",
  "externalPriceId",
  "amount",
  "currency",
  "interval",
  "intervalCount",
  "updatedAt",
] as const;

function priceRevision(row: PriceRow) {
  return sha256Hex(JSON.stringify(mappingRevisionFields.map((field) => row[field])));
}

function sameMapping(row: PriceRow) {
  return and(
    ...mappingRevisionFields.map((field) => sql`${providerPrices[field]} IS ${row[field]}`),
  );
}

function earlierPolarProduct(ctx: OpContext, row: PriceRow, productId: string) {
  const price = alias(providerPrices, "earlier_price");
  return ctx.db
    .select({ planId: price.planId })
    .from(price)
    .where(
      and(
        eq(price.sellerId, row.sellerId),
        eq(price.connectionId, row.connectionId),
        eq(price.externalProductId, productId),
        inArray(price.kind, ["new", "renewal"]),
      ),
    );
}

function rememberPolarProduct(ctx: OpContext, where: SQL | undefined, productId?: string) {
  const now = nowIso(ctx);
  return ctx.db.insert(providerPrices).select(
    ctx.db
      .select({
        id: sql<string>`${newId("ppr")}`.as("new_id"),
        sellerId: providerPrices.sellerId,
        createdAt: sql<string>`${now}`.as("new_created_at"),
        updatedAt: sql<string>`${now}`.as("new_updated_at"),
        connectionId: providerPrices.connectionId,
        planId: providerPrices.planId,
        kind: sql<"renewal">`'renewal'`.as("new_kind"),
        amount: providerPrices.amount,
        currency: providerPrices.currency,
        interval: providerPrices.interval,
        intervalCount: providerPrices.intervalCount,
        externalProductId: sql<string>`${productId ?? providerPrices.externalProductId}`.as(
          "new_product_id",
        ),
        externalPriceId: sql<null>`NULL`.as("new_price_id"),
      })
      .from(providerPrices)
      .where(where),
  );
}

function rememberCurrentPolarProduct(ctx: OpContext, where: SQL | undefined) {
  const history = alias(providerPrices, "history");
  const remembered = ctx.db
    .select({ id: history.id })
    .from(history)
    .where(
      and(
        eq(history.connectionId, providerPrices.connectionId),
        eq(history.planId, providerPrices.planId),
        eq(history.kind, "renewal"),
        eq(history.externalProductId, providerPrices.externalProductId),
      ),
    );
  return rememberPolarProduct(
    ctx,
    and(where, isNotNull(providerPrices.externalProductId), notExists(remembered)),
  );
}

function mappingChanged() {
  return new Refusal("mapping_changed", "The mapping changed. Refresh and try again.", 409);
}

async function requireMappingRevision(row: PriceRow, input: { plan: string; revision: string }) {
  if (row.planId !== input.plan || (await priceRevision(row)) !== input.revision) {
    throw mappingChanged();
  }
}

async function changeMapping(
  ctx: OpContext,
  input: { plan: string; mapping: string; revision: string },
  change:
    | { planId: string }
    | { externalProductId: string | undefined; externalPriceId: string | undefined },
) {
  const row = await findMapping(ctx, input.mapping);
  if (!row) throw new Refusal("not_found", "No provider price mapping", 404);
  const plan = await findPlan(ctx, input.plan);
  const connection = await findPaymentConnection(ctx, row.connectionId);
  await checkMappingBrand(ctx, plan, connection);

  const planId = "planId" in change ? change.planId : input.plan;
  const productId =
    "planId" in change
      ? row.externalProductId
      : (change.externalProductId ?? row.externalProductId);
  const priceId =
    "planId" in change ? row.externalPriceId : (change.externalPriceId ?? row.externalPriceId);
  if (planId !== plan.id) {
    await checkMappingBrand(ctx, await findPlan(ctx, planId), connection);
  }
  const alreadyApplied = (current: PriceRow) =>
    current.planId === planId &&
    current.externalProductId === productId &&
    current.externalPriceId === priceId;
  if (alreadyApplied(row)) return { updated: false };
  await requireMappingRevision(row, input);

  const otherPrice = alias(providerPrices, "other_price");
  const moving = planId !== row.planId;
  const productMapping = adapterFor(connection).priceKey === "product";
  const productConflict =
    productMapping &&
    row.kind === "new" &&
    (moving || (productId !== null && productId !== row.externalProductId))
      ? ctx.db
          .select({ id: otherPrice.id })
          .from(otherPrice)
          .where(
            and(
              eq(otherPrice.sellerId, row.sellerId),
              eq(otherPrice.connectionId, row.connectionId),
              eq(otherPrice.kind, "new"),
              ne(otherPrice.id, row.id),
              or(
                moving ? eq(otherPrice.planId, planId) : undefined,
                productId === null
                  ? undefined
                  : and(eq(otherPrice.externalProductId, productId), ne(otherPrice.planId, planId)),
              ),
            ),
          )
      : undefined;
  const where = and(sameMapping(row), productConflict ? notExists(productConflict) : undefined);
  const update = ctx.db
    .update(providerPrices)
    .set({
      ...change,
      updatedAt: new Date(
        Math.max(ctx.now().getTime(), Date.parse(row.updatedAt) + 1),
      ).toISOString(),
    })
    .where(where)
    .returning({ id: providerPrices.id });
  try {
    const previous = row.externalProductId;
    const [updated] =
      connection.provider === "polar" &&
      row.kind === "new" &&
      previous !== null &&
      previous !== productId
        ? (await ctx.db.batch([rememberCurrentPolarProduct(ctx, where), update]))[1]
        : await update;
    if (updated) return { updated: true };
  } catch (error) {
    if (!isUniqueViolation(error) || priceId === null) throw error;
    const [other] = await ctx.db
      .select({ planName: plans.name })
      .from(providerPrices)
      .innerJoin(plans, and(eq(plans.id, providerPrices.planId), eq(plans.sellerId, row.sellerId)))
      .where(
        and(
          eq(providerPrices.sellerId, row.sellerId),
          eq(providerPrices.connectionId, row.connectionId),
          eq(providerPrices.kind, row.kind),
          eq(providerPrices.externalPriceId, priceId),
          ne(providerPrices.id, row.id),
        ),
      );
    if (!other) throw mappingChanged();
    throw new Refusal(
      "duplicate_price_id",
      `This price ID is already mapped to ${other.planName}.`,
      409,
    );
  }
  const current = await findMapping(ctx, input.mapping);
  if (current && alreadyApplied(current)) return { updated: false };
  if (current && productConflict && (await priceRevision(current)) === input.revision) {
    if (moving) {
      throw new Refusal(
        "ambiguous_plan_mapping",
        "This change would leave a Polar plan or product with more than one mapping.",
        409,
      );
    }
    throw new Refusal(
      "duplicate_product_id",
      "This Polar product is already mapped to another plan.",
      409,
    );
  }
  throw mappingChanged();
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
      const granted = [await findProduct(ctx, plan.productId)];
      for (const productRef of input.products) granted.push(await findProduct(ctx, productRef));
      const wanted = new Set(granted.map((product) => product.id));
      if (wanted.size > 1 && plan.kind !== "bundle") {
        throw new Refusal("conflict", "Only a bundle plan grants several products", 409);
      }
      if (wanted.size > 1 && granted.some((product) => product.salesOnly)) {
        throw new Refusal("conflict", "A sales-only product cannot be part of a bundle", 409);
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
      external_product_id: providerId.nullable().default(null),
      external_price_id: providerId.nullable().default(null),
    }),
    output: planOut,
    http: { method: "POST", path: "/v1/plans/{plan}/provider-prices" },
    handler: async (ctx, input) => {
      const plan = await findPlan(ctx, input.plan);
      const connection = await findPaymentConnection(ctx, input.connection_id);
      await checkMappingBrand(ctx, plan, connection);
      const values = {
        planId: plan.id,
        amount: input.amount,
        currency: input.currency,
        interval: input.interval,
        intervalCount: input.interval_count,
        externalProductId: input.external_product_id,
      };
      const upsert = ctx.db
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
        });
      await unique<unknown>(
        connection.provider === "polar" && input.kind === "new" && input.external_price_id !== null
          ? ctx.db.batch([
              rememberCurrentPolarProduct(
                ctx,
                and(
                  eq(providerPrices.sellerId, ctx.auth.sellerId),
                  eq(providerPrices.connectionId, connection.id),
                  eq(providerPrices.kind, input.kind),
                  eq(providerPrices.externalPriceId, input.external_price_id),
                  sql`${providerPrices.externalProductId} IS NOT ${input.external_product_id}`,
                ),
              ),
              upsert,
            ])
          : upsert,
        "This provider price is mapped already",
      );
      return loadPlan(ctx, plan.id);
    },
  }),
  defineOp({
    name: "plans.correctProviderPriceIds",
    summary: "Correct one or both external IDs of a specific provider price mapping.",
    scope: "admin",
    input: z
      .object({
        ...mappingInput,
        external_product_id: correctedProviderId.optional(),
        external_price_id: correctedProviderId.optional(),
      })
      .refine(
        (input) => input.external_product_id !== undefined || input.external_price_id !== undefined,
        { message: "Give a product ID, a price ID, or both" },
      ),
    output: z.object({ updated: z.boolean() }),
    http: { method: "PATCH", path: mappingPath },
    handler: (ctx, input) =>
      changeMapping(ctx, input, {
        externalProductId: input.external_product_id,
        externalPriceId: input.external_price_id,
      }),
  }),
  defineOp({
    name: "plans.rememberPolarProduct",
    summary: "Restore the link from an earlier Polar product to its plan for subscription events.",
    scope: "admin",
    input: z.object({
      ...mappingInput,
      external_product_id: correctedProviderId,
      dry_run: z.boolean().default(true),
    }),
    output: z.object({ status: z.enum(["would_add", "added", "already_mapped"]) }),
    http: { method: "POST", path: `${mappingPath}/earlier-polar-product` },
    handler: async (ctx, input) => {
      const row = await findMapping(ctx, input.mapping);
      if (!row) throw new Refusal("not_found", "No provider price mapping", 404);
      const plan = await findPlan(ctx, input.plan);
      const connection = await findPaymentConnection(ctx, row.connectionId);
      await checkMappingBrand(ctx, plan, connection);
      await requireMappingRevision(row, input);
      if (connection.provider !== "polar" || row.kind !== "new" || row.externalProductId === null) {
        throw new Refusal("invalid_input", "Give the current Polar product mapping", 400);
      }

      const product = earlierPolarProduct(ctx, row, input.external_product_id);
      async function alreadyMapped() {
        const prices = await product;
        if (prices.some(({ planId }) => planId !== plan.id)) {
          throw new Refusal(
            "duplicate_product_id",
            "This Polar product is already mapped to another plan.",
            409,
          );
        }
        return prices.length > 0;
      }
      if (await alreadyMapped()) return { status: "already_mapped" as const };
      if (input.dry_run) return { status: "would_add" as const };

      const result = await rememberPolarProduct(
        ctx,
        sql`${sameMapping(row)} AND ${notExists(product)}`,
        input.external_product_id,
      ).run();
      if (result.meta.changes) return { status: "added" as const };
      if (await alreadyMapped()) return { status: "already_mapped" as const };
      throw mappingChanged();
    },
  }),
  defineOp({
    name: "plans.replaceProviderPricePlan",
    summary: "Move a specific provider price mapping to another plan in the same brand.",
    scope: "admin",
    input: z.object({ ...mappingInput, new_plan: id("destination plan") }),
    output: z.object({ updated: z.boolean() }),
    http: { method: "PUT", path: `${mappingPath}/plan` },
    handler: (ctx, input) => changeMapping(ctx, input, { planId: input.new_plan }),
  }),
  defineOp({
    name: "plans.removeProviderPrice",
    summary: "Remove a specific provider price mapping if its revision still matches.",
    scope: "admin",
    input: z.object(mappingInput),
    output: z.object({ removed: z.boolean() }),
    http: { method: "DELETE", path: mappingPath },
    handler: async (ctx, input) => {
      const plan = await findPlan(ctx, input.plan);
      const row = await findMapping(ctx, input.mapping);
      if (!row) return { removed: false };
      const connection = await findPaymentConnection(ctx, row.connectionId);
      await checkMappingBrand(ctx, plan, connection);
      await requireMappingRevision(row, input);
      const [removed] = await ctx.db
        .delete(providerPrices)
        .where(sameMapping(row))
        .returning({ id: providerPrices.id });
      if (!removed && (await findMapping(ctx, input.mapping))) throw mappingChanged();
      return { removed: Boolean(removed) };
    },
  }),
];
