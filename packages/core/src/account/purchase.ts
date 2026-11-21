import { and, eq } from "drizzle-orm";
import { open, seal } from "../crypto/secretbox";
import { type brands, licenses, products } from "../db/schema";
import { checkDownload } from "../downloads/access";
import { downloadLinkSeconds, signDownload, verifyDownload } from "../downloads/token";
import type { OpContext } from "../ops/context";
import { latestFor } from "../ops/releases";
import { purchaseAccountUrl } from "./brand";

type Brand = typeof brands.$inferSelect;

const referenceShape = /^v1\.[a-zA-Z0-9_-]{16}\.[a-zA-Z0-9_-]{1,120}$/;
const referenceContext = (brandId: string) => `ownkey:purchase:v1:${brandId}`;
const purchaseParam = "ownkey_purchase";
const seconds = (now: Date) => Math.floor(now.getTime() / 1000);

async function readReference(ctx: OpContext, brand: Brand, reference: string) {
  if (!referenceShape.test(reference)) return null;
  try {
    const licenseId = await open(ctx.secrets.credentialsKey, reference, referenceContext(brand.id));
    return /^lic_[0-9a-z]{1,40}$/.test(licenseId) ? licenseId : null;
  } catch {
    return null;
  }
}

export async function findPurchase(
  ctx: OpContext,
  brand: Brand,
  licenseId: string,
  customerId?: string,
) {
  const [row] = await ctx.db
    .select({ license: licenses, name: products.name, kind: products.kind })
    .from(licenses)
    .innerJoin(products, eq(products.id, licenses.productId))
    .where(
      and(
        eq(licenses.id, licenseId),
        eq(licenses.sellerId, brand.sellerId),
        eq(products.sellerId, brand.sellerId),
        eq(products.brandId, brand.id),
        customerId === undefined ? undefined : eq(licenses.customerId, customerId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function purchaseAsset(
  ctx: OpContext,
  license: typeof licenses.$inferSelect,
  now: Date,
) {
  const scoped = { ...ctx, auth: { ...ctx.auth, sellerId: license.sellerId }, cache: null };
  const { asset } = await latestFor(scoped, license.productId, license.planId);
  if (!asset?.filename.toLowerCase().endsWith(".zip")) return null;
  const access = await checkDownload(ctx.db, asset.id, license.id, now, license.sellerId);
  return access.ok && access.asset.productId === license.productId ? access.asset : null;
}

export async function purchaseEmailUrl(
  ctx: OpContext,
  brand: Brand,
  destination: string,
  license: typeof licenses.$inferSelect,
): Promise<string> {
  const now = ctx.now();
  const [reference, asset] = await Promise.all([
    seal(ctx.secrets.credentialsKey, license.id, referenceContext(brand.id)),
    purchaseAsset(ctx, license, now),
  ]);
  const token = asset
    ? await signDownload(ctx.secrets.downloadHmacKey, {
        assetId: asset.assetId,
        licenseId: license.id,
        expiresAt: seconds(now) + downloadLinkSeconds,
      })
    : null;
  const scope = token === null ? reference : `${reference}~${token}`;
  return `${destination}#${new URLSearchParams({ [purchaseParam]: scope })}`;
}

export async function validatePurchaseScope(
  ctx: OpContext,
  brand: Brand,
  scope: string,
  now: Date,
) {
  const [reference, token, extra] = scope.split("~");
  if (!reference || extra !== undefined) return null;
  const licenseId = await readReference(ctx, brand, reference);
  if (licenseId === null) return null;
  if (token === undefined) return { reference, licenseId, zip: null };
  const verdict = await verifyDownload(ctx.secrets.downloadHmacKey, token, seconds(now));
  if ((!verdict.ok && verdict.reason !== "expired") || verdict.claim.licenseId !== licenseId) {
    return null;
  }
  return {
    reference,
    licenseId,
    zip: { token, assetId: verdict.claim.assetId, valid: verdict.ok },
  };
}

export async function purchaseSignInReference(
  ctx: OpContext,
  brand: Brand,
  returnUrl: string | undefined,
) {
  const url = URL.parse(returnUrl ?? "");
  if (url === null) return null;
  const reference = new URLSearchParams(url.hash.slice(1)).get(purchaseParam);
  url.hash = "";
  if (reference === null || url.href !== purchaseAccountUrl(brand)) return null;
  const licenseId = await readReference(ctx, brand, reference);
  return licenseId !== null && (await findPurchase(ctx, brand, licenseId)) ? reference : null;
}
