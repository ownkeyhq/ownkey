import { and, eq, sql } from "drizzle-orm";
import { ZodError } from "zod";
import { connections } from "../../db/schema";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import type { OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { eddLicenseRef, selectEddSources } from "./connection";
import { planEddImportForSeller } from "./preflight";
import { type EddEntitlementBinding, writeEddHistoricalSale } from "./write-history";

type Context = Pick<OpContext, "db" | "d1" | "auth" | "now">;
type Plan = Awaited<ReturnType<typeof planEddImportForSeller>>;
type Candidate = Plan["licenses"][number];
type Site = NonNullable<Plan["activations"][number]["site"]>;
type Activation = Site & { instanceId: string; active: boolean };
type Entitlement = {
  customerId: string;
  productId: string;
  planId: string;
  createdAt: string;
  endsAt: string | null;
  activationLimit: number | null;
  disabledAt: string | null;
};
type WriteResult =
  | { outcome: "imported"; licenseId: string; activationCount: number }
  | { outcome: "replayed"; licenseId: string }
  | { outcome: "skipped"; code: string };

const historyOnly = new Set([
  "missing_source_order",
  "invalid_order_reference",
  "duplicate_order_reference",
  "multiple_license_subscriptions",
]);

function issuesById(plan: Plan, entity: "license" | "activation") {
  const issues = new Map<string, string>();
  for (const { entity: kind, id, code, relatedIds } of plan.issues) {
    if (kind !== entity || historyOnly.has(code)) continue;
    issues.set(id, issues.get(id) ?? code);
    if (["duplicate_key", "cyclic_parent_license", "duplicate_active_site"].includes(code)) {
      for (const relatedId of relatedIds) issues.set(relatedId, issues.get(relatedId) ?? code);
    }
  }
  return issues;
}

function entitlement(row: Candidate, at: string): Entitlement | null {
  const { customerId, productId, planId, createdAt, period, activationLimit } = row;
  if (!customerId || !productId || !planId || !createdAt || !period || !activationLimit)
    return null;
  if (createdAt > at || (row.source.status === "expired" && (!period.endsAt || period.endsAt > at)))
    return null;
  return {
    customerId,
    productId,
    planId,
    createdAt,
    endsAt: period.endsAt,
    activationLimit: activationLimit.maximum,
    disabledAt: row.source.status === "disabled" ? at : null,
  };
}

function importSites(plan: Plan) {
  const issues = issuesById(plan, "activation");
  const sites = new Map<string, Activation[]>();
  for (const { source, site, active, instanceId } of plan.activations) {
    if (!site || issues.has(source.id)) continue;
    if (/[?#]/.test(site.siteUrl) || site.siteUrl.length > 500) {
      issues.set(source.id, "unsafe_site_url");
      continue;
    }
    const activation = { ...site, active, instanceId };
    const rows = sites.get(source.license_id);
    if (rows) rows.push(activation);
    else sites.set(source.license_id, [activation]);
  }
  return { sites, issues };
}

async function writeLicense(
  { db, d1, auth: { sellerId } }: Context,
  { connectionId, brandId, storeSlug }: Plan,
  row: Candidate,
  { customerId, productId, planId, createdAt, endsAt, activationLimit, disabledAt }: Entitlement,
  sites: Activation[],
  at: string,
): Promise<WriteResult> {
  const sourceId = row.source.id;
  const licenseId = newId("lic");
  const source = selectEddSources(
    db,
    sellerId,
    and(
      eq(connections.id, connectionId),
      eq(connections.brandId, brandId),
      eq(connections.externalStoreId, storeSlug),
    ),
  );
  const eligible = sql`EXISTS (
    SELECT 1 FROM (${source}) AS source
    JOIN products p ON p.id = ${productId} AND p.seller_id = ${sellerId} AND p.brand_id = ${brandId}
    JOIN plans pl ON pl.id = ${planId} AND pl.seller_id = p.seller_id AND pl.product_id = p.id
    JOIN plan_grants g ON g.plan_id = pl.id AND g.seller_id = p.seller_id AND g.product_id = p.id
    JOIN customers c ON c.id = ${customerId} AND c.seller_id = p.seller_id
  )`;
  const binding = sql`ref.seller_id = ${sellerId} AND ref.connection_id = ${connectionId}
    AND ref.kind = ${eddLicenseRef} AND ref.external_id = ${sourceId}`;
  const keyMatch = sql`l.seller_id = ${sellerId} AND l.key_normalized = ${row.keyNormalized}`;

  // SQLite changes() gates each dependent insert on the preceding insert in the same D1 batch.
  const inserted = sql`changes() = 1`;
  try {
    const results = await d1.batch<{ code: string; licenseId: string | null }>([
      statement(
        d1,
        sql`INSERT INTO licenses
          (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, paid_until,
           activation_limit, disabled_at, disabled_reason, source, external_license_id, created_at, updated_at)
        SELECT ${licenseId}, ${sellerId}, ${row.key}, ${row.keyNormalized}, ${productId}, ${planId},
          ${customerId}, ${endsAt}, ${activationLimit}, ${disabledAt}, ${disabledAt ? "manual" : null},
          'edd', ${sourceId}, ${createdAt}, ${at}
        WHERE ${eligible} AND NOT EXISTS (SELECT 1 FROM external_refs ref WHERE ${binding})
        ON CONFLICT (seller_id, key_normalized) DO NOTHING`,
      ),
      statement(
        d1,
        sql`INSERT INTO external_refs
          (id, seller_id, connection_id, kind, external_id, target_id, created_at, updated_at)
        SELECT ${newId("xrf")}, ${sellerId}, ${connectionId}, ${eddLicenseRef}, ${sourceId},
          ${licenseId}, ${at}, ${at}
        WHERE ${inserted}`,
      ),
      statement(
        d1,
        sql`INSERT INTO license_periods (id, seller_id, license_id, starts_at, ends_at, created_at, updated_at)
        SELECT ${`per_${licenseId.slice(4)}`}, ${sellerId}, ${licenseId}, ${createdAt}, ${endsAt}, ${at}, ${at}
        WHERE ${inserted}`,
      ),
      ...sites.map(({ siteUrl, normalized, kind, instanceId, active }) =>
        statement(
          d1,
          sql`INSERT INTO activations
            (id, seller_id, license_id, product_id, instance_id, site_url, site_url_normalized, kind,
             first_seen_at, last_seen_at, deactivated_at, created_at, updated_at)
          SELECT ${newId("act")}, ${sellerId}, ${licenseId}, ${productId}, ${instanceId}, ${siteUrl},
            ${normalized}, ${kind}, ${at}, ${at}, ${active ? null : at}, ${at}, ${at}
          WHERE ${inserted}`,
        ),
      ),
      statement(
        d1,
        sql`SELECT
          CASE
            WHEN NOT ${eligible} THEN 'source_or_mapping_changed'
            WHEN l.id IS NOT NULL THEN 'matched'
            WHEN ref.id IS NOT NULL THEN 'source_license_binding_conflict'
            WHEN EXISTS (SELECT 1 FROM licenses l WHERE ${keyMatch}) THEN 'existing_normalized_key'
            ELSE 'write_failed'
          END AS code, l.id AS licenseId
        FROM (SELECT 1)
        LEFT JOIN external_refs ref ON ${binding}
        LEFT JOIN licenses l ON l.id = ref.target_id AND ${keyMatch}
          AND l.source = 'edd' AND (l.external_license_id IS NULL OR l.external_license_id = ${sourceId})
          AND l.customer_id = ${customerId} AND l.product_id = ${productId} AND l.plan_id = ${planId}
          AND EXISTS (
            SELECT 1 FROM license_periods p
            WHERE p.id = 'per_' || substr(l.id, 5) AND p.seller_id = l.seller_id
              AND p.license_id = l.id AND p.payment_id IS NULL
          )`,
      ),
    ]);
    const result = results.at(-1)?.results[0];
    if (result?.code === "matched" && result.licenseId) {
      return results[0]?.meta.changes === 1
        ? { outcome: "imported", licenseId, activationCount: sites.length }
        : { outcome: "replayed", licenseId: result.licenseId };
    }
    return { outcome: "skipped", code: result?.code ?? "write_failed" };
  } catch {
    return { outcome: "skipped", code: "write_failed" };
  }
}

export async function writeEddImportForSeller(ctx: Context, request: unknown) {
  let plan: Plan;
  try {
    plan = await planEddImportForSeller(ctx, request, { checkConflicts: false });
  } catch (error) {
    const code =
      error instanceof Refusal
        ? error.code
        : error instanceof ZodError
          ? "invalid_input"
          : "planning_failed";
    return { ok: false as const, code };
  }

  const at = ctx.now().toISOString();
  const issues = issuesById(plan, "license");
  const { sites, issues: siteIssues } = importSites(plan);
  const results: (WriteResult & { sourceId: string })[] = [];
  const bindings = new Map<string, EddEntitlementBinding>();
  for (const row of plan.licenses) {
    const sourceId = row.source.id;
    const code = issues.get(sourceId);
    const facts = entitlement(row, at);
    const result: WriteResult =
      code || !facts
        ? { outcome: "skipped", code: code ?? "inconsistent_entitlement" }
        : await writeLicense(ctx, plan, row, facts, sites.get(sourceId) ?? [], at);
    results.push({ sourceId, ...result });
    if (facts && result.outcome !== "skipped") {
      bindings.set(sourceId, {
        sourceId,
        licenseId: result.licenseId,
        keyNormalized: row.keyNormalized,
        productId: facts.productId,
        planId: facts.planId,
      });
    }
  }
  const historicalPayments = [];
  for (const projected of plan.historicalSales) {
    const { orderIndex } = projected;
    if ("code" in projected) {
      historicalPayments.push({ orderIndex, outcome: "skipped" as const, code: projected.code });
      continue;
    }
    const { sale } = projected;
    const matched = sale.sourceLicenseIds.flatMap((id) => bindings.get(id) ?? []);
    const code =
      sale.paidAt > at
        ? "unresolved_payment_date"
        : matched.length !== sale.sourceLicenseIds.length
          ? "unresolved_entitlement_binding"
          : null;
    const result = code
      ? { outcome: "skipped" as const, code }
      : await writeEddHistoricalSale(ctx, plan, sale, matched, at);
    historicalPayments.push({ orderIndex, ...result });
  }
  return {
    ok: true as const,
    connectionId: plan.connectionId,
    licenses: results,
    activationIssues: [...siteIssues].map(([sourceId, code]) => ({ sourceId, code })),
    historicalPayments,
  };
}
