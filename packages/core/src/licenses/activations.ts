import { getTableColumns, type SQL, sql } from "drizzle-orm";
import { activations } from "../db/schema";
import { sha256Hex } from "../encoding";
import { newId } from "../ids";
import { normalizeSiteUrl, type SiteKind, siteKind } from "../sites/patterns";
import { type LicenseForProduct, mayDownload, stateOf } from "./access";
import { statement } from "./ledger";

const dayMs = 24 * 60 * 60 * 1000;
export const siteActivation = sql`${activations.kind} <> 'machine'`;
const { fingerprintHash: _fingerprintHash, ...activationColumns } = getTableColumns(activations);
export const siteColumns = { ...activationColumns, kind: sql<SiteKind>`${activations.kind}` };
export type SiteActivationRow = Omit<
  typeof activations.$inferSelect,
  "fingerprintHash" | "kind"
> & {
  kind: SiteKind;
};

export interface Activation {
  instanceId: string;
  siteUrl: string;
  kind: SiteKind;
}

type ActivationDenial = "disabled" | "expired";
export type ActivateResult<T = Activation, Reason = ActivationDenial | "limit" | "invalid_url"> =
  | { ok: true; activation: T; created: boolean }
  | { ok: false; reason: Reason };

interface ActiveRow {
  id: string;
  instance_id: string;
  site_url: string;
  site_url_normalized: string;
  kind: SiteKind;
  last_seen_at: string;
}

async function activeRow(
  d1: D1Database,
  license: LicenseForProduct,
  productId: string,
  match: SQL,
): Promise<ActiveRow | null> {
  return statement(
    d1,
    sql`SELECT id, instance_id, site_url, site_url_normalized, kind, last_seen_at FROM activations
      WHERE license_id = ${license.id} AND product_id = ${productId} AND deactivated_at IS NULL
        AND ${siteActivation} AND ${match}`,
  ).first<ActiveRow>();
}

function touchStatement(d1: D1Database, where: SQL, now: Date) {
  const dayAgo = new Date(now.getTime() - dayMs).toISOString();
  const at = now.toISOString();
  return statement(
    d1,
    sql`UPDATE activations SET last_seen_at = ${at}, updated_at = ${at}
      WHERE ${where} AND last_seen_at < ${dayAgo}`,
  );
}

export async function touch(d1: D1Database, activationId: string, now: Date): Promise<void> {
  await touchStatement(d1, sql`id = ${activationId} AND ${siteActivation}`, now).run();
}

function activationDenied(license: LicenseForProduct, now: Date): ActivationDenial | null {
  if (stateOf(license, now) === "disabled") return "disabled";
  return mayDownload(license, now) ? null : "expired";
}

function slotFree(license: LicenseForProduct, productId: string, kind: SiteKind | "machine") {
  if (license.activationLimit === null) return sql`1`;
  const counted = kind === "production" || kind === "machine" || !license.siteExemption;
  const others = license.siteExemption
    ? counted
      ? sql`kind IN ('production', 'machine')`
      : sql`kind IN ('local', 'staging')`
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
  const denied = activationDenied(license, now);
  if (denied) return { ok: false, reason: denied };
  const match = sql`site_url_normalized = ${normalized}`;
  const existing = await activeRow(d1, license, productId, match);
  if (existing) {
    const kind = siteKind(existing.site_url);
    let activeKind = existing.kind;
    if (existing.kind !== kind) {
      const changesSlot =
        license.siteExemption && (existing.kind === "production") !== (kind === "production");
      const free = changesSlot ? slotFree(license, productId, kind) : sql`1`;
      const updated = await statement(
        d1,
        sql`UPDATE activations SET kind = ${kind}, updated_at = ${now.toISOString()}
          WHERE id = ${existing.id} AND ${siteActivation} AND deactivated_at IS NULL
            AND site_url = ${existing.site_url} AND (kind = ${kind} OR ${free})
          RETURNING kind`,
      ).first<{ kind: SiteKind }>();
      activeKind = updated?.kind ?? activeKind;
    }
    await touch(d1, existing.id, now);
    return {
      ok: true,
      created: false,
      activation: {
        instanceId: existing.instance_id,
        siteUrl: existing.site_url,
        kind: activeKind,
      },
    };
  }

  const at = now.toISOString();
  const kind = siteKind(siteUrl);
  const free = slotFree(license, productId, kind);
  const reactivated = await statement(
    d1,
    sql`UPDATE activations SET deactivated_at = NULL, kind = ${kind}, site_url = ${siteUrl.trim()},
      reported_environment = ${reportedEnvironment}, last_seen_at = ${at}, updated_at = ${at}
    WHERE id = (SELECT id FROM activations WHERE license_id = ${license.id} AND product_id = ${productId}
        AND ${siteActivation} AND ${match} AND deactivated_at IS NOT NULL
        ORDER BY deactivated_at DESC, id LIMIT 1)
      AND ${free}
      AND NOT EXISTS (SELECT 1 FROM activations WHERE license_id = ${license.id} AND product_id = ${productId}
        AND ${siteActivation} AND ${match} AND deactivated_at IS NULL)`,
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
          AND ${siteActivation} AND ${match} AND deactivated_at IS NOT NULL)
      ON CONFLICT DO NOTHING`,
    ).run();
    created = inserted.meta.changes > 0;
  }
  const row = await activeRow(d1, license, productId, match);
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
      WHERE license_id = ${license.id} AND product_id = ${productId} AND deactivated_at IS NULL
        AND ${siteActivation} AND ${match}`,
  ).run();
  return result.meta.changes > 0;
}

