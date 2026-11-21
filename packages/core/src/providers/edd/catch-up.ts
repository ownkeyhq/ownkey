import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { connections } from "../../db/schema";
import { normalizeKey } from "../../licenses/access";
import { statement } from "../../licenses/ledger";
import type { OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { id, slug } from "../../ops/shared";
import { confirmedRenewalRef } from "../paddle-classic/refs";
import { eddLicenseRef, selectEddSources } from "./connection";

const utc = z.iso.datetime({ precision: 3 });

export const eddCatchUpInput = z.strictObject({
  source: id("EDD source"),
  brand: id("brand"),
  store_slug: slug,
  source_license: z.string().regex(/^[1-9][0-9]{0,19}$/),
  license: id("license"),
  key: z.string().regex(/^[a-fA-F0-9]{32}$/),
  customer: id("customer"),
  product: id("product"),
  plan: id("plan"),
  expected: z.strictObject({
    paid_until: utc,
    activation_limit: z.int().nonnegative().nullable(),
    license_updated_at: utc,
    period_created_at: utc,
    period_updated_at: utc,
    observed_at: utc.nullable(),
    payment_covered_through: utc.nullable(),
  }),
  observed: z.strictObject({
    paid_until: utc,
    status: z.enum(["active", "inactive", "expired"]),
    at: utc,
    payment_covered_through: utc,
  }),
});

export async function catchUpEddLicense(
  { db, d1, auth: { sellerId }, now }: OpContext,
  input: z.output<typeof eddCatchUpInput>,
) {
  const { expected, observed } = input;
  const updatedAt = now().toISOString();
  if (
    observed.at > updatedAt ||
    observed.payment_covered_through > observed.at ||
    (observed.status === "expired" && observed.paid_until > observed.at)
  ) {
    throw new Refusal("invalid_input", "The EDD observation has inconsistent dates", 400);
  }
  if (
    observed.at <= (expected.observed_at ?? expected.period_created_at) ||
    observed.paid_until < expected.paid_until ||
    (expected.payment_covered_through &&
      observed.payment_covered_through < expected.payment_covered_through)
  ) {
    throw new Refusal("conflict", "The EDD observation would move imported state backwards", 409);
  }

  const columns = await d1.prepare("PRAGMA table_info(license_periods)").all<{ name: string }>();
  if (!columns.results.some(({ name }) => name === "edd_payment_covered_through")) {
    throw new Refusal(
      "migration_required",
      "EDD catch-up is waiting for its schema migration",
      503,
    );
  }

  const source = selectEddSources(
    db,
    sellerId,
    and(
      eq(connections.id, input.source),
      eq(connections.brandId, input.brand),
      eq(connections.externalStoreId, input.store_slug),
    ),
  );
  const periodId = `per_${input.license.slice(4)}`;
  const match = sql`
    FROM licenses l
    JOIN license_periods p ON p.id = ${periodId} AND p.license_id = l.id AND p.seller_id = l.seller_id
    JOIN external_refs r ON r.seller_id = l.seller_id AND r.connection_id = ${input.source}
      AND r.kind = ${eddLicenseRef} AND r.external_id = ${input.source_license} AND r.target_id = l.id
    JOIN products product ON product.id = l.product_id AND product.seller_id = l.seller_id
      AND product.brand_id = ${input.brand}
    JOIN plans plan ON plan.id = l.plan_id AND plan.seller_id = l.seller_id AND plan.product_id = product.id
    JOIN plan_grants g ON g.plan_id = plan.id AND g.seller_id = l.seller_id AND g.product_id = product.id
    JOIN customers c ON c.id = l.customer_id AND c.seller_id = l.seller_id
    WHERE l.id = ${input.license} AND l.seller_id = ${sellerId} AND l.source = 'edd'
      AND l.external_license_id = ${input.source_license} AND l.key = ${input.key}
      AND l.key_normalized = ${normalizeKey(input.key)} AND l.product_id = ${input.product}
      AND l.plan_id = ${input.plan} AND l.customer_id = ${input.customer}
      AND l.activation_limit IS ${expected.activation_limit}
      AND l.disabled_at IS NULL AND l.disabled_reason IS NULL AND l.enabled_at IS NULL
      AND p.payment_id IS NULL AND p.voided_at IS NULL AND p.interval IS NULL AND p.interval_count IS NULL
      AND p.starts_at = l.created_at AND p.created_at = ${expected.period_created_at}
      AND p.ends_at = l.paid_until
      AND EXISTS (SELECT 1 FROM (${source}))
      AND NOT EXISTS (SELECT 1 FROM license_periods other WHERE other.license_id = l.id AND other.id <> p.id)
      AND NOT EXISTS (SELECT 1 FROM checkouts ch WHERE ch.license_id = l.id AND ch.status = 'open')
      AND NOT EXISTS (
        SELECT 1 FROM payments pay WHERE pay.license_id = l.id AND (
          pay.seller_id <> l.seller_id OR pay.connection_id <> ${input.source} OR pay.imported_at IS NULL
          OR EXISTS (SELECT 1 FROM refunds f WHERE f.payment_id = pay.id)
          OR EXISTS (
            SELECT 1 FROM subscriptions sub JOIN external_refs evidence ON evidence.connection_id = sub.connection_id
              AND evidence.kind = ${confirmedRenewalRef} AND evidence.external_id = pay.id
              AND evidence.target_id = pay.id AND evidence.seller_id = l.seller_id
            WHERE sub.license_id = l.id AND sub.seller_id = l.seller_id
          )
        )
      )`;

  // SQLite changes() ties the license update to the period compare-and-set in the same D1 batch.
  const results = await d1.batch<{ matched: number }>([
    statement(
      d1,
      sql`UPDATE license_periods SET ends_at = ${observed.paid_until}, updated_at = ${updatedAt},
        edd_observed_at = ${observed.at}, edd_payment_covered_through = ${observed.payment_covered_through}
        WHERE id = ${periodId} AND EXISTS (
          SELECT 1 ${match}
            AND l.paid_until = ${expected.paid_until} AND l.updated_at = ${expected.license_updated_at}
            AND p.updated_at = ${expected.period_updated_at} AND p.edd_observed_at IS ${expected.observed_at}
            AND p.edd_payment_covered_through IS ${expected.payment_covered_through}
        )`,
    ),
    statement(
      d1,
      sql`UPDATE licenses SET paid_until = ${observed.paid_until}, updated_at = ${updatedAt}
        WHERE id = ${input.license} AND seller_id = ${sellerId} AND changes() = 1`,
    ),
    statement(
      d1,
      sql`SELECT 1 AS matched ${match}
        AND p.ends_at = ${observed.paid_until} AND p.edd_observed_at = ${observed.at}
        AND p.edd_payment_covered_through = ${observed.payment_covered_through}`,
    ),
  ]);
  if (!results[2]?.results[0]) {
    throw new Refusal("conflict", "The EDD license no longer matches the cutover evidence", 409);
  }
  return { outcome: results[0]?.meta.changes === 1 ? ("applied" as const) : ("replayed" as const) };
}
