import { type SQLWrapper, sql } from "drizzle-orm";
import { type HostedTierId, hostedTierIds, hostedTiers } from "../billing/tiers";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import { directWriterKey, withReleaseFileWrite } from "./pause";

const gb = 1_000_000_000;
const reservationMs = 30 * 60 * 1000;
const directReservationMs = 24 * 60 * 60 * 1000;
const replacedFileMs = 60 * 60 * 1000;
export const storageClock = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

const hostedTierList = sql.raw(hostedTierIds.map((id) => `'${id}'`).join(", "));

export function hostedTierCase(value: (id: HostedTierId) => number) {
  return sql.raw(hostedTierIds.map((id) => `WHEN '${id}' THEN ${value(id)}`).join(" "));
}

export function sellerTier(sellerId: string | SQLWrapper) {
  return sql`SELECT CASE
      WHEN plan IN (${hostedTierList}) THEN plan
      WHEN plan IS NULL AND trial_ends_at IS NULL THEN 'operator_managed'
      WHEN plan IS NULL AND trial_ends_at > ${storageClock} THEN 'trial'
      ELSE 'inactive'
    END AS tier FROM sellers WHERE id = ${sellerId}`;
}

function usageQuery(sellerId: string) {
  return sql`WITH tier AS (${sellerTier(sellerId)}), quota AS (
    SELECT tier,
      CASE tier
        WHEN 'operator_managed' THEN NULL
        WHEN 'trial' THEN ${gb}
        WHEN 'inactive' THEN 0
        ELSE ${5 * gb}
      END AS file_limit_bytes,
      CASE tier
        WHEN 'operator_managed' THEN NULL
        WHEN 'trial' THEN ${5 * gb}
        ${hostedTierCase((id) => hostedTiers[id].storageGb * gb)}
        ELSE 0
      END AS storage_limit_bytes,
      (SELECT coalesce(sum(size), 0) FROM release_assets WHERE seller_id = ${sellerId}) AS committed_bytes,
      (SELECT coalesce(sum(size), 0) FROM storage_reservations WHERE seller_id = ${sellerId}) AS reserved_bytes
    FROM tier
  )`;
}

interface Quota {
  tier: "operator_managed" | "trial" | HostedTierId | "inactive";
  file_limit_bytes: number | null;
  storage_limit_bytes: number | null;
  committed_bytes: number;
  reserved_bytes: number;
}

interface ProductUsage {
  product_id: string;
  committed_bytes: number;
  reserved_bytes: number;
}

function available(quota: Quota) {
  return quota.storage_limit_bytes === null
    ? null
    : Math.max(0, quota.storage_limit_bytes - quota.committed_bytes - quota.reserved_bytes);
}

async function storageReady(d1: D1Database) {
  return (
    (await d1
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'storage_reservations'")
      .first()) !== null
  );
}

function storageUnavailable() {
  return new Refusal("storage_unavailable", "Release storage is temporarily unavailable", 503);
}

export async function withQuotaFileWrite<T>(ctx: OpContext, write: () => Promise<T>): Promise<T> {
  return withReleaseFileWrite(ctx.files, write, (await storageReady(ctx.d1)) ? "quota" : "legacy");
}

export async function storageUsage(ctx: OpContext) {
  if (!(await storageReady(ctx.d1))) throw storageUnavailable();
  const sellerId = ctx.auth.sellerId;
  const [quota, products] = await ctx.d1.batch<Quota | ProductUsage>([
    statement(ctx.d1, sql`${usageQuery(sellerId)} SELECT * FROM quota`),
    statement(
      ctx.d1,
      sql`
      SELECT product_id, sum(committed) AS committed_bytes, sum(reserved) AS reserved_bytes
      FROM (
        SELECT r.product_id, a.size AS committed, 0 AS reserved
        FROM release_assets a JOIN releases r ON r.id = a.release_id
        WHERE a.seller_id = ${sellerId}
        UNION ALL
        SELECT product_id, 0, size FROM storage_reservations WHERE seller_id = ${sellerId}
      )
      GROUP BY product_id ORDER BY product_id
    `,
    ),
  ]);
  if (!quota || !products) throw new Error("Storage usage batch is incomplete");
  const current = quota.results[0] as Quota | undefined;
  if (!current) throw new Refusal("not_found", "Seller not found", 404);
  return {
    ...current,
    available_bytes: available(current),
    products: products.results as ProductUsage[],
  };
}

export interface Reservation {
  id: string;
  productId: string;
  r2Key: string;
  size: number;
}

