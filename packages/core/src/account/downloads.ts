import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  connections,
  externalRefs,
  type licenses,
  planGrants,
  plans,
  products,
} from "../db/schema";
import { checkDownload, checkDownloadBatch } from "../downloads/access";
import { signDownload } from "../downloads/token";
import { type FileState, fileDenial, type LicenseState } from "../licenses/access";
import type { OpContext } from "../ops/context";
import { latestFor, latestIn, stableCatalog } from "../ops/releases";
import { lemonSqueezyFileRef } from "../providers/lemonsqueezy/import";

type License = typeof licenses.$inferSelect;
type Plan = Pick<typeof plans.$inferSelect, "kind" | "downloads">;
type Purchase = { license: License; plan: Plan; state: LicenseState; fileState: FileState };

export const bundleDownloadOut = z.object({
  product_id: z.string(),
  name: z.string(),
  version: z.string(),
  filename: z.string(),
  source: z.enum(["included", "bundle"]),
});

type BundleDownload = { assetId: string; file: z.infer<typeof bundleDownloadOut> };

export async function latestZip(ctx: OpContext, license: License, productId: string, now: Date) {
  const scoped = { ...ctx, auth: { ...ctx.auth, sellerId: license.sellerId }, cache: null };
  const { asset } = await latestFor(scoped, productId, license.planId);
  if (!asset?.filename.toLowerCase().endsWith(".zip")) return null;
  const access = await checkDownload(ctx.db, asset.id, license.id, now, ctx, license.sellerId);
  return access.ok && access.asset.productId === productId ? access.asset : null;
}

export async function bundleDownloads(
  ctx: OpContext,
  purchase: Purchase,
  now: Date,
  productId?: string,
) {
  const result = await bundleDownloadsFor(
    ctx,
    purchase.license.sellerId,
    [purchase],
    now,
    productId,
  );
  return result.get(purchase.license.id) ?? [];
}

export async function bundleDownloadsFor(
  ctx: OpContext,
  sellerId: string,
  purchases: Purchase[],
  now: Date,
  productId?: string,
) {
  const eligible = purchases.filter(
    ({ license, plan, state, fileState }) =>
      plan.kind === "bundle" &&
      fileDenial({ state, fileState, source: license.source, downloads: plan.downloads }) === null,
  );
  const result = new Map<string, BundleDownload[]>();
  if (eligible.length === 0) return result;
  const planIds = [...new Set(eligible.map(({ license }) => license.planId))];
  const granted = await ctx.db
    .select({
      id: products.id,
      name: products.name,
      planId: planGrants.planId,
      own: sql<boolean>`${products.id} = ${plans.productId}`.mapWith(Boolean),
    })
    .from(planGrants)
    .innerJoin(plans, eq(plans.id, planGrants.planId))
    .innerJoin(products, eq(products.id, planGrants.productId))
    .where(
      and(
        inArray(planGrants.planId, sql`(SELECT value FROM json_each(${JSON.stringify(planIds)}))`),
        eq(planGrants.sellerId, sellerId),
        eq(products.sellerId, sellerId),
        productId === undefined ? undefined : eq(products.id, productId),
      ),
    )
    .orderBy(sql`${products.id} = ${plans.productId}`, asc(products.name), asc(products.id));
  const catalog = await stableCatalog(ctx.db, sellerId, [...new Set(granted.map(({ id }) => id))]);
  const ownIds = new Set(granted.filter(({ own }) => own).map(({ id }) => id));
  const ownAssets = [...ownIds].flatMap((id) =>
    (catalog.get(id) ?? []).flatMap(({ assets }) => assets.map((asset) => asset.id)),
  );
  const imported = new Set(
    ownAssets.length === 0
      ? []
      : (
          await ctx.db
            .select({ id: externalRefs.targetId })
            .from(externalRefs)
            .where(
              and(
                inArray(
                  externalRefs.connectionId,
                  ctx.db
                    .select({ id: connections.id })
                    .from(connections)
                    .where(eq(connections.sellerId, sellerId)),
                ),
                eq(externalRefs.kind, lemonSqueezyFileRef),
                inArray(
                  externalRefs.targetId,
                  sql`(SELECT value FROM json_each(${JSON.stringify(ownAssets)}))`,
                ),
              ),
            )
        ).map(({ id }) => id),
  );
  const ownCatalog = new Map(
    [...ownIds].map((id) => [
      id,
      (catalog.get(id) ?? []).map((release) => ({
        ...release,
        assets: release.assets.filter((asset) => !imported.has(asset.id)),
      })),
    ]),
  );
  const candidatesByPlan = new Map<
    string,
    { product: (typeof granted)[number]; assetId: string }[]
  >();
  for (const product of granted) {
    const releases = (product.own ? ownCatalog : catalog).get(product.id) ?? [];
    const { asset } = latestIn(releases, product.planId);
    if (!asset || (!product.own && !asset.filename.toLowerCase().endsWith(".zip"))) continue;
    const candidates = candidatesByPlan.get(product.planId) ?? [];
    candidates.push({ product, assetId: asset.id });
    candidatesByPlan.set(product.planId, candidates);
  }
  const access = await checkDownloadBatch(
    ctx.db,
    new Map(
      eligible.map(({ license }) => [
        license.id,
        candidatesByPlan.get(license.planId)?.map(({ assetId }) => assetId) ?? [],
      ]),
    ),
    now,
    ctx,
    sellerId,
  );
  const keys = new Set<string>();
  for (const assets of access.values()) {
    for (const asset of assets.values()) keys.add(asset.r2Key);
  }
  const existing = new Set<string>();
  const paths = [...keys];
  // Workers allow six simultaneous outgoing connections per invocation.
  const parallelHeads = 6;
  for (let start = 0; start < paths.length; start += parallelHeads) {
    await Promise.all(
      paths.slice(start, start + parallelHeads).map(async (key) => {
        if ((await ctx.files.head(key)) !== null) existing.add(key);
      }),
    );
  }
  for (const { license } of eligible) {
    const downloads = [];
    for (const { product, assetId } of candidatesByPlan.get(license.planId) ?? []) {
      const asset = access.get(license.id)?.get(assetId);
      if (!asset || asset.productId !== product.id || !existing.has(asset.r2Key)) continue;
      downloads.push({
        assetId,
        file: {
          product_id: product.id,
          name: product.name,
          version: asset.version,
          filename: asset.filename,
          source: product.own ? ("bundle" as const) : ("included" as const),
        },
      });
    }
    result.set(license.id, downloads);
  }
  return result;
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
