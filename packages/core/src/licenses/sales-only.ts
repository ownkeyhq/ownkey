import { sql } from "drizzle-orm";
import { hasColumn } from "../db/migrated";
import { licenses, payments, plans } from "../db/schema";

/**
 * A sales-only product records customers, payments and subscriptions and issues no license. Its
 * payments keep their plan in `plan_id`; every other payment finds its plan through its license.
 */
export function keepsSalesOnly(d1: D1Database): Promise<boolean> {
  // One migration adds the column to payments first, then to products.
  return hasColumn(d1, "products", "sales_only");
}

/** The sales-only plan of a payment. Before the migration, plan_id resolves to the outer null. */
export function salesOnlyPlanId(paymentAlias = "payments") {
  return sql<string | null>`(SELECT (
    SELECT plan_id FROM payments own WHERE own.id = ${sql.identifier(paymentAlias)}.id
  ) FROM (SELECT NULL AS plan_id))`;
}

/** The product a payment paid for, through its license or its sales-only plan. */
export const paidProductId = sql<string | null>`coalesce(
  (SELECT ${licenses.productId} FROM ${licenses}
    WHERE ${licenses.id} = ${payments.licenseId} AND ${licenses.sellerId} = ${payments.sellerId}),
  (SELECT ${plans.productId} FROM ${plans}
    WHERE ${plans.id} = ${salesOnlyPlanId()} AND ${plans.sellerId} = ${payments.sellerId})
)`;

export function missingSalesOnly(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (/no such column: \S*((payments|subscriptions)\.plan_id|sales_only)/.test(cause.message))
      return true;
  }
  return false;
}
