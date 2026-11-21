import { and, asc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { type licenses, planGrants, type plans, products } from "../db/schema";
import { checkDownload } from "../downloads/access";
import { signDownload } from "../downloads/token";
import { mayDownload } from "../licenses/access";
import type { OpContext } from "../ops/context";
import { latestFor } from "../ops/releases";

type License = typeof licenses.$inferSelect;
type Plan = Pick<typeof plans.$inferSelect, "kind" | "productId" | "downloads">;

export const bundleDownloadOut = z.object({
  product_id: z.string(),
  name: z.string(),
  version: z.string(),
  filename: z.string(),
});

export async function latestZip(ctx: OpContext, license: License, productId: string, now: Date) {
  const scoped = { ...ctx, auth: { ...ctx.auth, sellerId: license.sellerId }, cache: null };
  const { asset } = await latestFor(scoped, productId, license.planId);
  if (!asset?.filename.toLowerCase().endsWith(".zip")) return null;
  const access = await checkDownload(ctx.db, asset.id, license.id, now, license.sellerId);
  return access.ok && access.asset.productId === productId ? access.asset : null;
}

export async function bundleDownloads(
  ctx: OpContext,
  license: License,
  plan: Plan,
  now: Date,
  productId?: string,
) {
  if (
    plan.kind !== "bundle" ||
    !mayDownload({ ...license, freeSites: 0, downloads: plan.downloads }, now)
  ) {
    return [];
  }
  const granted = await ctx.db
    .select({ id: products.id, name: products.name })
    .from(planGrants)
    .innerJoin(products, eq(products.id, planGrants.productId))
    .where(
      and(
        eq(planGrants.planId, license.planId),
        eq(planGrants.sellerId, license.sellerId),
        eq(products.sellerId, license.sellerId),
        ne(products.id, plan.productId),
        productId === undefined ? undefined : eq(products.id, productId),
      ),
    )
    .orderBy(asc(products.name), asc(products.id));
  const downloads = await Promise.all(
    granted.map(async (product) => {
      const asset = await latestZip(ctx, license, product.id, now);
      if (asset === null || (await ctx.files.head(asset.r2Key)) === null) return null;
      return {
        assetId: asset.assetId,
        file: {
          product_id: product.id,
          name: product.name,
          version: asset.version,
          filename: asset.filename,
        },
      };
    }),
  );
  return downloads.filter((download) => download !== null);
}

export async function downloadUrl(
  ctx: OpContext,
  licenseId: string,
  assetId: string,
  expiresAt: number,
) {
  const token = await signDownload(ctx.secrets.downloadHmacKey, { assetId, licenseId, expiresAt });
  return `${ctx.apiOrigin}/download/${token}`;
}
