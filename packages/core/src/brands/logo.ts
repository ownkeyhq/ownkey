import { and, eq, isNull } from "drizzle-orm";
import { brands } from "../db/schema";
import { log } from "../log";
import type { Db, OpContext } from "../ops/context";
import { Refusal, type Upload } from "../ops/registry";
import { findBrand } from "../ops/shared";
import { imageType } from "./image";

type Brand = typeof brands.$inferSelect;

export const brandLogoPath = "/brand-logos";
const maxBytes = 1_000_000;
const brandIdPattern = /^brd_[a-z0-9]{1,40}$/;
const versionPattern = /^[a-f0-9]{64}-[a-f0-9]{32}$/;

function logoUrl(origin: string, brand: string, version: string) {
  return new URL(`${brandLogoPath}/${brand}/${version}`, origin).href;
}

export function managedLogoVersion(origin: string, id: string, url: string | null) {
  const version = url?.split("/").at(-1);
  if (version && versionPattern.test(version) && url === logoUrl(origin, id, version)) {
    return version;
  }
}

function objectKey(brand: Pick<Brand, "id" | "sellerId">, version: string) {
  return `brand-logos/${brand.sellerId}/${brand.id}/${version}`;
}

export async function readBrandLogo(
  db: Db,
  files: R2Bucket,
  origin: string,
  id: string,
  version: string,
) {
  if (!brandIdPattern.test(id) || !versionPattern.test(version)) return null;
  const [brand] = await db
    .select({ id: brands.id, sellerId: brands.sellerId })
    .from(brands)
    .where(and(eq(brands.id, id), eq(brands.logoUrl, logoUrl(origin, id, version))));
  return brand ? files.get(objectKey(brand, version)) : null;
}

function discard(ctx: OpContext, key: string, after: Promise<boolean> = Promise.resolve(true)) {
  ctx.waitUntil(
    after
      .then(async (unused) => {
        if (unused) await ctx.files.delete(key);
      })
      .catch((error: unknown) => {
        log("warn", "brand logo cleanup failed", { error });
      }),
  );
}

export function discardBrandLogo(
  ctx: OpContext,
  brand: Pick<Brand, "id" | "sellerId" | "logoUrl">,
) {
  const version = managedLogoVersion(ctx.apiOrigin, brand.id, brand.logoUrl);
  if (version) discard(ctx, objectKey(brand, version));
}

export async function changeBrandLogo(
  ctx: OpContext,
  brand: Brand,
  expectedUpdatedAt: string,
  upload: Upload | null,
): Promise<Brand> {
  const previous = managedLogoVersion(ctx.apiOrigin, brand.id, brand.logoUrl);
  let next: { bytes: Uint8Array<ArrayBuffer>; contentType: string; digest: string } | null = null;

  if (upload) {
    const bytes = await readUpload(upload);
    const contentType = await imageType(bytes);
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    if (previous?.startsWith(`${digest}-`)) return brand;
    next = { bytes, contentType, digest };
  } else if (brand.logoUrl === null) {
    return brand;
  }

  if (brand.updatedAt !== expectedUpdatedAt) throw logoConflict();

  const version = next && `${next.digest}-${crypto.randomUUID().replaceAll("-", "")}`;
  const key = version && objectKey(brand, version);
  const url = version && logoUrl(ctx.apiOrigin, brand.id, version);
  const updatedAt = new Date(
    Math.max(ctx.now().getTime(), Date.parse(brand.updatedAt) + 1),
  ).toISOString();
  if (key && next) {
    try {
      await ctx.files.put(key, next.bytes, { httpMetadata: { contentType: next.contentType } });
    } catch (error) {
      discard(ctx, key);
      throw error;
    }
  }
  let saved: Brand | undefined;
  try {
    [saved] = await ctx.db
      .update(brands)
      .set({ logoUrl: url, updatedAt })
      .where(
        and(
          eq(brands.id, brand.id),
          eq(brands.sellerId, ctx.auth.sellerId),
          eq(brands.updatedAt, expectedUpdatedAt),
          brand.logoUrl === null ? isNull(brands.logoUrl) : eq(brands.logoUrl, brand.logoUrl),
        ),
      )
      .returning();
  } catch (error) {
    if (key) {
      discard(
        ctx,
        key,
        findBrand(ctx, brand.id).then((current) => current.logoUrl !== url),
      );
    }
    throw error;
  }
  if (!saved) {
    if (key) discard(ctx, key);
    const current = await findBrand(ctx, brand.id);
    if (!next && current.logoUrl === null) return current;
    if (
      next &&
      managedLogoVersion(ctx.apiOrigin, brand.id, current.logoUrl)?.startsWith(`${next.digest}-`)
    ) {
      return current;
    }
    throw logoConflict();
  }
  discardBrandLogo(ctx, brand);
  return saved;
}

function logoConflict() {
  return new Refusal("logo_conflict", "The brand logo changed. Refresh and try again.", 409);
}

async function readUpload(upload: Upload) {
  if (upload.length > maxBytes) throw new Refusal("too_large", "The logo is over 1 MB", 413);
  if (upload.contentEncoding && upload.contentEncoding.toLowerCase() !== "identity") {
    throw new Refusal("invalid_image", "Send an unencoded image", 422);
  }
  const bytes = new Uint8Array(upload.length);
  const reader = upload.stream.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > bytes.byteLength) {
        await reader.cancel();
        if (offset + value.byteLength > maxBytes) {
          throw new Refusal("too_large", "The logo is over 1 MB", 413);
        }
        throw new Refusal("invalid_image", "The image length does not match the upload", 422);
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== bytes.byteLength) {
    throw new Refusal("invalid_image", "The image length does not match the upload", 422);
  }
  return bytes;
}
