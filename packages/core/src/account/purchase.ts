import { and, eq } from "drizzle-orm";
import { open, seal } from "../crypto/secretbox";
import { type brands, licenses, plans, products } from "../db/schema";
import { downloadLinkSeconds, signDownload, verifyDownload } from "../downloads/token";
import { accessStateAt, fileStateAt } from "../licenses/access";
import type { OpContext } from "../ops/context";
import { withProductFields } from "../ops/shared";
import { purchaseAccountUrl } from "./brand";
import { latestZip } from "./downloads";

type Brand = typeof brands.$inferSelect;

const referenceShape = /^v1\.[a-zA-Z0-9_-]{16}\.[a-zA-Z0-9_-]{1,120}$/;
const referenceContext = (brandId: string) => `ownkey:purchase:v1:${brandId}`;
const bundleContext = (brandId: string) => `ownkey:purchase-bundle:v1:${brandId}`;
const bundlePrefix = "b1.";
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
  const [row] = await withProductFields((fields) =>
    ctx.db
      .select({
        license: licenses,
        plan: plans,
        state: accessStateAt(ctx.now().toISOString()),
        fileState: fileStateAt(ctx.now().toISOString(), ctx),
        name: products.name,
        ...fields,
      })
      .from(licenses)
      .innerJoin(products, eq(products.id, licenses.productId))
      .innerJoin(plans, eq(plans.id, licenses.planId))
      .where(
        and(
          eq(licenses.id, licenseId),
          eq(licenses.sellerId, brand.sellerId),
          eq(products.sellerId, brand.sellerId),
          eq(products.brandId, brand.id),
          eq(plans.sellerId, brand.sellerId),
          customerId === undefined ? undefined : eq(licenses.customerId, customerId),
        ),
      )
      .limit(1),
  );
  return row ?? null;
}

export async function purchaseEmailLink(
  ctx: OpContext,
  brand: Brand,
  destination: string,
  license: typeof licenses.$inferSelect,
  planKind: typeof plans.$inferSelect.kind,
) {
  const now = ctx.now();
  const expiresAt = seconds(now) + downloadLinkSeconds;
  const [reference, proof] = await Promise.all([
    seal(ctx.secrets.credentialsKey, license.id, referenceContext(brand.id)),
    planKind === "bundle"
      ? seal(
          ctx.secrets.credentialsKey,
          JSON.stringify([license.id, expiresAt]),
          bundleContext(brand.id),
        ).then((box) => bundlePrefix + box)
      : latestZip(ctx, license, license.productId, now).then((asset) =>
          asset
            ? signDownload(ctx.secrets.downloadHmacKey, {
                assetId: asset.assetId,
                licenseId: license.id,
                expiresAt,
              })
            : null,
        ),
  ]);
  const scope = proof === null ? reference : `${reference}~${proof}`;
  return {
    url: `${destination}#${new URLSearchParams({ [purchaseParam]: scope })}`,
    timedDownload: proof !== null,
  };
}

async function bundleExpiry(ctx: OpContext, brand: Brand, box: string, licenseId: string) {
  if (!referenceShape.test(box)) return null;
  try {
    const plain = await open(ctx.secrets.credentialsKey, box, bundleContext(brand.id));
    const grant: unknown = JSON.parse(plain);
    if (!Array.isArray(grant) || grant.length !== 2 || grant[0] !== licenseId) return null;
    const expiresAt: unknown = grant[1];
    return typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) ? expiresAt : null;
  } catch {
    return null;
  }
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
  if (token === undefined) return { reference, licenseId, download: null };
  const nowSeconds = seconds(now);
  if (token.startsWith(bundlePrefix)) {
    const expiresAt = await bundleExpiry(ctx, brand, token.slice(bundlePrefix.length), licenseId);
    if (expiresAt === null) return null;
    return {
      reference,
      licenseId,
      download: {
        kind: "bundle" as const,
        expiresAt,
        valid: expiresAt > nowSeconds && expiresAt <= nowSeconds + downloadLinkSeconds,
      },
    };
  }
  const verdict = await verifyDownload(ctx.secrets.downloadHmacKey, token, nowSeconds);
  if ((!verdict.ok && verdict.reason !== "expired") || verdict.claim.licenseId !== licenseId) {
    return null;
  }
  return {
    reference,
    licenseId,
    download: { kind: "zip" as const, token, assetId: verdict.claim.assetId, valid: verdict.ok },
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
