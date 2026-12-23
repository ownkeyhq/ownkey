import { sql } from "drizzle-orm";
import type { Downloadable } from "../downloads/access";
import { toHex } from "../encoding";
import { statement } from "../licenses/ledger";
import { log } from "../log";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import { directWriterKey } from "./pause";
import { signUpload } from "./presign";
import {
  abandonStorage,
  commitStorage,
  replaceStoredFile,
  reserveStorage,
  storageClock,
  withQuotaFileWrite,
} from "./quota";
import { removalRecorded } from "./removal";
import { contentTypeOf, digestOf } from "./store";

const grantSeconds = 30 * 60;

interface DirectFile {
  releaseId: string;
  filename: string;
  planIds: string[] | null;
  replaces: string | null;
  sha256: string;
  replaceAsset?: string | undefined;
}

interface PendingUpload {
  r2_key: string;
  size: number;
  expires_at: string;
  direct_upload: string;
  active: number;
}

async function directUploadsReady(ctx: OpContext) {
  const { results } = await ctx.d1
    .prepare("PRAGMA table_info('storage_reservations')")
    .all<{ name: string }>();
  return results.some(({ name }) => name === "direct_upload");
}

export async function noPendingDirectUploads(ctx: OpContext, releaseId: string) {
  if (!(await directUploadsReady(ctx))) return undefined;
  return sql`NOT EXISTS (SELECT 1 FROM storage_reservations
    WHERE seller_id = ${ctx.auth.sellerId} AND json_extract(direct_upload, '$.releaseId') = ${releaseId}
      AND reclaiming = 0 AND expires_at > ${storageClock})`;
}

function unavailable() {
  return new Refusal("direct_upload_unavailable", "Direct upload is unavailable", 503);
}

function conflict() {
  return new Refusal("conflict", "This upload no longer matches an available file", 409);
}

async function reservation(ctx: OpContext, id: string) {
  return statement(
    ctx.d1,
    sql`SELECT r2_key, size, expires_at, direct_upload,
          (reclaiming = 0 AND expires_at > ${storageClock}) AS active
        FROM storage_reservations WHERE id = ${id} AND seller_id = ${ctx.auth.sellerId}
          AND direct_upload IS NOT NULL`,
  ).first<PendingUpload>();
}

async function assetId(ctx: OpContext, requestId: string) {
  const input = new TextEncoder().encode(`${ctx.auth.sellerId}:${requestId}`);
  return `ast_${toHex(await crypto.subtle.digest("SHA-256", input)).slice(0, 40)}`;
}

export function uploadKeyPrefix(ctx: OpContext, id: string) {
  return `${ctx.auth.sellerId}/direct-assets/${id}-`;
}

// A replacement keeps the asset's ID and is stored under the ID of its own upload.
export function wasReplaced({ sellerId, assetId, r2Key }: Downloadable): boolean {
  const directKey = `${sellerId}/direct-assets/`;
  return r2Key.startsWith(`${directKey}ast_`) && !r2Key.startsWith(`${directKey}${assetId}-`);
}

