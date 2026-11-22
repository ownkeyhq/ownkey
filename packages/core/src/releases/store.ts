import { and, eq } from "drizzle-orm";
import { releaseAssets, type releases } from "../db/schema";
import { toHex } from "../encoding";
import { newId } from "../ids";
import { log } from "../log";
import type { OpContext } from "../ops/context";
import { Refusal, type Upload } from "../ops/registry";

import { abandonStorage, commitStorage, reserveStorage } from "./quota";

async function digestOf(stream: ReadableStream<Uint8Array>): Promise<string> {
  const digest = new crypto.DigestStream("SHA-256");
  await stream.pipeTo(digest);
  return toHex(await digest.digest);
}

export async function storedSha256(files: R2Bucket, key: string): Promise<string | null> {
  const existing = await files.get(key);
  return existing === null ? null : digestOf(existing.body);
}

async function putOnce(
  files: R2Bucket,
  key: string,
  upload: Upload,
  contentType: string,
): Promise<string> {
  const digest = new crypto.DigestStream("SHA-256");
  const writer = digest.getWriter();
  let size = 0;
  const body = upload.stream
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, controller) {
          size += chunk.byteLength;
          await writer.write(chunk);
          controller.enqueue(chunk);
        },
        async flush() {
          await writer.close();
        },
      }),
    )
    .pipeThrough(new FixedLengthStream(upload.length));
  let put: R2Object | null;
  try {
    put = await files.put(key, body, {
      onlyIf: new Headers({ "If-None-Match": "*" }),
      httpMetadata: { contentType },
    });
  } catch (error) {
    await writer.abort(error).catch(() => {});
    if (size !== upload.length) throw lengthMismatch();
    throw error;
  }
  if (!put) {
    // R2 can leave the stream unread when the conditional write is refused.
    await body.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    throw new Refusal("conflict", "This upload has expired", 409);
  }
  return toHex(await digest.digest);
}

function lengthMismatch() {
  return new Refusal("invalid_input", "The body does not match its Content-Length", 400);
}

async function legacyDigest(upload: Upload, legacy: R2ObjectBody): Promise<string> {
  const incoming = digestOf(upload.stream.pipeThrough(new FixedLengthStream(upload.length)));
  const [sha256, stored] = await Promise.all([
    incoming.catch(() => {
      throw lengthMismatch();
    }),
    digestOf(legacy.body),
  ]);
  if (sha256 !== stored) throw new Refusal("conflict", "Other bytes are stored for this file", 409);
  return sha256;
}

export function contentTypeOf(name: string): string {
  return name.toLowerCase().endsWith(".zip") ? "application/zip" : "application/octet-stream";
}

export interface NewAsset {
  release: typeof releases.$inferSelect;
  filename: string;
  planIds: string[] | null;
  replaces: string | null;
  upload: Upload;
}

export async function storeAsset(ctx: OpContext, asset: NewAsset): Promise<string> {
  const { release, filename, upload } = asset;
  const sellerId = ctx.auth.sellerId;
  const id = newId("ast");
  const r2Key = `${sellerId}/assets/${id}/${filename}`;
  const conflict = () => new Refusal("conflict", `This release already has ${filename}`, 409);
  let reserved = false;
  try {
    const [existing] = await ctx.db
      .select({ id: releaseAssets.id })
      .from(releaseAssets)
      .where(and(eq(releaseAssets.releaseId, release.id), eq(releaseAssets.filename, filename)));
    if (existing) throw conflict();

    await reserveStorage(ctx, { id, productId: release.productId, r2Key, size: upload.length });
    reserved = true;
    const legacyKey = `${sellerId}/${release.productId}/${release.version}/${filename}`;
    const legacy = await ctx.files.get(legacyKey);
    const sha256 = legacy
      ? await legacyDigest(upload, legacy)
      : await putOnce(ctx.files, r2Key, upload, contentTypeOf(filename));
    const committed = await commitStorage(ctx, id, {
      releaseId: release.id,
      filename,
      legacyKey: legacy ? legacyKey : null,
      sha256,
      planIds: asset.planIds,
      replaces: asset.replaces,
    });
    if (!committed)
      throw new Refusal("conflict", "This upload expired or the file already exists", 409);
    return id;
  } catch (error) {
    await upload.stream.cancel().catch(() => {});
    if (reserved) {
      await abandonStorage(ctx, id).catch(() => log("error", "storage_reservation_cleanup_failed"));
    }
    throw error;
  }
}
