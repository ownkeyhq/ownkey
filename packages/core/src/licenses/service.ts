import { downloadLinkSeconds, signDownload } from "../downloads/token";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import { latestFor, latestPublicRelease } from "../ops/releases";
import type { AssetTarget } from "../releases/choose";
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
  const client = await ctx.publicClient?.();
  const normalized = normalizeKey(key);
  const [byIp, byKey, byProxy] = await Promise.all([
    ctx.rateLimit("ip", client?.ip ?? ctx.clientIp ?? "unknown"),
    normalized === "" ? Promise.resolve(true) : ctx.rateLimit("key", normalized),
    client?.proxyKeyId ? ctx.rateLimit("proxy", client.proxyKeyId) : Promise.resolve(true),
  ]);
  if (!byIp || !byKey || !byProxy) {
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
  const eligible = license !== null && mayDownload(license, now) ? license : null;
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
  return `${ctx.apiOrigin}/download/${token}`;
}
