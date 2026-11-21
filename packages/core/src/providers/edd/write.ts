import { and, eq, sql } from "drizzle-orm";
import { ZodError } from "zod";
import { connections } from "../../db/schema";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import type { OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { isoTime } from "../../ops/shared";
import { type EddBuyer, eddBuyerCustomer, provisionEddBuyers } from "./buyers";
import { eddLicenseRef, selectEddSources } from "./connection";
import { maxEddMappingQueries, planEddImportForSeller } from "./preflight";
import {
  type EddEntitlementBinding,
  type EddEntitlementIdentity,
  findEddEntitlementBindings,
  writeEddHistoricalSale,
} from "./write-history";

type Context = Pick<OpContext, "db" | "d1" | "auth" | "now">;
type Plan = Awaited<ReturnType<typeof planEddImportForSeller>>;
type Candidate = Plan["licenses"][number];
type Site = NonNullable<Plan["activations"][number]["site"]>;
type Activation = Site & { instanceId: string; active: boolean };
type Entitlement = {
  customerId: string | EddBuyer;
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

export type EddWriteProvenance = Pick<Plan, "connectionId" | "brandId" | "storeSlug"> & {
  sellerId: string;
  snapshotDigest: string;
  acceptedAt: string;
};
type Position = { phase: "entitlements" | "history"; offset: number } | { phase: "complete" };
export type EddWriteCheckpoint = { provenance: EddWriteProvenance; position: Position };

const maxItems = 256;
const maxSliceWork = 1024;
const maxHistoryBindingBytes = 1_000_000;
const maxSourceIdLength = 20;

const nonEntitlementIssues = new Set([
  "missing_source_order",
  "invalid_order_reference",
  "duplicate_order_reference",
  "multiple_license_subscriptions",
  "existing_normalized_key",
  "source_license_binding_conflict",
]);

function issuesById(plan: Plan, entity: "license" | "activation") {
  const issues = new Map<string, string>();
  for (const { entity: kind, id, code, relatedIds } of plan.issues) {
    if (kind !== entity || nonEntitlementIssues.has(code)) continue;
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

function eligibleEntitlement(row: Candidate, issues: Map<string, string>, at: string) {
  const code = issues.get(row.source.id);
  const facts = entitlement(row, at);
  return code || !facts ? { code: code ?? "inconsistent_entitlement" } : { facts };
}

function entitlementIdentity(row: Candidate, { productId, planId }: Entitlement) {
  return { sourceId: row.source.id, keyNormalized: row.keyNormalized, productId, planId };
}

async function writeLicense(
  { db, d1, auth: { sellerId } }: Context,
  { connectionId, brandId, storeSlug }: Plan,
  row: Candidate,
  {
    customerId: buyer,
    productId,
    planId,
    createdAt,
    endsAt,
    activationLimit,
    disabledAt,
  }: Entitlement,
  sites: Activation[],
  at: string,
): Promise<WriteResult> {
  const sourceId = row.source.id;
  const licenseId = newId("lic");
  const customerId =
    typeof buyer === "string" ? sql`${buyer}` : sql`(${eddBuyerCustomer(db, sellerId, buyer)})`;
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
    return {
      outcome: "skipped",
      code: result?.code === "matched" ? "write_failed" : (result?.code ?? "write_failed"),
    };
  } catch {
    return { outcome: "skipped", code: "write_failed" };
  }
}

async function planWrite(
  ctx: Context,
  request: unknown,
  at: string,
  provenance?: EddWriteProvenance,
) {
  try {
    const plan = await planEddImportForSeller(ctx, request, {
      checkConflicts: false,
      historyAt: at,
      ...(provenance && { maxMappingQueries: maxEddMappingQueries, expectedSource: provenance }),
    });
    return { ok: true as const, plan };
  } catch (error) {
    const code =
      error instanceof Refusal
        ? error.code
        : error instanceof ZodError
          ? "invalid_input"
          : "planning_failed";
    return { ok: false as const, code };
  }
}

export async function writeEddImportForSeller(ctx: Context, request: unknown) {
  const at = ctx.now().toISOString();
  const planned = await planWrite(ctx, request, at);
  if (!planned.ok) return planned;
  const { plan } = planned;
  if (plan.buyers.length > 0) return { ok: false as const, code: "invalid_input" };

  const issues = issuesById(plan, "license");
  const { sites, issues: siteIssues } = importSites(plan);
  const results: (WriteResult & { sourceId: string })[] = [];
  const bindings = new Map<string, EddEntitlementBinding>();
  for (const row of plan.licenses) {
    const sourceId = row.source.id;
    const eligible = eligibleEntitlement(row, issues, at);
    const result: WriteResult =
      "code" in eligible
        ? { outcome: "skipped", code: eligible.code }
        : await writeLicense(ctx, plan, row, eligible.facts, sites.get(sourceId) ?? [], at);
    results.push({ sourceId, ...result });
    if ("facts" in eligible && result.outcome !== "skipped") {
      bindings.set(sourceId, {
        ...entitlementIdentity(row, eligible.facts),
        licenseId: result.licenseId,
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
    const {
      sale: { customerId, ...sale },
    } = projected;
    const matched = sale.sourceLicenseIds.flatMap((id) => bindings.get(id) ?? []);
    const code =
      sale.paidAt > at
        ? "unresolved_payment_date"
        : matched.length !== sale.sourceLicenseIds.length
          ? "unresolved_entitlement_binding"
          : null;
    const result =
      code || typeof customerId !== "string"
        ? { outcome: "skipped" as const, code: code ?? "missing_customer_mapping" }
        : await writeEddHistoricalSale(ctx, plan, { ...sale, customerId }, matched, at);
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

type SliceOutcome = { outcome: "imported" | "replayed" } | { outcome: "skipped"; code: string };
type SliceItem = ({ code: string } | { work: number; write: () => Promise<SliceOutcome> }) & {
  activationIssues?: string[];
};

function* entitlementItems(
  ctx: Context,
  plan: Plan,
  at: string,
  issues: Map<string, string>,
  rows: Candidate[],
): Generator<SliceItem> {
  const { sites, issues: siteIssues } = importSites(plan);
  const activationIssues = new Map<string, string[]>();
  for (const { source } of plan.activations) {
    const code = siteIssues.get(source.id);
    if (!code) continue;
    const codes = activationIssues.get(source.license_id);
    if (codes) codes.push(code);
    else activationIssues.set(source.license_id, [code]);
  }
  for (const row of rows) {
    const codes = activationIssues.get(row.source.id) ?? [];
    const eligible = eligibleEntitlement(row, issues, at);
    if ("code" in eligible) {
      yield { code: eligible.code, activationIssues: codes };
      continue;
    }
    if (row.source.id.length > maxSourceIdLength) {
      yield { code: "slice_item_limit" };
      continue;
    }
    const activations = sites.get(row.source.id) ?? [];
    yield {
      work: 4 + activations.length,
      activationIssues: codes,
      write: () => writeLicense(ctx, plan, row, eligible.facts, activations, at),
    };
  }
}

function* historyItems(
  ctx: Context,
  plan: Plan,
  at: string,
  issues: Map<string, string>,
  rows: Plan["historicalSales"],
): Generator<SliceItem> {
  const identities = new Map<string, EddEntitlementIdentity>();
  for (const row of plan.licenses) {
    const eligible = eligibleEntitlement(row, issues, at);
    if ("facts" in eligible)
      identities.set(row.source.id, entitlementIdentity(row, eligible.facts));
  }
  for (const projected of rows) {
    if ("code" in projected) {
      yield projected;
      continue;
    }
    const { sale } = projected;
    if (sale.paidAt > at) {
      yield { code: "unresolved_payment_date" };
      continue;
    }
    const { customerId: buyer } = sale;
    const work = 4 + sale.sourceLicenseIds.length + Number(typeof buyer !== "string");
    if (work > maxSliceWork || sale.sourceId.length > maxSourceIdLength) {
      yield { code: "slice_item_limit" };
      continue;
    }
    const expected = sale.sourceLicenseIds.flatMap((id) => identities.get(id) ?? []);
    if (expected.length !== sale.sourceLicenseIds.length) {
      yield { code: "unresolved_entitlement_binding" };
      continue;
    }
    if (expected.some(({ sourceId }) => sourceId.length > maxSourceIdLength)) {
      yield { code: "slice_item_limit" };
      continue;
    }
    yield {
      work,
      async write() {
        const customerId =
          typeof buyer === "string"
            ? buyer
            : (await eddBuyerCustomer(ctx.db, ctx.auth.sellerId, buyer))[0]?.id;
        if (customerId === undefined) {
          return { outcome: "skipped", code: "source_or_mapping_changed" };
        }
        const bindings = await findEddEntitlementBindings(ctx, plan, customerId, expected);
        return bindings
          ? writeEddHistoricalSale(
              ctx,
              plan,
              { ...sale, customerId },
              bindings,
              at,
              maxHistoryBindingBytes,
            )
          : { outcome: "skipped", code: "unresolved_entitlement_binding" };
      },
    };
  }
}

export function eddPlanFitsWriteBudget(ctx: Context, plan: Plan, at: string): boolean {
  const issues = issuesById(plan, "license");
  for (const items of [
    entitlementItems(ctx, plan, at, issues, plan.licenses),
    historyItems(ctx, plan, at, issues, plan.historicalSales),
  ]) {
    for (const item of items) {
      if ("code" in item ? item.code === "slice_item_limit" : item.work > maxSliceWork)
        return false;
    }
  }
  return true;
}

function sliceFailure(code: string, retryable = false) {
  return { ok: false as const, code, retryable };
}

function sameProvenance(left: EddWriteProvenance, right: EddWriteProvenance) {
  return (
    left.sellerId === right.sellerId &&
    left.connectionId === right.connectionId &&
    left.brandId === right.brandId &&
    left.storeSlug === right.storeSlug &&
    left.snapshotDigest === right.snapshotDigest &&
    left.acceptedAt === right.acceptedAt
  );
}

// Job storage verifies the digest of the immutable snapshot and mappings before invoking the writer.
export async function writeEddImportSliceForSeller(
  ctx: Context,
  request: unknown,
  provenance: EddWriteProvenance,
  previous?: EddWriteCheckpoint,
  limit = maxItems,
) {
  if (ctx.auth.scope !== "admin" || ctx.auth.sellerId !== provenance.sellerId) {
    return sliceFailure("forbidden");
  }
  if (previous && !sameProvenance(previous.provenance, provenance)) {
    return sliceFailure("snapshot_provenance_changed");
  }
  if (!isoTime.safeParse(provenance.acceptedAt).success) {
    return sliceFailure("invalid_snapshot_time");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maxItems) {
    return sliceFailure("invalid_slice_limit");
  }
  const start = previous?.position ?? { phase: "entitlements", offset: 0 };
  const summary = {
    phase: start.phase,
    applied: 0,
    skipped: {} as Record<string, number>,
    activationIssues: {} as Record<string, number>,
  };
  const advanced = (position: Position) => ({
    ok: true as const,
    checkpoint: { provenance, position },
    summary,
  });
  if (start.phase === "complete") return advanced(start);

  const at = new Date(provenance.acceptedAt).toISOString();
  const planned = await planWrite(ctx, request, at, provenance);
  if (!planned.ok) return sliceFailure(planned.code, planned.code === "planning_failed");
  const { plan } = planned;
  if (!previous && !eddPlanFitsWriteBudget(ctx, plan, at)) return sliceFailure("slice_item_limit");
  const issues = issuesById(plan, "license");
  const buyerCount = plan.buyers.length;
  const length =
    start.phase === "entitlements"
      ? buyerCount + plan.licenses.length
      : plan.historicalSales.length;
  if (!Number.isSafeInteger(start.offset) || start.offset < 0 || start.offset > length) {
    return sliceFailure("invalid_slice_cursor");
  }
  if (start.phase === "entitlements" && start.offset < buyerCount) {
    const end = Math.min(start.offset + limit, buyerCount);
    try {
      const skipped = await provisionEddBuyers(ctx, plan, plan.buyers.slice(start.offset, end), at);
      return {
        ...advanced({ phase: start.phase, offset: end }),
        summary: { ...summary, phase: "buyers" as const, applied: end - start.offset, skipped },
      };
    } catch {
      return sliceFailure("buyer_provisioning_failed", true);
    }
  }
  const phaseOffset = start.phase === "entitlements" ? start.offset - buyerCount : start.offset;
  const end = phaseOffset + limit;
  const items =
    start.phase === "entitlements"
      ? entitlementItems(ctx, plan, at, issues, plan.licenses.slice(phaseOffset, end))
      : historyItems(ctx, plan, at, issues, plan.historicalSales.slice(phaseOffset, end));

  let offset = start.offset;
  let remainingWork = maxSliceWork;
  for (const item of items) {
    let result: SliceOutcome;
    if ("code" in item) {
      result = { outcome: "skipped", code: item.code };
    } else {
      if (item.work > maxSliceWork) return sliceFailure("slice_item_limit");
      if (item.work > remainingWork) break;
      remainingWork -= item.work;
      try {
        result = await item.write();
      } catch {
        return sliceFailure("binding_lookup_failed", true);
      }
    }

    if (result.outcome === "skipped") {
      const { code } = result;
      if (code === "write_failed" || code === "historical_payment_write_failed") {
        return sliceFailure(code, true);
      }
      if (code === "slice_item_limit" || code === "source_or_mapping_changed") {
        return sliceFailure(code);
      }
      summary.skipped[code] = (summary.skipped[code] ?? 0) + 1;
    } else {
      summary.applied++;
    }
    for (const code of item.activationIssues ?? []) {
      summary.activationIssues[code] = (summary.activationIssues[code] ?? 0) + 1;
    }
    offset++;
  }

  if (offset < length) return advanced({ phase: start.phase, offset });
  return advanced(
    start.phase === "entitlements" ? { phase: "history", offset: 0 } : { phase: "complete" },
  );
}
