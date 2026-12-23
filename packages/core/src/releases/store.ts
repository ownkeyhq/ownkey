import { and, eq } from "drizzle-orm";
import { releaseAssets, type releases } from "../db/schema";
import { toHex } from "../encoding";
import { newId } from "../ids";
import { log } from "../log";
import type { OpContext } from "../ops/context";
import { Refusal, type Upload } from "../ops/registry";
import {
  abandonStorage,
  awaitsCleanup,
  commitStorage,
  discardUnusedReservations,
  type Reservation,
  reserveStorage,
} from "./quota";

export async function digestOf(stream: ReadableStream<Uint8Array>): Promise<string> {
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
  adopt: boolean,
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
  if (put) return toHex(await digest.digest);
  if (adopt) {
    await body.pipeTo(new WritableStream()).catch(() => {});
    if (size !== upload.length) {
      await writer.abort().catch(() => {});
      throw lengthMismatch();
    }
    const sha256 = toHex(await digest.digest);
    if ((await storedSha256(files, key)) !== sha256) throw storedConflict();
    return sha256;
  }
  // R2 can leave the stream unread when the conditional write is refused.
  await body.cancel().catch(() => {});
  await writer.abort().catch(() => {});
  throw new Refusal("conflict", "This upload has expired", 409);
}

function lengthMismatch() {
  return new Refusal("invalid_input", "The body does not match its Content-Length", 400);
}

function storedConflict() {
  return new Refusal("conflict", "Other bytes are stored for this file", 409);
}

async function legacyDigest(upload: Upload, legacy: R2ObjectBody): Promise<string> {
  const incoming = digestOf(upload.stream.pipeThrough(new FixedLengthStream(upload.length)));
  const [sha256, stored] = await Promise.all([
    incoming.catch(() => {
      throw lengthMismatch();
    }),
    digestOf(legacy.body),
  ]);
  if (sha256 !== stored) throw storedConflict();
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

function reservationFor(
  sellerId: string,
  productId: string,
  filename: string,
  size: number,
): Reservation {
  const id = newId("ast");
  return { id, productId, r2Key: `${sellerId}/assets/${id}/${filename}`, size };
}

export type PreparedReservation = Reservation & {
  mode: Awaited<ReturnType<typeof reserveStorage>>;
};

export async function withReservedAssets<T>(
  ctx: OpContext,
  productId: string,
  files: { filename: string; size: number }[],
  store: (takeReservation: (filename: string) => PreparedReservation | undefined) => Promise<T>,
) {
  const pending = new Map(
    files.map(({ filename, size }) => [
      filename,
      reservationFor(ctx.auth.sellerId, productId, filename, size),
    ]),
  );
  const mode = await reserveStorage(ctx, [...pending.values()]);
  try {
    return await store((filename) => {
      const reservation = pending.get(filename);
      pending.delete(filename);
      return reservation && { ...reservation, mode };
    });
  } finally {
    if (mode === "reserved") {
      await discardUnusedReservations(
        ctx,
        [...pending.values()].map(({ id }) => id),
      ).catch(() => log("error", "storage_reservation_cleanup_failed"));
    }
  }
}

export async function storeAsset(
  ctx: OpContext,
  asset: NewAsset,
  prepared?: PreparedReservation,
): Promise<string> {
  const { release, filename, upload } = asset;
  const sellerId = ctx.auth.sellerId;
  const attempt = prepared ?? reservationFor(sellerId, release.productId, filename, upload.length);
  let mode = prepared?.mode;
  try {
    const [existing] = await ctx.db
      .select({ id: releaseAssets.id })
      .from(releaseAssets)
      .where(and(eq(releaseAssets.releaseId, release.id), eq(releaseAssets.filename, filename)));
    if (existing) throw new Refusal("conflict", `This release already has ${filename}`, 409);

    mode ??= await reserveStorage(ctx, [attempt]);
    const legacyKey = `${sellerId}/${release.productId}/${release.version}/${filename}`;
    const retired = mode === "reserved" && (await awaitsCleanup(ctx, legacyKey));
    const legacy = retired ? null : await ctx.files.get(legacyKey);
    const key = legacy || mode === "legacy" ? legacyKey : attempt.r2Key;
    const sha256 = legacy
      ? await legacyDigest(upload, legacy)
      : await putOnce(ctx.files, key, upload, contentTypeOf(filename), mode === "legacy");
    const fields = {
      releaseId: release.id,
      filename,
      sha256,
      planIds: asset.planIds,
      replaces: asset.replaces,
    };
    const committed =
      mode === "reserved"
        ? await commitStorage(ctx, attempt.id, { ...fields, legacyKey: legacy ? legacyKey : null })
        : (
            await ctx.db
              .insert(releaseAssets)
              .values({ ...fields, id: attempt.id, sellerId, r2Key: key, size: upload.length })
              .onConflictDoNothing()
              .returning({ id: releaseAssets.id })
          ).length === 1;

    if (!committed)
      throw new Refusal("conflict", "This upload expired or the file already exists", 409);
    return attempt.id;
  } catch (error) {
    await upload.stream.cancel().catch(() => {});
    if (mode === "reserved") {
      await abandonStorage(ctx, attempt.id).catch(() =>
        log("error", "storage_reservation_cleanup_failed"),
      );
    }
    throw error;
  }
}
