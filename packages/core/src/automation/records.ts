import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { activations, customers, licenses, plans, products } from "../db/schema";
import { accessStateAt } from "../licenses/access";
import type { OpContext } from "../ops/context";
import { isoTime, nowIso } from "../ops/shared";

export const customerOut = z.object({ id: z.string(), created_at: isoTime });

export const productFields = {
  brand_id: z.string(),
  product_id: z.string(),
  product_name: z.string(),
};

export const productColumns = {
  brand_id: products.brandId,
  product_id: products.id,
  product_name: products.name,
};

export const licenseOut = z.object({
  id: z.string(),
  ...productFields,
  customer_id: z.string(),
  plan_id: z.string(),
  plan_name: z.string(),
  status: z.enum(["valid", "expired", "disabled"]),
  paid_until: isoTime.nullable(),
  activation_limit: z.int().nullable(),
});

export const activationOut = z.object({
  id: z.string(),
  ...productFields,
  license_id: z.string(),
  kind: z.enum(activations.kind.enumValues),
  active: z.boolean(),
});

export async function customerRecord(ctx: OpContext, id: string) {
  const row = await ctx.db
    .select({ id: customers.id, created_at: customers.createdAt })
    .from(customers)
    .where(and(eq(customers.sellerId, ctx.auth.sellerId), eq(customers.id, id)))
    .get();
  return row ?? null;
}

export async function licenseRecord(ctx: OpContext, id: string) {
  const { sellerId } = ctx.auth;
  const row = await ctx.db
    .select({
      id: licenses.id,
      ...productColumns,
      customer_id: licenses.customerId,
      plan_id: licenses.planId,
      plan_name: plans.name,
      status: accessStateAt(nowIso(ctx)),
      paid_until: licenses.paidUntil,
      activation_limit: licenses.activationLimit,
    })
    .from(licenses)
    .innerJoin(products, and(eq(products.sellerId, sellerId), eq(products.id, licenses.productId)))
    .innerJoin(plans, and(eq(plans.sellerId, sellerId), eq(plans.id, licenses.planId)))
    .where(and(eq(licenses.sellerId, sellerId), eq(licenses.id, id)))
    .get();
  return row ?? null;
}

export async function activationRecord(ctx: OpContext, id: string) {
  const { sellerId } = ctx.auth;
  const row = await ctx.db
    .select({
      id: activations.id,
      ...productColumns,
      license_id: activations.licenseId,
      kind: activations.kind,
      active: isNull(activations.deactivatedAt).mapWith(Boolean),
    })
    .from(activations)
    .innerJoin(
      products,
      and(eq(products.sellerId, sellerId), eq(products.id, activations.productId)),
    )
    .where(and(eq(activations.sellerId, sellerId), eq(activations.id, id)))
    .get();
  return row ?? null;
}
