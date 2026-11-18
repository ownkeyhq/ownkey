import { sql } from "drizzle-orm";
import { newId } from "../ids";
import { normalizeSiteUrl, type SiteKind, siteKind } from "../sites/patterns";
import { type LicenseForProduct, mayDownload, stateOf } from "./access";
import { statement } from "./ledger";

const dayMs = 24 * 60 * 60 * 1000;

export interface Activation {
  instanceId: string;
  siteUrl: string;
  kind: SiteKind;
}

export type ActivateResult =
  | { ok: true; activation: Activation; created: boolean }
  | { ok: false; reason: "disabled" | "expired" | "limit" | "invalid_url" };

interface ActiveRow {
  id: string;
  instance_id: string;
  site_url: string;
  kind: SiteKind;
  last_seen_at: string;
}

async function activeRow(
  d1: D1Database,
  license: LicenseForProduct,
  productId: string,
  normalized: string,
): Promise<ActiveRow | null> {
  return d1
    .prepare(
      "SELECT id, instance_id, site_url, kind, last_seen_at FROM activations WHERE license_id = ? AND product_id = ? AND site_url_normalized = ? AND deactivated_at IS NULL",
    )
    .bind(license.id, productId, normalized)
    .first<ActiveRow>();
}

export async function touch(d1: D1Database, activationId: string, now: Date): Promise<void> {
  const dayAgo = new Date(now.getTime() - dayMs).toISOString();
  await d1
    .prepare(
      "UPDATE activations SET last_seen_at = ?, updated_at = ? WHERE id = ? AND last_seen_at < ?",
    )
    .bind(now.toISOString(), now.toISOString(), activationId, dayAgo)
    .run();
}

function slotFree(license: LicenseForProduct, productId: string, kind: SiteKind) {
  if (license.activationLimit === null) return sql`1`;
  const counted = kind === "production" || !license.siteExemption;
  const others = license.siteExemption
    ? counted
      ? sql`kind = 'production'`
      : sql`kind <> 'production'`
    : sql`1`;
  const cap = counted ? license.activationLimit : license.freeSites;
  const product = counted ? sql`AND product_id = ${productId}` : sql``;
  return sql`(SELECT count(*) FROM activations WHERE license_id = ${license.id} ${product} AND deactivated_at IS NULL AND ${others}) < ${cap}`;
}

export async function activate(
  d1: D1Database,
  license: LicenseForProduct,
  productId: string,
  siteUrl: string,
  reportedEnvironment: string | null,
  now: Date,
): Promise<ActivateResult> {
  const normalized = normalizeSiteUrl(siteUrl);
  if (normalized === "" || normalized.length > 500) return { ok: false, reason: "invalid_url" };
  if (stateOf(license, now) === "disabled") return { ok: false, reason: "disabled" };
  if (!mayDownload(license, now)) return { ok: false, reason: "expired" };
  const kind = siteKind(siteUrl);
  const existing = await activeRow(d1, license, productId, normalized);
  if (existing) {
    if (existing.kind !== kind) {
      await d1
        .prepare("UPDATE activations SET kind = ?, updated_at = ? WHERE id = ?")
        .bind(kind, now.toISOString(), existing.id)
        .run();
    }
    await touch(d1, existing.id, now);
    return {
      ok: true,
      created: false,
      activation: { instanceId: existing.instance_id, siteUrl: existing.site_url, kind },
    };
  }

  const at = now.toISOString();
  const free = slotFree(license, productId, kind);
  const reactivated = await statement(
    d1,
    sql`UPDATE activations SET deactivated_at = NULL, kind = ${kind}, site_url = ${siteUrl.trim()},
      reported_environment = ${reportedEnvironment}, last_seen_at = ${at}, updated_at = ${at}
    WHERE id = (SELECT id FROM activations WHERE license_id = ${license.id} AND product_id = ${productId}
        AND site_url_normalized = ${normalized} AND deactivated_at IS NOT NULL
        ORDER BY deactivated_at DESC, id LIMIT 1)
      AND ${free}
      AND NOT EXISTS (SELECT 1 FROM activations WHERE license_id = ${license.id} AND product_id = ${productId}
        AND site_url_normalized = ${normalized} AND deactivated_at IS NULL)`,
  ).run();
  let created = reactivated.meta.changes > 0;
  if (!created) {
    const inserted = await statement(
      d1,
      sql`INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url,
        site_url_normalized, kind, reported_environment, first_seen_at, last_seen_at, created_at, updated_at)
      SELECT ${newId("act")}, ${license.sellerId}, ${license.id}, ${productId}, ${crypto.randomUUID()},
        ${siteUrl.trim()}, ${normalized}, ${kind}, ${reportedEnvironment}, ${at}, ${at}, ${at}, ${at}
      WHERE ${free}
        AND NOT EXISTS (SELECT 1 FROM activations WHERE license_id = ${license.id} AND product_id = ${productId}
          AND site_url_normalized = ${normalized} AND deactivated_at IS NOT NULL)
      ON CONFLICT DO NOTHING`,
    ).run();
    created = inserted.meta.changes > 0;
  }
  const row = await activeRow(d1, license, productId, normalized);
  if (row) {
    return {
      ok: true,
      created,
      activation: { instanceId: row.instance_id, siteUrl: row.site_url, kind: row.kind },
    };
  }
  return { ok: false, reason: "limit" };
}

export async function deactivate(
  d1: D1Database,
  license: LicenseForProduct,
  productId: string,
  target: { instanceId: string } | { siteUrl: string },
  now: Date,
): Promise<boolean> {
  const at = now.toISOString();
  const match =
    "instanceId" in target
      ? sql`instance_id = ${target.instanceId}`
      : sql`site_url_normalized = ${normalizeSiteUrl(target.siteUrl)}`;
  const result = await statement(
    d1,
    sql`UPDATE activations SET deactivated_at = ${at}, updated_at = ${at}
      WHERE license_id = ${license.id} AND product_id = ${productId} AND deactivated_at IS NULL AND ${match}`,
  ).run();
  return result.meta.changes > 0;
}

export async function findActivation(
  d1: D1Database,
  license: LicenseForProduct,
  productId: string,
  target: { instanceId: string } | { siteUrl: string },
): Promise<(ActiveRow & { site_url_normalized: string }) | null> {
  const match =
    "instanceId" in target
      ? sql`instance_id = ${target.instanceId}`
      : sql`site_url_normalized = ${normalizeSiteUrl(target.siteUrl)}`;
  return statement(
    d1,
    sql`SELECT id, instance_id, site_url, site_url_normalized, kind, last_seen_at FROM activations
      WHERE license_id = ${license.id} AND product_id = ${productId} AND deactivated_at IS NULL AND ${match}`,
  ).first();
}
