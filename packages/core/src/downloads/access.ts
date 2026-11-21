import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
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
import { chunks } from "../ops/shared";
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

function downloadQuery(db: Db, licenseId: string | null, assetIds: string[], sellerId?: string) {
  return db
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
      // Drizzle's D1 batch decoder receives rows keyed by their SQL column names.
      licenseId: sql<string | null>`${licenses.id}`.as("license_id"),
      planId: sql<string | null>`${plans.id}`.as("plan_id"),
      disabledAt: licenses.disabledAt,
      paidUntil: licenses.paidUntil,
      downloads: plans.downloads,
      granted: sql<string | null>`${planGrants.id}`.as("grant_id"),
    })
    .from(releaseAssets)
    .innerJoin(releases, eq(releases.id, releaseAssets.releaseId))
    .innerJoin(products, eq(products.id, releases.productId))
    .leftJoin(
      licenses,
      and(eq(licenses.id, licenseId ?? ""), eq(licenses.sellerId, releaseAssets.sellerId)),
    )
    .leftJoin(plans, eq(plans.id, licenses.planId))
    .leftJoin(
      planGrants,
      and(eq(planGrants.planId, licenses.planId), eq(planGrants.productId, releases.productId)),
    )
    .where(
      and(
        inArray(releaseAssets.id, assetIds),
        sellerId === undefined ? undefined : eq(releaseAssets.sellerId, sellerId),
      ),
    );
}

type DownloadRow = Awaited<ReturnType<typeof downloadQuery>>[number];

function checkRow(
  row: DownloadRow | undefined,
  licenseBound: boolean,
  now: Date,
): { ok: true; asset: Downloadable } | { ok: false; denial: Denial } {
  if (!row) return { ok: false, denial: "asset" };
  if (row.yankedAt !== null) return { ok: false, denial: "yanked" };
  const {
    planIds,
    yankedAt: _,
    licenseId,
    planId,
    disabledAt,
    paidUntil,
    downloads,
    granted,
    ...asset
  } = row;
  if (!licenseBound) return { ok: true, asset };
  if (licenseId === null || planId === null) return { ok: false, denial: "license" };
  if (granted === null) return { ok: false, denial: "not_granted" };
  if (disabledAt !== null) return { ok: false, denial: "disabled" };
  const paid = paidUntil === null || Date.parse(paidUntil) > now.getTime();
  if (!paid && downloads !== "lifetime") return { ok: false, denial: "expired" };
  if (planIds !== null && !planIds.includes(planId)) return { ok: false, denial: "plan" };
  return { ok: true, asset };
}

export async function checkDownload(
  db: Db,
  assetId: string,
  licenseId: string | null,
  now: Date,
  sellerId?: string,
) {
  const [row] = await downloadQuery(db, licenseId, [assetId], sellerId).limit(1);
  return checkRow(row, licenseId !== null, now);
}

export async function checkDownloadBatch(
  db: Db,
  assetsByLicense: ReadonlyMap<string, string[]>,
  now: Date,
  sellerId: string,
) {
  const [first, ...rest] = [...assetsByLicense].flatMap(([licenseId, assets]) =>
    chunks(assets, 1).map((ids) => downloadQuery(db, licenseId, ids, sellerId)),
  );
  const authorized = new Map<string, Map<string, Downloadable>>();
  if (!first) return authorized;
  for (const rows of await db.batch([first, ...rest])) {
    for (const row of rows) {
      const access = checkRow(row, true, now);
      if (!access.ok || row.licenseId === null) continue;
      const assets = authorized.get(row.licenseId) ?? new Map<string, Downloadable>();
      assets.set(row.assetId, access.asset);
      authorized.set(row.licenseId, assets);
    }
  }
  return authorized;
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
