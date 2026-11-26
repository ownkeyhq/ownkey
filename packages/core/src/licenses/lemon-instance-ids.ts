import { type SQL, sql } from "drizzle-orm";
import { newId } from "../ids";
import { siteKind } from "../sites/patterns";
import type { LicenseForProduct } from "./access";
import { statement } from "./ledger";

export async function lemonInstanceIdsAvailable(d1: D1Database): Promise<boolean> {
  return Boolean(
    await d1
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lemon_instance_ids'")
      .first(),
  );
}

export function recordLemonInstanceIds(d1: D1Database, selection: SQL) {
  return statement(
    d1,
    sql`INSERT INTO lemon_instance_ids (id, seller_id, license_id, instance_id, activation_id, release_id)
      ${selection}
      ON CONFLICT (license_id, instance_id) DO NOTHING`,
  );
}

export async function mirrorLemonActivation(
  d1: D1Database,
  license: LicenseForProduct,
  instanceId: string,
  site: { url: string; normalized: string },
  at: string,
): Promise<boolean | null> {
  const key = sql`license_id = ${license.id} AND instance_id = ${instanceId}`;
  const target = sql`license_id = ${license.id} AND product_id = ${license.productId}
    AND site_url_normalized = ${site.normalized} AND kind <> 'machine'`;
  const activeSite = sql`SELECT id FROM activations WHERE ${target} AND deactivated_at IS NULL`;
  const mappedSite = sql`SELECT activation_id FROM lemon_instance_ids WHERE ${key}`;
  const writable = sql`NOT EXISTS (SELECT 1 FROM lemon_instance_ids WHERE ${key}
      AND (release_id IS NOT NULL OR activation_id NOT IN (SELECT id FROM activations WHERE ${target})))
    AND NOT EXISTS (SELECT 1 FROM activations WHERE ${key} AND NOT (${target}))`;
  const inactive = sql`SELECT id FROM activations
    WHERE ${target} AND deactivated_at IS NOT NULL AND (
      id = (${mappedSite}) OR instance_id = ${instanceId}
      OR EXISTS (SELECT 1 FROM lemon_instance_ids
        WHERE license_id = activations.license_id AND instance_id = activations.instance_id
          AND activation_id = activations.id)
    )
    ORDER BY id = (${mappedSite}) DESC, instance_id = ${instanceId} DESC, deactivated_at DESC, id
    LIMIT 1`;
  const kind = siteKind(site.url);
  const [, , , result] = await d1.batch<{ active: number }>([
    statement(
      d1,
      sql`UPDATE activations SET deactivated_at = NULL, site_url = ${site.url}, kind = ${kind},
        last_seen_at = ${at}, updated_at = ${at}
        WHERE id = (${inactive}) AND ${writable} AND NOT EXISTS (${activeSite})`,
    ),
    statement(
      d1,
      sql`INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url,
        site_url_normalized, kind, first_seen_at, last_seen_at, created_at, updated_at)
        SELECT ${newId("act")}, ${license.sellerId}, ${license.id}, ${license.productId}, ${instanceId},
          ${site.url}, ${site.normalized}, ${kind}, ${at}, ${at}, ${at}, ${at}
        WHERE ${writable} AND NOT EXISTS (${activeSite})`,
    ),
    statement(
      d1,
      sql`INSERT INTO lemon_instance_ids (id, seller_id, license_id, instance_id, activation_id)
        SELECT ${newId("lai")}, ${license.sellerId}, ${license.id}, ${instanceId}, id
        FROM (${activeSite}) WHERE ${writable}
        ON CONFLICT (license_id, instance_id) DO UPDATE
        SET activation_id = excluded.activation_id, updated_at = ${at}
        WHERE activation_id <> excluded.activation_id`,
    ),
    statement(
      d1,
      sql`SELECT (external.release_id IS NULL AND site.deactivated_at IS NULL) AS active
        FROM (SELECT id, deactivated_at FROM activations WHERE ${target}) site
        JOIN (SELECT activation_id, release_id FROM lemon_instance_ids WHERE ${key}) external
          ON external.activation_id = site.id`,
    ),
  ]);
  const row = result?.results[0];
  return row ? row.active === 1 : null;
}
