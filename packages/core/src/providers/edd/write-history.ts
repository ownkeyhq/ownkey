import { and, eq, sql } from "drizzle-orm";
import { connections } from "../../db/schema";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import type { OpContext } from "../../ops/context";
import { taxOrderRef } from "../paddle-classic/refs";
import { eddLicenseRef, selectEddSources } from "./connection";
import type { EddHistoricalSale } from "./history";
import type { planEddImportForSeller } from "./preflight";

type Context = Pick<OpContext, "db" | "d1" | "auth">;
type Source = Pick<
  Awaited<ReturnType<typeof planEddImportForSeller>>,
  "connectionId" | "brandId" | "storeSlug"
>;
export type EddEntitlementIdentity = {
  sourceId: string;
  keyNormalized: string;
  productId: string;
  planId: string;
};
export type EddEntitlementBinding = EddEntitlementIdentity & { licenseId: string };

export const eddOrderLicenseRef = "edd-order-license";

function expectedBindings(rows: string) {
  return sql`SELECT
    json_extract(value, '$.sourceId') AS source_id,
    json_extract(value, '$.licenseId') AS license_id,
    json_extract(value, '$.keyNormalized') AS key_normalized,
    json_extract(value, '$.productId') AS product_id,
    json_extract(value, '$.planId') AS plan_id,
    json_extract(value, '$.refId') AS ref_id,
    json_extract(value, '$.refKey') AS ref_key
    FROM json_each(${rows})`;
}

function boundEntitlement(
  sellerId: string,
  { brandId, connectionId }: Source,
  customerId: string,
  target = sql``,
) {
  return sql`SELECT l.id FROM external_refs r
    JOIN licenses l ON l.id = r.target_id AND l.seller_id = r.seller_id
    JOIN products p ON p.id = l.product_id AND p.seller_id = l.seller_id
    JOIN plans pl ON pl.id = l.plan_id AND pl.seller_id = p.seller_id AND pl.product_id = p.id
    JOIN plan_grants g ON g.plan_id = pl.id AND g.seller_id = p.seller_id AND g.product_id = p.id
    JOIN license_periods ip ON ip.id = 'per_' || substr(l.id, 5) AND ip.seller_id = l.seller_id
      AND ip.license_id = l.id AND ip.payment_id IS NULL
    WHERE r.seller_id = ${sellerId} AND r.connection_id = ${connectionId}
      AND r.kind = ${eddLicenseRef} AND r.external_id = e.source_id
      AND l.key_normalized = e.key_normalized
      AND l.source = 'edd' AND (l.external_license_id IS NULL OR l.external_license_id = e.source_id)
      AND l.customer_id = ${customerId} AND l.product_id = e.product_id AND l.plan_id = e.plan_id
      AND p.brand_id = ${brandId} ${target}`;
}

export async function findEddEntitlementBindings(
  { d1, auth: { sellerId } }: Context,
  source: Source,
  customerId: string,
  identities: EddEntitlementIdentity[],
) {
  const { results } = await statement(
    d1,
    sql`WITH expected AS (${expectedBindings(JSON.stringify(identities))})
      SELECT e.source_id AS sourceId, (${boundEntitlement(sellerId, source, customerId)}) AS licenseId
      FROM expected e`,
  ).all<{ sourceId: string; licenseId: string | null }>();
  if (results.length !== identities.length) throw new Error("Incomplete EDD binding lookup");
  const bySource = new Map(results.map(({ sourceId, licenseId }) => [sourceId, licenseId]));
  const bindings = identities.flatMap((identity) => {
    const licenseId = bySource.get(identity.sourceId);
    return licenseId ? [{ ...identity, licenseId }] : [];
  });
  return bindings.length === identities.length ? bindings : null;
}

