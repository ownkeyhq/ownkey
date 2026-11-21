import { and, eq, isNull, ne } from "drizzle-orm";
import {
  activations,
  licenses,
  planGrants,
  plans,
  products,
  releaseAssets,
  releases,
} from "../db/schema";
import type { Db } from "../ops/context";
import type { EddDownloadGrant } from "./edd-grant";

type Denial = "asset" | "yanked" | "license" | "not_granted" | "disabled" | "expired" | "plan";

export interface Downloadable {
  sellerId: string;
  assetId: string;
  filename: string;
  r2Key: string;
  sha256: string;
  size: number;
  productId: string;
  version: string;
}

export async function checkDownload(
  db: Db,
  assetId: string,
  licenseId: string | null,
  now: Date,
  sellerId?: string,
): Promise<{ ok: true; asset: Downloadable } | { ok: false; denial: Denial }> {
  const [row] = await db
    .select({
      sellerId: releaseAssets.sellerId,
      assetId: releaseAssets.id,
      filename: releaseAssets.filename,
      r2Key: releaseAssets.r2Key,
      sha256: releaseAssets.sha256,
      size: releaseAssets.size,
      planIds: releaseAssets.planIds,
      productId: releases.productId,
      version: releases.version,
      yankedAt: releases.yankedAt,
    })
    .from(releaseAssets)
    .innerJoin(releases, eq(releases.id, releaseAssets.releaseId))
    .innerJoin(products, eq(products.id, releases.productId))
    .where(
      and(
        eq(releaseAssets.id, assetId),
        sellerId === undefined ? undefined : eq(releaseAssets.sellerId, sellerId),
      ),
    )
    .limit(1);
  if (!row) return { ok: false, denial: "asset" };
  if (row.yankedAt !== null) return { ok: false, denial: "yanked" };
  const { planIds, yankedAt: _, ...asset } = row;
  if (licenseId === null) return { ok: true, asset };

  const [license] = await db
    .select({
      planId: licenses.planId,
      disabledAt: licenses.disabledAt,
      paidUntil: licenses.paidUntil,
      downloads: plans.downloads,
      granted: planGrants.id,
    })
    .from(licenses)
    .innerJoin(plans, eq(plans.id, licenses.planId))
    .leftJoin(
      planGrants,
      and(eq(planGrants.planId, licenses.planId), eq(planGrants.productId, row.productId)),
    )
    .where(and(eq(licenses.id, licenseId), eq(licenses.sellerId, row.sellerId)))
    .limit(1);
  if (!license) return { ok: false, denial: "license" };
  if (license.granted === null) return { ok: false, denial: "not_granted" };
  if (license.disabledAt !== null) return { ok: false, denial: "disabled" };
  const paid = license.paidUntil === null || Date.parse(license.paidUntil) > now.getTime();
  if (!paid && license.downloads !== "lifetime") return { ok: false, denial: "expired" };
  if (planIds !== null && !planIds.includes(license.planId)) return { ok: false, denial: "plan" };
  return { ok: true, asset };
}

export async function checkEddDownload(
  db: Db,
  grant: EddDownloadGrant,
  now: Date,
): Promise<Downloadable | null> {
  const access = await checkDownload(db, grant.assetId, grant.licenseId, now);
  if (!access.ok) return null;

  const [activation] = await db
    .select({ id: activations.id })
    .from(activations)
    .where(
      and(
        eq(activations.id, grant.activationId),
        eq(activations.licenseId, grant.licenseId),
        eq(activations.sellerId, access.asset.sellerId),
        eq(activations.productId, access.asset.productId),
        isNull(activations.deactivatedAt),
        ne(activations.kind, "machine"),
      ),
    )
    .limit(1);

  return activation ? access.asset : null;
}
