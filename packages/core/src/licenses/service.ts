import { downloadLinkSeconds, signDownload } from "../downloads/token";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import { latestFor, latestPublicRelease } from "../ops/releases";
import type { AssetTarget } from "../releases/choose";
import {
  fileDenial,
  type LicenseForProduct,
  licenseForProduct,
  normalizeKey,
  type ProductRef,
  publicProduct,
} from "./access";

function sellerContext(ctx: OpContext, sellerId: string): OpContext {
  return { ...ctx, auth: { sellerId, scope: "read", apiKeyId: "public" } };
}

export interface Resolved {
  product: ProductRef | null;
  license: LicenseForProduct | null;
}

export async function admit(ctx: OpContext, key: string): Promise<void> {
  const clientIp = await ctx.publicClientIp?.();
  const normalized = normalizeKey(key);
  const [byIp, byKey] = await Promise.all([
    ctx.rateLimit("ip", clientIp ?? ctx.clientIp ?? "unknown"),
    normalized === "" ? Promise.resolve(true) : ctx.rateLimit("key", normalized),
  ]);
  if (!byIp || !byKey) {
    throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
  }
}

export async function resolve(
  ctx: OpContext,
  productId: string,
  key: string,
  now = ctx.now(),
): Promise<Resolved> {
  const product = await publicProduct(ctx.db, productId);
  if (product === null) return { product: null, license: null };
  return {
    product,
    license: key === "" ? null : await licenseForProduct(ctx.db, product, key, now, ctx),
  };
}

export function isLemonKey(key: string): boolean {
  return /^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/i.test(key);
}

export async function lemonKeyForOtherProduct(
  ctx: OpContext,
  product: ProductRef,
  key: string,
): Promise<boolean> {
  if (!isLemonKey(key) || (await ctx.proxySellerId?.()) !== product.sellerId) return false;
  const row = await ctx.d1
    .prepare(
      `SELECT 1 FROM licenses l
       WHERE l.seller_id = ? AND l.key_normalized = upper(?) AND l.source = 'lemonsqueezy'
         AND NOT EXISTS (SELECT 1 FROM plan_grants g WHERE g.plan_id = l.plan_id AND g.product_id = ?)`,
    )
    .bind(product.sellerId, key, product.id)
    .first();
  return row !== null;
}

export interface UpdateInfo {
  version: string | null;
  downloadLink: string | null;
}

export async function updateInfo(
  ctx: OpContext,
  product: ProductRef,
  license: LicenseForProduct | null,
  now: Date,
): Promise<UpdateInfo> {
  const scoped = sellerContext(ctx, product.sellerId);
  const allowed = license !== null && fileDenial(license) === null;
  const latest = await latestFor(scoped, product.id, allowed ? license.planId : null);
  if (latest.release === null) return { version: null, downloadLink: null };
  if (!allowed || latest.asset === null) {
    return { version: latest.release.version, downloadLink: null };
  }
  return {
    version: latest.release.version,
    downloadLink: await downloadLink(ctx, latest.asset.id, license.id, now),
  };
}

export async function publicUpdateInfo(
  ctx: OpContext,
  product: ProductRef,
  license: LicenseForProduct | null,
  target: AssetTarget,
) {
  const now = ctx.now();
  const denial = license && fileDenial(license);
  const eligible = denial === null ? license : null;
  const { release, asset } = await latestPublicRelease(
    sellerContext(ctx, product.sellerId),
    product.id,
    eligible?.planId ?? null,
    target,
  );
  return {
    version: release?.version ?? null,
    notes: release?.notes ?? null,
    download_link:
      eligible === null || asset === null
        ? null
        : await downloadLink(ctx, asset.id, eligible.id, now),
    ...(denial === "test_purchase" ? { download_denied: denial } : {}),
  };
}

async function downloadLink(
  ctx: OpContext,
  assetId: string,
  licenseId: string,
  now: Date,
): Promise<string> {
  const expiresAt = Math.floor(now.getTime() / 1000) + downloadLinkSeconds;
  const token = await signDownload(ctx.secrets.downloadHmacKey, {
    assetId,
    licenseId,
    expiresAt,
  });
  return `${ctx.apiOrigin}/download/${token}?expires=${expiresAt}`;
}
