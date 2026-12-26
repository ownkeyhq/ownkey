import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  checkouts,
  externalRefs,
  licensePeriods,
  licenses,
  payments,
  plans,
  products,
} from "../db/schema";
import { salesOnlyPlanId } from "../licenses/sales-only";
import { eddOrderLicenseRef } from "../providers/edd/write-history";
import type { OpContext } from "./context";
import { chunks } from "./shared";

function purchasedProducts() {
  return and(
    eq(products.sellerId, payments.sellerId),
    inArray(
      products.id,
      sql`(
        SELECT ${licenses.productId} FROM ${licenses}
        WHERE ${licenses.sellerId} = ${payments.sellerId} AND ${licenses.id} = ${payments.licenseId}
        UNION
        SELECT ${plans.productId} FROM ${plans}
        WHERE ${plans.sellerId} = ${payments.sellerId} AND ${plans.id} = ${salesOnlyPlanId()}
        UNION
        SELECT ${plans.productId} FROM ${checkouts}
        JOIN ${plans} ON ${plans.id} = ${checkouts.planId} AND ${plans.sellerId} = ${checkouts.sellerId}
        WHERE ${checkouts.sellerId} = ${payments.sellerId} AND ${checkouts.id} = ${payments.checkoutId}
          AND ${checkouts.connectionId} = ${payments.connectionId}
        UNION
        SELECT ${licenses.productId} FROM ${licensePeriods}
        JOIN ${licenses} ON ${licenses.id} = ${licensePeriods.licenseId}
          AND ${licenses.sellerId} = ${licensePeriods.sellerId}
        WHERE ${licensePeriods.sellerId} = ${payments.sellerId} AND ${licensePeriods.paymentId} = ${payments.id}
        UNION
        SELECT ${licenses.productId} FROM ${externalRefs}
        JOIN ${licenses} ON ${licenses.id} = ${externalRefs.targetId}
          AND ${licenses.sellerId} = ${externalRefs.sellerId}
        WHERE ${externalRefs.connectionId} = ${payments.connectionId}
          AND ${externalRefs.sellerId} = ${payments.sellerId} AND ${externalRefs.kind} = ${eddOrderLicenseRef}
          AND ${payments.externalPaymentId} = 'edd-order:' || ${payments.externalOrderId}
          AND ${externalRefs.externalId} >= ${payments.externalOrderId} || ':'
          AND ${externalRefs.externalId} < ${payments.externalOrderId} || ';'
      )`,
    ),
  );
}

export function paymentProductFilter(productIds: string[]) {
  return sql`EXISTS (SELECT 1 FROM ${products}
    WHERE ${and(inArray(products.id, productIds), purchasedProducts())})`;
}

export async function readPaymentProducts(ctx: OpContext, ids: string[]) {
  const pages = await Promise.all(
    chunks(ids, 1).map((page) =>
      ctx.db
        .select({
          payment: payments.id,
          id: products.id,
          name: products.name,
          logo_url: products.logoUrl,
        })
        .from(payments)
        .innerJoin(products, purchasedProducts())
        .where(and(eq(payments.sellerId, ctx.auth.sellerId), inArray(payments.id, page)))
        .orderBy(asc(products.name), asc(products.id)),
    ),
  );
  const result = new Map<string, { id: string; name: string; logo_url: string | null }[]>();
  for (const { payment, ...product } of pages.flat()) {
    const list = result.get(payment);
    if (list) list.push(product);
    else result.set(payment, [product]);
  }
  return result;
}