export async function prepareDirectUpload(
  ctx: OpContext,
  productId: string,
  requestId: string,
  size: number,
  file: DirectFile,
  committed: (id: string) => Promise<boolean>,
  validate: () => Promise<void>,
) {
  const signer = ctx.directUpload;
  if (!signer || !(await directUploadsReady(ctx))) throw unavailable();
  const id = await assetId(ctx, requestId);
  if (await removalRecorded(ctx, [id])) throw conflict();
  return withQuotaFileWrite(ctx, async () => {
    const metadata = JSON.stringify(file);
    let row = await reservation(ctx, id);
    if (row?.active && row.direct_upload === metadata && row.size === size) {
      const stored = await ctx.files.head(row.r2_key);
      if (stored?.size === 0) {
        await abandonStorage(ctx, id, row.r2_key);
        row = await reservation(ctx, id);
      } else if (stored) {
        return { asset_id: id, transfer: null };
      }
    }
    if (!row) {
      if (await committed(id)) return { asset_id: id, transfer: null };
      await validate();
      const key = `${uploadKeyPrefix(ctx, id)}${crypto.randomUUID()}/${file.filename}`;
      const writer = directWriterKey(key);
      if (!writer) throw new Error("Missing direct upload writer key");
      await ctx.files.put(writer, "");
      try {
        await reserveStorage(ctx, [{ id, productId, r2Key: key, size }], metadata);
      } catch (error) {
        row = await reservation(ctx, id);
        // A failed D1 response can hide a late commit. Fence before removing an ambiguous writer.
        const removable = row
          ? row.r2_key !== key
          : error instanceof Refusal ||
            (await ctx.files.put(key, "", { onlyIf: { etagDoesNotMatch: "*" } })) !== null;
        if (removable) {
          await ctx.files
            .delete(writer)
            .catch(() => log("warn", "release_file_writer_cleanup_failed"));
        }
        if (!row) {
          if (await committed(id)) return { asset_id: id, transfer: null };
          throw error;
        }
      }
      row ??= await reservation(ctx, id);
    }
    if (!row) {
      if (await committed(id)) return { asset_id: id, transfer: null };
      throw conflict();
    }
    const now = ctx.now();
    const nowSeconds = Math.floor(+now / 1000);
    const expires = Math.min(
      grantSeconds,
      Math.floor(Date.parse(row.expires_at) / 1000) - nowSeconds,
    );
    if (!row.active || expires <= 0 || row.size !== size || row.direct_upload !== metadata)
      throw conflict();
    const signed = await signUpload(
      signer,
      row.r2_key,
      now,
      expires,
      size,
      contentTypeOf(file.filename),
    );
    return {
      asset_id: id,
      transfer: { ...signed, expires_at: new Date((nowSeconds + expires) * 1000).toISOString() },
    };
  });
}

async function finishDirectUpload(
  ctx: OpContext,
  id: string,
  releaseId: string,
  validate: (file: DirectFile) => void | Promise<void>,
  commit: (file: DirectFile, key: string, size: number) => Promise<boolean>,
): Promise<void> {
  if (!(await directUploadsReady(ctx))) throw unavailable();
  await withQuotaFileWrite(ctx, async () => {
    const row = await reservation(ctx, id);
    if (!row?.active) throw conflict();
    const file = JSON.parse(row.direct_upload) as DirectFile;
    if (file.releaseId !== releaseId) throw conflict();
    await validate(file);
    const object = await ctx.files.get(row.r2_key);
    if (!object)
      throw new Refusal("upload_incomplete", "Upload the file before confirming it", 409);
    if (object.size !== row.size) {
      await object.body.cancel();
      await abandonStorage(ctx, id, row.r2_key);
      throw new Refusal("invalid_upload", "The uploaded file has the wrong size", 422);
    }
    const sha256 = await digestOf(object.body);
    if (file.sha256 !== sha256) {
      await abandonStorage(ctx, id, row.r2_key);
      throw new Refusal("invalid_upload", "The uploaded file has the wrong SHA-256", 422);
    }
    const writer = directWriterKey(row.r2_key);
    if (writer) await ctx.files.delete(writer);
    if (!(await commit(file, row.r2_key, row.size))) throw conflict();
  });
}

export async function confirmDirectUpload(
  ctx: OpContext,
  id: string,
  releaseId: string,
  validate: (file: DirectFile) => Promise<void>,
): Promise<void> {
  await finishDirectUpload(
    ctx,
    id,
    releaseId,
    async (file) => {
      if (file.replaceAsset !== undefined)
        throw new Refusal(
          "conflict",
          "This upload replaces a stored file. Finish it with releases.replaceAsset",
          409,
        );
      await validate(file);
    },
    (file, key) => commitStorage(ctx, id, { ...file, legacyKey: null, reservationKey: key }),
  );
}

export async function replaceWithDirectUpload(
  ctx: OpContext,
  id: string,
  stored: { id: string; releaseId: string; r2Key: string; size: number },
): Promise<void> {
  await finishDirectUpload(
    ctx,
    id,
    stored.releaseId,
    (file) => {
      if (file.replaceAsset !== stored.id) throw conflict();
    },
    (file, key, size) =>
      replaceStoredFile(ctx, id, stored, { r2Key: key, sha256: file.sha256, size }),
  );
}

export async function cancelDirectUpload(ctx: OpContext, releaseId: string, requestId: string) {
  if (!(await directUploadsReady(ctx))) return;
  const id = await assetId(ctx, requestId);
  const row = await reservation(ctx, id);
  if (!row || (JSON.parse(row.direct_upload) as DirectFile).releaseId !== releaseId) return;
  await abandonStorage(ctx, id, row.r2_key);
}