export function findActivation(
  d1: D1Database,
  license: LicenseForProduct,
  productId: string,
  target: { instanceId: string } | { siteUrl: string },
): Promise<ActiveRow | null> {
  const match =
    "instanceId" in target
      ? sql`instance_id = ${target.instanceId}`
      : sql`site_url_normalized = ${normalizeSiteUrl(target.siteUrl)}`;
  return activeRow(d1, license, productId, match);
}

type MachineTarget =
  | { instanceId: string; fingerprint?: string | undefined }
  | { instanceId?: undefined; fingerprint: string };

interface MachineRow {
  instance_id: string;
}

export async function hasMachineActivationColumn(d1: D1Database): Promise<boolean> {
  const { results } = await d1.prepare("PRAGMA table_info(activations)").all<{ name: string }>();
  if (results.length === 0) throw new Error("Missing activations table");
  return results.some(({ name }) => name === "fingerprint_hash");
}

function fingerprintHash(license: LicenseForProduct, productId: string, fingerprint: string) {
  return sha256Hex(JSON.stringify([license.id, productId, fingerprint]));
}

function machineScope(license: LicenseForProduct, productId: string) {
  return sql`license_id = ${license.id} AND product_id = ${productId} AND kind = 'machine'`;
}

async function activeMachine(license: LicenseForProduct, productId: string, target: MachineTarget) {
  const scope = machineScope(license, productId);
  const instance =
    target.instanceId === undefined ? sql`` : sql`AND instance_id = ${target.instanceId}`;
  const fingerprint =
    target.fingerprint === undefined
      ? sql``
      : sql`AND fingerprint_hash = ${await fingerprintHash(license, productId, target.fingerprint)}`;
  return sql`${scope} AND deactivated_at IS NULL ${instance} ${fingerprint}`;
}

export async function activateMachine(
  d1: D1Database,
  license: LicenseForProduct,
  productId: string,
  fingerprint: string,
  now: Date,
): Promise<ActivateResult<MachineRow, ActivationDenial | "limit">> {
  const denied = activationDenied(license, now);
  if (denied) return { ok: false, reason: denied };
  const hash = await fingerprintHash(license, productId, fingerprint);
  const match = sql`${machineScope(license, productId)} AND fingerprint_hash = ${hash}`;
  const active = sql`${match} AND deactivated_at IS NULL`;
  const free = slotFree(license, productId, "machine");
  const at = now.toISOString();
  const instanceId = crypto.randomUUID();
  // The legacy unique index includes machine rows. Normalized site URLs start in lowercase.
  const siteIndexValue = `MACHINE:${instanceId}`;
  const [reactivated, inserted, , found] = await d1.batch<MachineRow>([
    statement(
      d1,
      sql`UPDATE activations SET deactivated_at = NULL, last_seen_at = ${at}, updated_at = ${at}
        WHERE id = (SELECT id FROM activations WHERE ${match} AND deactivated_at IS NOT NULL
          ORDER BY deactivated_at DESC, id LIMIT 1)
          AND ${free} AND NOT EXISTS (SELECT 1 FROM activations WHERE ${active})`,
    ),
    statement(
      d1,
      sql`INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url,
        site_url_normalized, kind, fingerprint_hash, first_seen_at, last_seen_at, created_at, updated_at)
      SELECT ${newId("act")}, ${license.sellerId}, ${license.id}, ${productId}, ${instanceId},
        '', ${siteIndexValue}, 'machine', ${hash}, ${at}, ${at}, ${at}, ${at}
      WHERE ${free} AND NOT EXISTS (SELECT 1 FROM activations WHERE ${match})`,
    ),
    touchStatement(d1, active, now),
    statement(d1, sql`SELECT instance_id FROM activations WHERE ${active}`),
  ]);
  const row = found?.results[0];
  return row
    ? {
        ok: true,
        activation: row,
        created: (reactivated?.meta.changes ?? 0) + (inserted?.meta.changes ?? 0) > 0,
      }
    : { ok: false, reason: "limit" };
}

export async function findMachine(
  d1: D1Database,
  license: LicenseForProduct,
  productId: string,
  target: MachineTarget,
  now: Date,
): Promise<MachineRow | null> {
  const active = await activeMachine(license, productId, target);
  const [, found] = await d1.batch<MachineRow>([
    touchStatement(d1, active, now),
    statement(d1, sql`SELECT instance_id FROM activations WHERE ${active}`),
  ]);
  return found?.results[0] ?? null;
}

export async function deactivateMachine(
  d1: D1Database,
  license: LicenseForProduct,
  productId: string,
  target: MachineTarget,
  now: Date,
): Promise<boolean> {
  const active = await activeMachine(license, productId, target);
  const at = now.toISOString();
  const result = await statement(
    d1,
    sql`UPDATE activations SET deactivated_at = ${at}, updated_at = ${at} WHERE ${active}`,
  ).run();
  return result.meta.changes > 0;
}