export async function reserveStorage(
  ctx: OpContext,
  reservations: readonly Reservation[],
  directUpload?: string,
) {
  if (reservations.length === 0) return "reserved";
  const sellerId = ctx.auth.sellerId;
  if (!(await storageReady(ctx.d1))) {
    const seller = await statement(ctx.d1, sellerTier(sellerId)).first<Pick<Quota, "tier">>();
    if (seller?.tier === "operator_managed") return "legacy";
    throw storageUnavailable();
  }
  const lifetime = directUpload === undefined ? reservationMs : directReservationMs;
  const expiresAt = new Date(+ctx.now() + lifetime).toISOString();
  const size = reservations.reduce((sum, reservation) => sum + reservation.size, 0);
  const largest = reservations.reduce((max, reservation) => Math.max(max, reservation.size), 0);
  const [insert, snapshot] = await ctx.d1
    .batch<Quota>([
      statement(
        ctx.d1,
        sql`
      ${usageQuery(sellerId)}
      INSERT INTO storage_reservations (id, seller_id, product_id, r2_key, size, expires_at${directUpload === undefined ? sql`` : sql`, direct_upload`})
      SELECT json_extract(file.value, '$.id'), ${sellerId}, json_extract(file.value, '$.productId'),
        json_extract(file.value, '$.r2Key'), json_extract(file.value, '$.size'), ${expiresAt}${directUpload === undefined ? sql`` : sql`, ${directUpload}`}
      FROM quota CROSS JOIN json_each(${JSON.stringify(reservations)}) AS file
      WHERE tier <> 'inactive' AND ${largest} <= coalesce(file_limit_bytes, ${largest})
        AND committed_bytes + reserved_bytes + ${size}
          <= coalesce(storage_limit_bytes, committed_bytes + reserved_bytes + ${size})
        ${
          directUpload === undefined
            ? sql``
            : sql`AND NOT EXISTS (
          SELECT 1 FROM release_assets WHERE id = json_extract(file.value, '$.id')
        )`
        }
    `,
      ),
      statement(ctx.d1, sql`${usageQuery(sellerId)} SELECT * FROM quota`),
    ])
    .catch((error: unknown) => {
      if (
        error instanceof Error &&
        error.message.includes("release file reservation blocked by removal")
      ) {
        throw new Refusal("conflict", "Finish pending removal or use a new upload request ID", 409);
      }
      throw error;
    });
  if (!insert || !snapshot) throw new Error("Storage reservation batch is incomplete");
  if (insert.meta.changes === reservations.length) return "reserved";
  const quota = snapshot.results[0];
  if (!quota) throw new Refusal("not_found", "Seller not found", 404);
  if (quota.tier === "inactive") {
    throw new Refusal(
      "storage_inactive",
      "An active trial or hosted plan is required to upload",
      403,
    );
  }
  if (quota.file_limit_bytes !== null && largest > quota.file_limit_bytes) {
    throw new Refusal(
      "storage_file_limit",
      `File exceeds the ${quota.file_limit_bytes}-byte plan limit`,
      413,
    );
  }
  throw new Refusal(
    "storage_quota_exceeded",
    `Storage quota exceeded. ${quota.committed_bytes} bytes stored, ${quota.reserved_bytes} reserved, ${available(quota)} available.`,
    409,
  );
}

export async function commitStorage(
  ctx: OpContext,
  id: string,
  asset: {
    releaseId: string;
    filename: string;
    legacyKey: string | null;
    sha256: string;
    planIds: string[] | null;
    replaces: string | null;
    reservationKey?: string;
  },
): Promise<boolean> {
  const [insert] = await ctx.d1.batch([
    statement(
      ctx.d1,
      sql`
      INSERT INTO release_assets (id, seller_id, release_id, filename, r2_key, sha256, size, plan_ids, replaces)
      SELECT id, seller_id, ${asset.releaseId}, ${asset.filename}, coalesce(${asset.legacyKey}, r2_key),
        ${asset.sha256}, size, ${asset.planIds === null ? null : JSON.stringify(asset.planIds)}, ${asset.replaces}
      FROM storage_reservations
      WHERE id = ${id} AND seller_id = ${ctx.auth.sellerId}
        AND reclaiming = 0 AND expires_at > ${storageClock}
        ${asset.reservationKey === undefined ? sql`` : sql`AND r2_key = ${asset.reservationKey}`}
      ON CONFLICT DO NOTHING
    `,
    ),
    statement(
      ctx.d1,
      sql`
      DELETE FROM storage_reservations WHERE id = ${id}
      AND EXISTS (SELECT 1 FROM release_assets WHERE id = ${id})
      ${asset.reservationKey === undefined ? sql`` : sql`AND r2_key = ${asset.reservationKey}`}
    `,
    ),
  ]);
  return insert?.meta.changes === 1;
}

