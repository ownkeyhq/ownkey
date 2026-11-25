import { and, eq, isNull } from "drizzle-orm";
import { brands, products } from "../db/schema";
import { log } from "../log";
import type { Db, OpContext } from "../ops/context";
import { Refusal, type Upload } from "../ops/registry";
import {
  findBrand,
  findProduct,
  missingProductColumn,
  productColumns,
  withProductFields,
} from "../ops/shared";
import { imageType } from "./image";

type Brand = typeof brands.$inferSelect;
type Product = Awaited<ReturnType<typeof findProduct>>;
type LogoOwner = Pick<Brand, "id" | "sellerId" | "logoUrl" | "updatedAt">;
type LogoPath = typeof brandLogoPath | typeof productLogoPath;

export const brandLogoPath = "/brand-logos";
export const productLogoPath = "/product-logos";
const maxBytes = 1_000_000;
const brandIdPattern = /^brd_[a-z0-9]{1,40}$/;
const productIdPattern = /^prd_[a-z0-9]{1,40}$/;
const versionPattern = /^[a-f0-9]{64}-[a-f0-9]{32}$/;

function logoUrl(path: LogoPath, origin: string, id: string, version: string) {
  return new URL(`${path}/${id}/${version}`, origin).href;
}

function versionOf(path: LogoPath, origin: string, id: string, url: string | null) {
  const version = url?.split("/").at(-1);
  if (version && versionPattern.test(version) && url === logoUrl(path, origin, id, version)) {
    return version;
  }
}

export function managedLogoVersion(origin: string, id: string, url: string | null) {
  return versionOf(brandLogoPath, origin, id, url);
}

function objectKey(path: LogoPath, owner: Pick<LogoOwner, "id" | "sellerId">, version: string) {
  return `${path.slice(1)}/${owner.sellerId}/${owner.id}/${version}`;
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
    .where(and(eq(brands.id, id), eq(brands.logoUrl, logoUrl(brandLogoPath, origin, id, version))));
  return brand ? files.get(objectKey(brandLogoPath, brand, version)) : null;
}

export async function readProductLogo(
  db: Db,
  files: R2Bucket,
  origin: string,
  id: string,
  version: string,
) {
  if (!productIdPattern.test(id) || !versionPattern.test(version)) return null;
  const [product] = await withProductFields(({ logoUrl: column }) =>
    db
      .select({ id: products.id, sellerId: products.sellerId })
      .from(products)
      .where(and(eq(products.id, id), eq(column, logoUrl(productLogoPath, origin, id, version)))),
  );
  return product ? files.get(objectKey(productLogoPath, product, version)) : null;
}

function discard(
  ctx: OpContext,
  key: string,
  path: LogoPath,
  after: Promise<boolean> = Promise.resolve(true),
) {
  ctx.waitUntil(
    after
      .then(async (unused) => {
        if (unused) await ctx.files.delete(key);
      })
      .catch((error: unknown) => {
        log(
          "warn",
          path === brandLogoPath ? "brand logo cleanup failed" : "product logo cleanup failed",
          { error },
        );
      }),
  );
}

export function discardBrandLogo(
  ctx: OpContext,
  brand: Pick<Brand, "id" | "sellerId" | "logoUrl">,
) {
  const version = managedLogoVersion(ctx.apiOrigin, brand.id, brand.logoUrl);
  if (version) discard(ctx, objectKey(brandLogoPath, brand, version), brandLogoPath);
}

export async function changeBrandLogo(
  ctx: OpContext,
  brand: Brand,
  expectedUpdatedAt: string,
  upload: Upload | null,
): Promise<Brand> {
  return changeLogo(
    ctx,
    brandLogoPath,
    brand,
    expectedUpdatedAt,
    upload,
    async (logoUrl, updatedAt) => {
      const [saved] = await ctx.db
        .update(brands)
        .set({ logoUrl, updatedAt })
        .where(
          and(
            eq(brands.id, brand.id),
            eq(brands.sellerId, ctx.auth.sellerId),
            eq(brands.updatedAt, expectedUpdatedAt),
            brand.logoUrl === null ? isNull(brands.logoUrl) : eq(brands.logoUrl, brand.logoUrl),
          ),
        )
        .returning();
      return saved;
    },
    () => findBrand(ctx, brand.id),
  );
}

