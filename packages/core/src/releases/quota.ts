import { sql } from "drizzle-orm";
import { statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";

const gb = 1_000_000_000;
const reservationMs = 30 * 60 * 1000;
const clock = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

function usageQuery(sellerId: string) {
  return sql`WITH tier AS (
    SELECT CASE
      WHEN plan IN ('start', 'grow', 'pro', 'scale') THEN plan
      WHEN plan IS NULL AND trial_ends_at IS NULL THEN 'operator_managed'
      WHEN plan IS NULL AND trial_ends_at > ${clock} THEN 'trial'
      ELSE 'inactive'
    END AS tier FROM sellers WHERE id = ${sellerId}
  ), quota AS (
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
        WHEN 'start' THEN ${25 * gb}
        WHEN 'grow' THEN ${100 * gb}
        WHEN 'pro' THEN ${250 * gb}
        WHEN 'scale' THEN ${500 * gb}
        ELSE 0
      END AS storage_limit_bytes,
      (SELECT coalesce(sum(size), 0) FROM release_assets WHERE seller_id = ${sellerId}) AS committed_bytes,
      (SELECT coalesce(sum(size), 0) FROM storage_reservations WHERE seller_id = ${sellerId}) AS reserved_bytes
    FROM tier
  )`;
}

interface Quota {
  tier: "operator_managed" | "trial" | "start" | "grow" | "pro" | "scale" | "inactive";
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

export async function storageUsage(ctx: OpContext) {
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

interface Reservation {
  id: string;
  productId: string;
  r2Key: string;
  size: number;
}

export async function reserveStorage(ctx: OpContext, reservation: Reservation) {
  const { id, productId, r2Key, size } = reservation;
  const expiresAt = new Date(+ctx.now() + reservationMs).toISOString();
  const sellerId = ctx.auth.sellerId;
  const [insert, snapshot] = await ctx.d1.batch<Quota>([
    statement(
      ctx.d1,
      sql`
      ${usageQuery(sellerId)}
      INSERT INTO storage_reservations (id, seller_id, product_id, r2_key, size, expires_at)
      SELECT ${id}, ${sellerId}, ${productId}, ${r2Key}, ${size}, ${expiresAt} FROM quota
      WHERE ${size} <= coalesce(file_limit_bytes, ${size})
        AND committed_bytes + reserved_bytes + ${size}
          <= coalesce(storage_limit_bytes, committed_bytes + reserved_bytes + ${size})
    `,
    ),
    statement(ctx.d1, sql`${usageQuery(sellerId)} SELECT * FROM quota`),
  ]);
  if (!insert || !snapshot) throw new Error("Storage reservation batch is incomplete");
  if (insert.meta.changes === 1) return;
  const quota = snapshot.results[0];
  if (!quota) throw new Refusal("not_found", "Seller not found", 404);
  if (quota.tier === "inactive") {
    throw new Refusal(
      "storage_inactive",
      "An active trial or hosted plan is required to upload",
      403,
    );
  }
  if (quota.file_limit_bytes !== null && size > quota.file_limit_bytes) {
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
        AND reclaiming = 0 AND expires_at > ${clock}
      ON CONFLICT DO NOTHING
    `,
    ),
    statement(
      ctx.d1,
      sql`
      DELETE FROM storage_reservations WHERE id = ${id}
      AND EXISTS (SELECT 1 FROM release_assets WHERE id = ${id})
    `,
    ),
  ]);
  return insert?.meta.changes === 1;
}

interface Reclaimable {
  id: string;
  r2_key: string;
}

async function fenceStorage(d1: D1Database, files: R2Bucket, reservation: Reclaimable) {
  // R2 may finish an in-flight PUT after a delete. An empty object blocks its create-only commit.
  await files.put(reservation.r2_key, "");
  await statement(d1, sql`DELETE FROM storage_reservations WHERE id = ${reservation.id}`).run();
}

export async function abandonStorage(ctx: OpContext, id: string) {
  const row = await statement(
    ctx.d1,
    sql`
    UPDATE storage_reservations SET reclaiming = 1, expires_at = ${clock}
    WHERE id = ${id} AND seller_id = ${ctx.auth.sellerId} RETURNING id, r2_key
  `,
  ).first<Reclaimable>();
  if (row) await fenceStorage(ctx.d1, ctx.files, row);
}

export async function sweepStorageReservations(d1: D1Database, files: R2Bucket) {
  const { results } = await statement(
    d1,
    sql`
    UPDATE storage_reservations SET reclaiming = 1
    WHERE id IN (
      SELECT id FROM storage_reservations WHERE expires_at <= ${clock} ORDER BY expires_at LIMIT 100
    ) RETURNING id, r2_key
  `,
  ).all<Reclaimable>();
  const outcomes = await Promise.allSettled(results.map((row) => fenceStorage(d1, files, row)));
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
}
