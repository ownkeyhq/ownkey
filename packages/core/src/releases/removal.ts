import { sql } from "drizzle-orm";
import { statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import { type ChoosableAsset, chooseAsset, chooseTargetAsset, visibleTo } from "./choose";
import { directWriterKey } from "./pause";
import { storageClock } from "./quota";
import { compareVersions } from "./semver";

interface ReleaseFile extends ChoosableAsset {
  id: string;
  r2_key: string;
  size: number;
  platform: string | null;
  arch: string | null;
  imported: number;
}

interface Release {
  id: string;
  version: string;
  channel: string;
  yanked_at: string | null;
  assets: ReleaseFile[];
}

function catalog(sellerId: string, productId: string) {
  return sql`SELECT json_group_array(json_object(
    'id', r.id, 'version', r.version, 'channel', r.channel, 'yanked_at', r.yanked_at,
    'assets', json((SELECT json_group_array(json_object(
      'id', a.id, 'filename', a.filename, 'plan_ids', json(a.plan_ids),
      'replaces', a.replaces, 'platform', a.platform, 'arch', a.arch, 'size', a.size, 'r2_key', a.r2_key,
      'imported', EXISTS (SELECT 1 FROM external_refs x
        WHERE x.seller_id = r.seller_id AND x.kind = 'lemonsqueezy.file' AND x.target_id = a.id)
    ) ORDER BY a.id) FROM release_assets a WHERE a.release_id = r.id AND a.seller_id = r.seller_id))
  ) ORDER BY r.id) FROM releases r WHERE r.seller_id = ${sellerId} AND r.product_id = ${productId}`;
}

function sameBuild(a: ReleaseFile, b: ReleaseFile) {
  return (
    a.filename === b.filename &&
    a.replaces === b.replaces &&
    a.platform === b.platform &&
    a.arch === b.arch
  );
}

function conflict(
  message = "A newer stable release must serve an equivalent file to every affected buyer",
) {
  return new Refusal("conflict", message, 409);
}

function retirementReplacements(releases: Release[], source: Release, file: ReleaseFile) {
  const replacements = new Set<ReleaseFile>();
  if (source.yanked_at !== null) return replacements;

  const stable = releases.filter(
    (r) => r.channel === "stable" && r.yanked_at === null && r.assets.length,
  );
  stable.sort((a, b) => compareVersions(b.version, a.version));
  const [latest, next] = stable;
  if (
    !latest ||
    compareVersions(latest.version, source.version) <= 0 ||
    (next && compareVersions(latest.version, next.version) === 0)
  )
    throw conflict();

  // One plan outside the stored restrictions covers every plan with no explicit build.
  const files = releases.flatMap((r) => r.assets);
  const planIds = file.plan_ids ?? [...new Set(["", ...files.flatMap((a) => a.plan_ids ?? [])])];
  const platforms = new Set([undefined, ...files.flatMap((a) => a.platform ?? [])]);
  const arches = new Set([undefined, ...files.flatMap((a) => a.arch ?? [])]);
  const remaining = source.assets.filter((asset) => asset.id !== file.id);
  const archiveIsDownloadable = source.channel === "stable";
  for (const planId of planIds) {
    const matches = visibleTo(latest.assets, planId).filter((a) => sameBuild(file, a));
    const [replacement] = matches;
    if (!replacement || matches.length !== 1) throw conflict();
    replacements.add(replacement);

    const checkSelection = (choose: (assets: ReleaseFile[]) => ReleaseFile | null) => {
      const previous = choose(source.assets)?.id;
      if (previous === file.id) {
        if (choose(latest.assets)?.id !== replacement.id) throw conflict();
      } else if (archiveIsDownloadable && previous !== choose(remaining)?.id) {
        throw conflict("Removing this file would change another download for this release");
      }
    };
    checkSelection((assets) => chooseAsset(assets, planId));
    checkSelection((assets) =>
      chooseAsset(
        assets.filter((asset) => !asset.imported),
        planId,
      ),
    );

    for (const platform of platforms) {
      for (const arch of arches) {
        checkSelection((assets) => chooseTargetAsset(assets, planId, { platform, arch }));
      }
    }
  }
  if (!replacements.size) throw conflict();
  return replacements;
}

async function removalReady(ctx: OpContext) {
  return (
    (await ctx.d1
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'release_asset_removals'")
      .first()) !== null
  );
}

export async function removalRecorded(ctx: OpContext, assetIds: string[]) {
  return (
    assetIds.length > 0 &&
    (await removalReady(ctx)) &&
    (await statement(
      ctx.d1,
      sql`SELECT 1 FROM release_asset_removals
      WHERE id IN (SELECT value FROM json_each(${JSON.stringify(assetIds)}))
        AND seller_id = ${ctx.auth.sellerId} LIMIT 1`,
    ).first()) !== null
  );
}

export async function noPendingRemoval(ctx: OpContext, productId: string) {
  if (!(await removalReady(ctx))) return undefined;
  return sql`NOT EXISTS (SELECT 1 FROM release_asset_removals
    WHERE product_id = ${productId} AND completed_at IS NULL)`;
}

export async function removeReleaseAsset(
  ctx: OpContext,
  release: { id: string; productId: string },
  assetId: string,
) {
  if (!(await removalReady(ctx))) {
    throw new Refusal("unavailable", "Release file removal is temporarily unavailable", 503);
  }
  const { sellerId } = ctx.auth;
  const { id: releaseId, productId } = release;
  const identity = sql`id = ${assetId} AND release_id = ${releaseId} AND seller_id = ${sellerId}`;
  const snapshotQuery = catalog(sellerId, productId);
  const state = await statement(
    ctx.d1,
    sql`SELECT
    (${snapshotQuery}) AS catalog,
    (SELECT CASE WHEN completed_at IS NULL THEN 'pending' ELSE 'done' END
      FROM release_asset_removals WHERE ${identity}) AS removal`,
  ).first<{
    catalog: string;
    removal: "pending" | "done" | null;
  }>();
  if (state?.removal === "done") return;
  const releases = JSON.parse(state?.catalog ?? "[]") as Release[];
  const source = releases.find((row) => row.id === releaseId);
  const file = source?.assets.find((asset) => asset.id === assetId);
  if (!source || !file) throw new Refusal("not_found", "No such release file", 404);
  if (state?.removal !== "pending") {
    for (const replacement of retirementReplacements(releases, source, file)) {
      if (
        replacement.r2_key === file.r2_key ||
        (await ctx.files.head(replacement.r2_key))?.size !== replacement.size
      ) {
        throw conflict("A replacement file is missing from storage");
      }
    }
    const claimed = await statement(
      ctx.d1,
      sql`
      INSERT INTO release_asset_removals (id, release_id, product_id, seller_id)
      SELECT ${assetId}, ${releaseId}, ${productId}, ${sellerId}
      WHERE (${snapshotQuery}) = ${state?.catalog ?? "[]"}
        AND NOT EXISTS (
          SELECT 1 FROM storage_reservations WHERE seller_id = ${sellerId}
            AND product_id = ${productId} AND reclaiming = 0 AND expires_at > ${storageClock}
        )
      ON CONFLICT DO NOTHING RETURNING id
    `,
    ).first();
    if (!claimed)
      throw conflict(
        "The release files changed or an upload or removal is in progress. Retry removal.",
      );
  }

  try {
    if (directWriterKey(file.r2_key)) {
      // A signed create-only PUT may still be in flight. An empty object fences the old URL.
      await ctx.files.put(file.r2_key, "", { customMetadata: { retired: "true" } });
    } else {
      await ctx.files.delete(file.r2_key);
    }
  } catch (cause) {
    throw new Refusal("unavailable", "Storage could not remove this file. Retry removal.", 503, {
      cause,
    });
  }

  const completedAt = ctx.now().toISOString();
  await ctx.d1.batch([
    statement(
      ctx.d1,
      sql`
      DELETE FROM release_assets WHERE id = ${assetId} AND release_id = ${releaseId}
        AND seller_id = ${sellerId} AND r2_key = ${file.r2_key}
        AND EXISTS (SELECT 1 FROM release_asset_removals WHERE ${identity} AND completed_at IS NULL)
    `,
    ),
    statement(
      ctx.d1,
      sql`
      UPDATE release_asset_removals SET completed_at = ${completedAt}, updated_at = ${completedAt}
      WHERE ${identity} AND completed_at IS NULL
    `,
    ),
  ]);
}