export async function changeProductLogo(
  ctx: OpContext,
  product: Product,
  expectedUpdatedAt: string,
  upload: Upload | null,
): Promise<Product> {
  return changeLogo(
    ctx,
    productLogoPath,
    product,
    expectedUpdatedAt,
    upload,
    async (logoUrl, updatedAt) => {
      try {
        const [saved] = await withProductFields((fields) =>
          ctx.db
            .update(products)
            .set({ logoUrl, updatedAt })
            .where(
              and(
                eq(products.id, product.id),
                eq(products.sellerId, ctx.auth.sellerId),
                eq(products.updatedAt, expectedUpdatedAt),
                product.logoUrl === null
                  ? isNull(products.logoUrl)
                  : eq(products.logoUrl, product.logoUrl),
              ),
            )
            .returning({ ...productColumns, ...fields }),
        );
        return saved;
      } catch (error) {
        if (missingProductColumn(error) !== "logoUrl") throw error;
        throw new Refusal(
          "product_logo_unavailable",
          "Product logos are temporarily unavailable",
          503,
        );
      }
    },
    () => findProduct(ctx, product.id),
  );
}

async function changeLogo<T extends LogoOwner>(
  ctx: OpContext,
  path: LogoPath,
  owner: T,
  expectedUpdatedAt: string,
  upload: Upload | null,
  save: (url: string | null, updatedAt: string) => Promise<T | undefined>,
  reload: () => Promise<T>,
): Promise<T> {
  const previous = versionOf(path, ctx.apiOrigin, owner.id, owner.logoUrl);
  let next: { bytes: Uint8Array<ArrayBuffer>; contentType: string; digest: string } | null = null;

  if (upload) {
    const bytes = await readUpload(upload);
    const contentType = await imageType(bytes);
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    if (previous?.startsWith(`${digest}-`)) return owner;
    next = { bytes, contentType, digest };
  } else if (owner.logoUrl === null) {
    return owner;
  }

  if (owner.updatedAt !== expectedUpdatedAt) throw logoConflict(path);

  const version = next && `${next.digest}-${crypto.randomUUID().replaceAll("-", "")}`;
  const key = version && objectKey(path, owner, version);
  const url = version && logoUrl(path, ctx.apiOrigin, owner.id, version);
  const updatedAt = new Date(
    Math.max(ctx.now().getTime(), Date.parse(owner.updatedAt) + 1),
  ).toISOString();
  if (key && next) {
    try {
      await ctx.files.put(key, next.bytes, { httpMetadata: { contentType: next.contentType } });
    } catch (error) {
      discard(ctx, key, path);
      throw error;
    }
  }
  let saved: T | undefined;
  try {
    saved = await save(url, updatedAt);
  } catch (error) {
    if (key) {
      discard(
        ctx,
        key,
        path,
        reload().then((current) => current.logoUrl !== url),
      );
    }
    throw error;
  }
  if (!saved) {
    if (key) discard(ctx, key, path);
    const current = await reload();
    if (!next && current.logoUrl === null) return current;
    if (
      next &&
      versionOf(path, ctx.apiOrigin, owner.id, current.logoUrl)?.startsWith(`${next.digest}-`)
    ) {
      return current;
    }
    throw logoConflict(path);
  }
  if (previous) discard(ctx, objectKey(path, owner, previous), path);
  return saved;
}

function logoConflict(path: LogoPath) {
  const kind = path === brandLogoPath ? "brand" : "product";
  return new Refusal("logo_conflict", `The ${kind} logo changed. Refresh and try again.`, 409);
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