export async function writeEddHistoricalSale(
  { db, d1, auth: { sellerId } }: Context,
  sourceIdentity: Source,
  { sourceId, customerId, kind, amount, currency, paidAt }: EddHistoricalSale,
  bindings: EddEntitlementBinding[],
  at: string,
  maxBindingBytes = Infinity,
) {
  const { connectionId, brandId, storeSlug } = sourceIdentity;
  const externalPaymentId = `edd-order:${sourceId}`;
  const licenseId = bindings.length === 1 ? (bindings[0]?.licenseId ?? null) : null;
  const paymentId = newId("pay");
  const rows = JSON.stringify(
    bindings.map((binding) => ({
      ...binding,
      refId: newId("xrf"),
      refKey: `${sourceId}:${binding.sourceId}`,
    })),
  );
  if (maxBindingBytes !== Infinity && new TextEncoder().encode(rows).byteLength > maxBindingBytes) {
    return { outcome: "skipped" as const, code: "slice_item_limit" };
  }
  const expected = expectedBindings(rows);
  const source = selectEddSources(
    db,
    sellerId,
    and(
      eq(connections.id, connectionId),
      eq(connections.brandId, brandId),
      eq(connections.externalStoreId, storeSlug),
    ),
  );
  const eligible = sql`EXISTS (SELECT 1 FROM (${source}))
    AND EXISTS (SELECT 1 FROM customers WHERE id = ${customerId} AND seller_id = ${sellerId})
    AND NOT EXISTS (
      SELECT 1 FROM expected e WHERE NOT EXISTS (
        ${boundEntitlement(sellerId, sourceIdentity, customerId, sql`AND l.id = e.license_id`)}
      )
    )`;
  const otherPayment = sql`EXISTS (
    SELECT 1 FROM payments WHERE connection_id = ${connectionId}
      AND external_order_id = ${sourceId} AND external_payment_id <> ${externalPaymentId}
  )`;
  const orderRefs = sql`SELECT seller_id, external_id, target_id FROM external_refs
    WHERE connection_id = ${connectionId} AND kind = ${eddOrderLicenseRef}
      AND external_id >= ${`${sourceId}:`} AND external_id < ${`${sourceId};`}
    LIMIT ${bindings.length + 1}`;
  const sourceAmount = sql`CASE WHEN p.tax_amount IS NULL THEN p.amount ELSE coalesce((
    SELECT json_extract(r.note, '$.gross')
    FROM connections c JOIN external_refs r ON r.connection_id = c.id AND r.kind = ${taxOrderRef}
    WHERE c.seller_id = p.seller_id AND c.provider = 'paddle_classic'
      AND r.seller_id = p.seller_id AND r.target_id = p.id
  ), p.amount) END`;
  try {
    const [insert, , read] = await d1.batch<{ code: string }>([
      statement(
        d1,
        sql`WITH expected AS (${expected})
        INSERT INTO payments
          (id, seller_id, connection_id, customer_id, license_id, external_payment_id, external_order_id,
           kind, amount, currency, paid_at, imported_at, created_at, updated_at)
        SELECT ${paymentId}, ${sellerId}, ${connectionId}, ${customerId}, ${licenseId},
          ${externalPaymentId}, ${sourceId}, ${kind}, ${amount}, ${currency}, ${paidAt}, ${at}, ${at}, ${at}
        WHERE ${eligible} AND NOT ${otherPayment} AND NOT EXISTS (${orderRefs})
        ON CONFLICT (connection_id, external_payment_id) DO NOTHING`,
      ),
      statement(
        d1,
        sql`WITH expected AS (${expected})
        INSERT INTO external_refs
          (id, seller_id, connection_id, kind, external_id, target_id, created_at, updated_at)
        SELECT ref_id, ${sellerId}, ${connectionId}, ${eddOrderLicenseRef}, ref_key, license_id, ${at}, ${at}
        FROM expected WHERE EXISTS (SELECT 1 FROM payments WHERE id = ${paymentId})`,
      ),
      statement(
        d1,
        sql`WITH expected AS (${expected}), order_refs AS (${orderRefs})
        SELECT CASE
          WHEN NOT (${eligible}) THEN 'source_or_mapping_changed'
          WHEN ${otherPayment} THEN 'historical_payment_collision'
          WHEN EXISTS (
            SELECT 1 FROM payments p WHERE p.connection_id = ${connectionId}
              AND p.external_payment_id = ${externalPaymentId} AND p.external_order_id = ${sourceId}
              AND p.seller_id = ${sellerId} AND p.customer_id = ${customerId} AND p.license_id IS ${licenseId}
              AND p.checkout_id IS NULL AND p.external_subscription_id IS NULL
              AND p.imported_at = p.created_at AND p.imported_at >= p.paid_at
              AND p.kind = ${kind} AND ${sourceAmount} = ${amount} AND p.currency = ${currency} AND p.paid_at = ${paidAt}
          ) AND (SELECT count(*) FROM order_refs) = (SELECT count(*) FROM expected)
            AND NOT EXISTS (
              SELECT 1 FROM expected e WHERE NOT EXISTS (
                SELECT 1 FROM order_refs r WHERE r.seller_id = ${sellerId}
                  AND r.external_id = e.ref_key AND r.target_id = e.license_id
              )
            ) THEN 'matched'
          WHEN NOT EXISTS (
            SELECT 1 FROM payments WHERE connection_id = ${connectionId}
              AND external_payment_id = ${externalPaymentId}
          ) AND NOT EXISTS (SELECT 1 FROM order_refs) THEN 'historical_payment_write_failed'
          ELSE 'historical_payment_collision'
        END AS code`,
      ),
    ]);
    const code = read?.results[0]?.code ?? "historical_payment_write_failed";
    if (code === "matched")
      return {
        outcome: insert?.meta.changes === 1 ? ("imported" as const) : ("replayed" as const),
      };
    return { outcome: "skipped" as const, code };
  } catch {
    return { outcome: "skipped" as const, code: "historical_payment_write_failed" };
  }
}