export async function replaceStoredFile(
  ctx: OpContext,
  uploadId: string,
  stored: { id: string; r2Key: string; size: number },
  next: { r2Key: string; sha256: string; size: number },
): Promise<boolean> {
  const sellerId = ctx.auth.sellerId;
  const now = ctx.now();
  const switched = sql`EXISTS (SELECT 1 FROM release_assets
    WHERE id = ${stored.id} AND seller_id = ${sellerId} AND r2_key = ${next.r2Key})`;
  const [update] = await ctx.d1.batch([
    statement(
      ctx.d1,
      sql`
      UPDATE release_assets SET r2_key = ${next.r2Key}, sha256 = ${next.sha256}, size = ${next.size},
        updated_at = ${now.toISOString()}
      WHERE id = ${stored.id} AND seller_id = ${sellerId} AND r2_key = ${stored.r2Key}
        AND EXISTS (SELECT 1 FROM storage_reservations
          WHERE id = ${uploadId} AND seller_id = ${sellerId} AND r2_key = ${next.r2Key}
            AND reclaiming = 0 AND expires_at > ${storageClock})
    `,
    ),
    // Downloads that already read the old key can finish before the sweep clears its bytes.
    statement(
      ctx.d1,
      sql`
      INSERT INTO storage_reservations (id, seller_id, product_id, r2_key, size, expires_at, reclaiming)
      SELECT ${newId("ast")}, seller_id, product_id, ${stored.r2Key}, ${stored.size},
        ${new Date(+now + replacedFileMs).toISOString()}, 1
      FROM storage_reservations WHERE id = ${uploadId} AND r2_key = ${next.r2Key} AND ${switched}
    `,
    ),
    statement(
      ctx.d1,
      sql`DELETE FROM storage_reservations
        WHERE id = ${uploadId} AND r2_key = ${next.r2Key} AND ${switched}`,
    ),
  ]);
  return update?.meta.changes === 1;
}

// Read before the object: the sweep deletes the object first and this row last.
export async function awaitsCleanup(ctx: OpContext, key: string): Promise<boolean> {
  return (
    (await statement(
      ctx.d1,
      sql`SELECT 1 FROM storage_reservations WHERE seller_id = ${ctx.auth.sellerId} AND r2_key = ${key}`,
    ).first()) !== null
  );
}

interface Reclaimable {
  id: string;
  r2_key: string;
}

async function fenceStorage(d1: D1Database, files: R2Bucket, reservation: Reclaimable) {
  if (["assets", "direct-assets"].includes(reservation.r2_key.split("/")[1] ?? "")) {
    // R2 may finish an in-flight PUT after a delete. An empty object blocks its create-only commit.
    await files.put(reservation.r2_key, "");
  } else {
    // A replaced file at a legacy key. An object left there would block its filename.
    await files.delete(reservation.r2_key);
  }
  const writer = directWriterKey(reservation.r2_key);
  if (writer) await files.delete(writer);
  await statement(
    d1,
    sql`DELETE FROM storage_reservations WHERE id = ${reservation.id} AND r2_key = ${reservation.r2_key}`,
  ).run();
}

export async function abandonStorage(ctx: OpContext, id: string, key?: string) {
  const row = await statement(
    ctx.d1,
    sql`
    UPDATE storage_reservations SET reclaiming = 1, expires_at = ${storageClock}
    WHERE id = ${id} AND seller_id = ${ctx.auth.sellerId}
      ${key === undefined ? sql`` : sql`AND r2_key = ${key}`}
    RETURNING id, r2_key
  `,
  ).first<Reclaimable>();
  if (row) await fenceStorage(ctx.d1, ctx.files, row);
}

export async function discardUnusedReservations(ctx: OpContext, ids: string[]) {
  if (ids.length === 0) return;
  await statement(
    ctx.d1,
    sql`
    DELETE FROM storage_reservations WHERE seller_id = ${ctx.auth.sellerId}
      AND id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
  `,
  ).run();
}

export async function sweepStorageReservations(d1: D1Database, files: R2Bucket) {
  if (!(await storageReady(d1))) return;
  const { results } = await statement(
    d1,
    sql`
    UPDATE storage_reservations SET reclaiming = 1
    WHERE id IN (
      SELECT id FROM storage_reservations WHERE expires_at <= ${storageClock}
      ORDER BY row_number() OVER (PARTITION BY seller_id ORDER BY expires_at), expires_at LIMIT 100
    ) RETURNING id, r2_key
  `,
  ).all<Reclaimable>();
  const outcomes = await Promise.allSettled(results.map((row) => fenceStorage(d1, files, row)));
  const failed = results
    .filter((_, i) => outcomes[i]?.status === "rejected")
    .map(({ r2_key }) => r2_key);
  if (failed.length > 0) {
    // The next sweeps take other files before they try these again.
    await statement(
      d1,
      sql`UPDATE storage_reservations SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour')
        WHERE r2_key IN (SELECT value FROM json_each(${JSON.stringify(failed)}))`,
    ).run();
  }
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
}
