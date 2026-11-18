import { downloadLinkSeconds, signDownload } from "../downloads/token";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import { latestFor } from "../ops/releases";
import {
  type LicenseForProduct,
  licenseForProduct,
  mayDownload,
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
  const ip = ctx.clientIp ?? "unknown";
  const normalized = normalizeKey(key);
  const [byIp, byKey] = await Promise.all([
    ctx.rateLimit("ip", ip),
    normalized === "" ? Promise.resolve(true) : ctx.rateLimit("key", normalized),
  ]);
  if (!byIp || !byKey) {
    throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
  }
}

export async function resolve(ctx: OpContext, productId: string, key: string): Promise<Resolved> {
  const product = await publicProduct(ctx.db, productId);
  if (product === null) return { product: null, license: null };
  return { product, license: key === "" ? null : await licenseForProduct(ctx.db, product, key) };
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
  const allowed = license !== null && mayDownload(license, now);
  const latest = await latestFor(scoped, product.id, allowed ? license.planId : null);
  if (latest.release === null) return { version: null, downloadLink: null };
  if (!allowed || latest.asset === null) {
    return { version: latest.release.version, downloadLink: null };
  }
  const expiresAt = Math.floor(now.getTime() / 1000) + downloadLinkSeconds;
  const token = await signDownload(ctx.secrets.downloadHmacKey, {
    assetId: latest.asset.id,
    licenseId: license.id,
    expiresAt,
  });
  return { version: latest.release.version, downloadLink: `${ctx.apiOrigin}/download/${token}` };
}
