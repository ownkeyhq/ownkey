import { and, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { hostedTierIds } from "../billing/tiers";
import { planGrants, plans, releaseAssets, releases } from "../db/schema";
import { checkDownload } from "../downloads/access";
import { downloadLinkSeconds, signDownload } from "../downloads/token";
import { newId } from "../ids";
import {
  type AssetTarget,
  type ChoosableAsset,
  chooseAsset,
  chooseTargetAsset,
  visibleTo,
} from "../releases/choose";
import {
  cancelDirectUpload,
  confirmDirectUpload,
  noPendingDirectUploads,
  prepareDirectUpload,
  replaceWithDirectUpload,
  uploadKeyPrefix,
} from "../releases/direct";
import { awaitsCleanup, storageUsage, withQuotaFileWrite } from "../releases/quota";
import { noPendingRemoval, removalRecorded, removeReleaseAsset } from "../releases/removal";
import { compareVersions, isVersion } from "../releases/semver";
import { type NewAsset, storeAsset } from "../releases/store";
import type { Db, OpContext } from "./context";
import { defineOp, Refusal, testPurchaseRefusal } from "./registry";
import { chunks, findProduct, id, isoTime, nowIso, ref, timestamps, unique } from "./shared";

const channel = z.enum(["stable", "beta"]);
export const version = z
  .string()
  .max(64)
  .refine(isVersion, "a version such as 4.2.0 or 4.2.0-beta.1");
export const filename = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "letters, digits, dot, dash and underscore")
  .refine((name) => !name.includes(".."), "no ..");

const assetOut = z.object({
  id: z.string(),
  release_id: z.string(),
  filename: z.string(),
  sha256: z.string(),
  size: z.int(),
  plan_ids: z.array(z.string()).nullable().describe("null = every plan that grants the product"),
  replaces: z
    .string()
    .nullable()
    .describe(
      "the shared file this plan-only file replaces for its plans, as their update; its own filename when it is their update and replaces no shared file",
    ),
  platform: z.string().nullable(),
  arch: z.string().nullable(),
  ...timestamps,
});

const releaseOut = z.object({
  id: z.string(),
  product_id: z.string(),
  version: z.string(),
  channel,
  notes: z.string().nullable(),
  released_at: z.string(),
  yanked_at: z.string().nullable(),
  assets: z.array(assetOut),
  ...timestamps,
});

type ReleaseRow = typeof releases.$inferSelect;
type AssetRow = typeof releaseAssets.$inferSelect;
type AssetOut = z.input<typeof assetOut>;
type ReleaseOut = z.input<typeof releaseOut>;

function newestFirst(a: { version: string }, b: { version: string }): number {
  return compareVersions(b.version, a.version);
}

function toAsset(row: AssetRow): AssetOut {
  return {
    id: row.id,
    release_id: row.releaseId,
    filename: row.filename,
    sha256: row.sha256,
    size: row.size,
    plan_ids: row.planIds,
    replaces: row.replaces,
    platform: row.platform,
    arch: row.arch,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function toRelease(row: ReleaseRow, assets: AssetRow[]): ReleaseOut {
  return {
    id: row.id,
    product_id: row.productId,
    version: row.version,
    channel: row.channel,
    notes: row.notes,
    released_at: row.releasedAt,
    yanked_at: row.yankedAt,
    assets: assets
      .filter((a) => a.releaseId === row.id)
      .sort((a, b) => a.filename.localeCompare(b.filename))
      .map(toAsset),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

async function withAssets(ctx: OpContext, rows: ReleaseRow[]): Promise<ReleaseOut[]> {
  const pages = await Promise.all(
    chunks(
      rows.map((r) => r.id),
      1,
    ).map((ids) =>
      ctx.db
        .select()
        .from(releaseAssets)
        .where(
          and(eq(releaseAssets.sellerId, ctx.auth.sellerId), inArray(releaseAssets.releaseId, ids)),
        ),
    ),
  );
  const assets = pages.flat();
  return rows.sort(newestFirst).map((row) => toRelease(row, assets));
}

async function findRelease(ctx: OpContext, releaseId: string) {
  const [row] = await ctx.db
    .select()
    .from(releases)
    .where(and(eq(releases.id, releaseId), eq(releases.sellerId, ctx.auth.sellerId)))
    .limit(1);
  if (!row) throw new Refusal("not_found", `No release "${releaseId}"`, 404);
  return row;
}

async function findAsset(ctx: OpContext, releaseId: string, assetId: string) {
  const [row] = await ctx.db
    .select()
    .from(releaseAssets)
    .where(
      and(
        eq(releaseAssets.id, assetId),
        eq(releaseAssets.releaseId, releaseId),
        eq(releaseAssets.sellerId, ctx.auth.sellerId),
      ),
    );
  return row;
}

async function loadRelease(ctx: OpContext, releaseId: string): Promise<ReleaseOut> {
  const [out] = await withAssets(ctx, [await findRelease(ctx, releaseId)]);
  return out as ReleaseOut;
}

function latestCacheKey(productId: string): string {
  return `https://cache.ownkey.internal/releases/latest/v2/${productId}`;
}

export async function purgeLatest(ctx: OpContext, productId: string): Promise<void> {
  await ctx.cache?.delete(latestCacheKey(productId));
}

function stableForProduct(productId: string) {
  return and(eq(releases.productId, productId), eq(releases.channel, "stable"));
}

async function fileReplaced(ctx: OpContext, cached: AssetOut[]): Promise<boolean> {
  const rows = await ctx.db
    .select({ id: releaseAssets.id, sha256: releaseAssets.sha256 })
    .from(releaseAssets)
    .where(
      sql`${releaseAssets.id} IN (SELECT value FROM json_each(${JSON.stringify(cached.map(({ id }) => id))}))`,
    );
  const stored = new Map(rows.map(({ id, sha256 }) => [id, sha256]));
  return cached.some(({ id, sha256 }) => stored.has(id) && stored.get(id) !== sha256);
}

// The Cache API is per data center: a purge reaches this one, the others expire within 5 minutes.
async function stableReleases(
  ctx: OpContext,
  productId: string,
  planId: string | null,
): Promise<ReleaseOut[]> {
  const key = latestCacheKey(productId);
  const cached = await ctx.cache?.match(key);
  if (cached) {
    const list = (await cached.json()) as ReleaseOut[];
    const { release } = latestIn(list, planId);
    if (!release) return list;
    const [removed, replaced] = await Promise.all([
      removalRecorded(
        ctx,
        release.assets.map(({ id }) => id),
      ),
      fileReplaced(ctx, release.assets),
    ]);
    if (!removed && !replaced) return list;
  }
  const rows = await ctx.db.select().from(releases).where(stableForProduct(productId));
  const list = (await withAssets(ctx, rows)).filter(
    (r) => r.yanked_at === null && r.assets.length > 0,
  );
  ctx.waitUntil(
    ctx.cache?.put(
      key,
      new Response(JSON.stringify(list), {
        headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" },
      }),
    ) ?? Promise.resolve(),
  );
  return list;
}

export async function latestFor(ctx: OpContext, productId: string, planId: string | null) {
  return latestIn(await stableReleases(ctx, productId, planId), planId);
}

export async function accountReleases(
  ctx: OpContext,
  productId: string,
  planId: string,
  releaseVersion?: string,
) {
  const rows = await ctx.db
    .select()
    .from(releases)
    .where(
      and(
        stableForProduct(productId),
        eq(releases.sellerId, ctx.auth.sellerId),
        isNull(releases.yankedAt),
        releaseVersion === undefined ? undefined : eq(releases.version, releaseVersion),
      ),
    );
  return (await withAssets(ctx, rows)).flatMap((release) => {
    const asset = chooseAsset(release.assets, planId);
    return asset === null ? [] : [{ release, asset }];
  });
}

export function latestIn<R extends { assets: ChoosableAsset[] }>(
  releases: R[],
  planId: string | null,
): { release: R | null; asset: R["assets"][number] | null } {
  for (const release of releases) {
    if (planId === null) return { release, asset: chooseAsset(release.assets, null) };
    const visible = visibleTo(release.assets, planId);
    const asset = chooseAsset(visible, planId);
    if (asset !== null) return { release: { ...release, assets: visible }, asset };
  }
  return { release: null, asset: null };
}

type CatalogRelease = {
  version: string;
  assets: Pick<AssetOut, "id" | "filename" | "plan_ids" | "replaces">[];
};

export async function stableCatalog(db: Db, sellerId: string, productIds: string[]) {
  const [first, ...rest] = chunks(productIds, 1).map((ids) =>
    db
      .select({
        productId: releases.productId,
        version: releases.version,
        id: releaseAssets.id,
        filename: releaseAssets.filename,
        plan_ids: releaseAssets.planIds,
        replaces: releaseAssets.replaces,
      })
      .from(releases)
      .innerJoin(releaseAssets, eq(releaseAssets.releaseId, releases.id))
      .where(
        and(
          inArray(releases.productId, ids),
          eq(releases.channel, "stable"),
          eq(releases.sellerId, sellerId),
          isNull(releases.yankedAt),
          eq(releaseAssets.sellerId, sellerId),
        ),
      )
      .orderBy(releases.productId, releases.version),
  );
  const products = new Map<string, Map<string, CatalogRelease>>();
  if (first) {
    for (const rows of await db.batch([first, ...rest])) {
      for (const { productId, version, ...asset } of rows) {
        const versions = products.get(productId) ?? new Map<string, CatalogRelease>();
        const release = versions.get(version) ?? { version, assets: [] };
        release.assets.push(asset);
        versions.set(version, release);
        products.set(productId, versions);
      }
    }
  }
  return new Map(
    [...products].map(([product, versions]) => [product, [...versions.values()].sort(newestFirst)]),
  );
}

export async function latestPublicRelease(
  ctx: OpContext,
  productId: string,
  planId: string | null,
  target: AssetTarget,
) {
  const rows = await ctx.db
    .select()
    .from(releases)
    .where(
      and(
        stableForProduct(productId),
        eq(releases.sellerId, ctx.auth.sellerId),
        isNull(releases.yankedAt),
        exists(
          ctx.db
            .select({ id: releaseAssets.id })
            .from(releaseAssets)
            .where(
              and(
                eq(releaseAssets.releaseId, releases.id),
                eq(releaseAssets.sellerId, ctx.auth.sellerId),
              ),
            ),
        ),
      ),
    );
  const [release] = rows.sort(newestFirst);
  if (!release) return { release: null, asset: null };
  if (planId === null) return { release, asset: null };
  const [withFiles] = await withAssets(ctx, [release]);
  return { release, asset: chooseTargetAsset(withFiles?.assets ?? [], planId, target) };
}

async function checkPlans(ctx: OpContext, productId: string, planIds: string[]): Promise<void> {
  const found = await ctx.db
    .select({ planId: planGrants.planId })
    .from(planGrants)
    .innerJoin(plans, eq(plans.id, planGrants.planId))
    .where(
      and(
        eq(planGrants.sellerId, ctx.auth.sellerId),
        eq(planGrants.productId, productId),
        inArray(planGrants.planId, planIds),
      ),
    );
  const ok = new Set(found.map((f) => f.planId));
  const missing = planIds.filter((p) => !ok.has(p));
  if (missing.length > 0) {
    throw new Refusal(
      "invalid_input",
      `plan_ids: ${missing.join(", ")} do not grant this product`,
      400,
    );
  }
}

async function checkAssetSettings(
  ctx: OpContext,
  release: ReleaseRow,
  filename: string,
  planIds: string[] | undefined,
  replaces: string | undefined,
) {
  if (planIds) await checkPlans(ctx, release.productId, planIds);
  if (replaces === undefined || (planIds && replaces === filename)) return;
  const [shared] = await ctx.db
    .select({ planIds: releaseAssets.planIds })
    .from(releaseAssets)
    .where(and(eq(releaseAssets.releaseId, release.id), eq(releaseAssets.filename, replaces)));
  if (!planIds || !shared || shared.planIds !== null) {
    throw new Refusal(
      "invalid_input",
      "replaces: name a shared file of this release or the file itself, and give plan_ids",
      400,
    );
  }
}

const assetInput = z.object({
  release: id("release"),
  filename,
  plan_ids: z.array(id("plan")).min(1).max(50).optional(),
  replaces: filename.optional(),
});

async function directAsset(ctx: OpContext, releaseId: string, assetId: string) {
  const asset = await findAsset(ctx, releaseId, assetId);
  return asset?.r2Key.startsWith(`${ctx.auth.sellerId}/direct-assets/`) ? asset : undefined;
}

export async function addAsset(ctx: OpContext, asset: NewAsset): Promise<AssetRow> {
  const assetId = await withQuotaFileWrite(ctx, () => storeAsset(ctx, asset));
  await purgeLatest(ctx, asset.release.productId);
  const [row] = await ctx.db.select().from(releaseAssets).where(eq(releaseAssets.id, assetId));
  if (!row) throw new Error("asset vanished after insert");
  return row;
}

export async function createRelease(
  ctx: OpContext,
  productId: string,
  fields: {
    version: string;
    channel: "stable" | "beta";
    notes: string | null;
    releasedAt: string;
    yankedAt?: string | null;
  },
): Promise<string> {
  const releaseId = newId("rel");
  await unique(
    ctx.db.insert(releases).values({
      id: releaseId,
      sellerId: ctx.auth.sellerId,
      productId,
      ...fields,
    }),
    `Version ${fields.version} exists already`,
  );
  await purgeLatest(ctx, productId);
  return releaseId;
}

const usageBytes = z.number().int().nonnegative();
const byteTotals = z.object({ committed_bytes: usageBytes, reserved_bytes: usageBytes });

export const releaseOps = [
  defineOp({
    name: "releases.storageUsage",
    summary: "Read storage usage and plan limits for the current seller and their products.",
    scope: "read",
    input: z.strictObject({}),
    output: byteTotals.extend({
      tier: z.enum(["operator_managed", "trial", ...hostedTierIds, "inactive"]),
      file_limit_bytes: usageBytes.nullable(),
      storage_limit_bytes: usageBytes.nullable(),
      available_bytes: usageBytes.nullable(),
      products: z.array(byteTotals.extend({ product_id: z.string() })),
    }),
    http: { method: "GET", path: "/v1/storage/usage" },
    handler: storageUsage,
  }),
  defineOp({
    name: "releases.create",
    summary: "Create a release (one version of a product). Add its files with releases.addAsset.",
    scope: "admin",
    input: z.object({
      product: ref("product"),
      version,
      channel: channel.default("stable"),
      notes: z.string().max(20_000).nullable().default(null),
      released_at: isoTime.optional(),
    }),
    output: releaseOut,
    http: { method: "POST", path: "/v1/releases" },
    handler: async (ctx, input) => {
      const product = await findProduct(ctx, input.product);
      const releaseId = await createRelease(ctx, product.id, {
        version: input.version,
        channel: input.channel,
        notes: input.notes,
        releasedAt: input.released_at ?? nowIso(ctx),
      });
      return loadRelease(ctx, releaseId);
    },
  }),
  defineOp({
    name: "releases.addAsset",
    summary:
      "Upload a file to a release. The server computes sha256, stores it once and never overwrites it. plan_ids limits it to some plans; without them every plan that grants the product gets it. With replaces, a plan-only file is those plans' own build of that shared file and their update. When the plans have no shared file, replaces with the file's own filename makes it their update.",
    scope: "admin",
    upload: true,
    input: assetInput,
    output: assetOut,
    http: { method: "POST", path: "/v1/releases/{release}/assets" },
    handler: async (ctx, input, upload) => {
      const release = await findRelease(ctx, input.release);
      await checkAssetSettings(ctx, release, input.filename, input.plan_ids, input.replaces);
      if (upload === null || upload.length === 0) {
        throw new Refusal("invalid_input", "The file is empty", 400);
      }
      return toAsset(
        await addAsset(ctx, {
          release,
          filename: input.filename,
          planIds: input.plan_ids ? [...new Set(input.plan_ids)].sort() : null,
          replaces: input.replaces ?? null,
          upload,
        }),
      );
    },
  }),
  defineOp({
    name: "releases.prepareUpload",
    summary:
      "Reserve bytes for a file and get a private R2 PUT grant. Send the exact number of bytes outside MCP. Retry with the same request_id. With replace_asset, the file replaces that one once releases.replaceAsset confirms it.",
    scope: "admin",
    input: assetInput.extend({
      request_id: z.uuid(),
      size: z.int().min(1).max(5_000_000_000),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      replace_asset: id("asset")
        .optional()
        .describe(
          "the stored file of this release to replace; give its filename, and leave out plan_ids and replaces, which it keeps",
        ),
    }),
    output: z.object({
      asset_id: id("asset").describe(
        "pass it as asset to releases.confirmUpload, or as upload to releases.replaceAsset",
      ),
      transfer: z
        .object({
          url: z.url(),
          headers: z.object({ "content-type": z.string(), "if-none-match": z.literal("*") }),
          expires_at: isoTime,
        })
        .nullable(),
    }),
    http: { method: "POST", path: "/v1/releases/{release}/prepare-upload" },
    handler: async (ctx, input) => {
      const release = await findRelease(ctx, input.release);
      const planIds = input.plan_ids ? [...new Set(input.plan_ids)].sort() : null;
      const replaces = input.replaces ?? null;
      const file = {
        releaseId: release.id,
        filename: input.filename,
        planIds,
        replaces,
        sha256: input.sha256,
        replaceAsset: input.replace_asset,
      };
      return prepareDirectUpload(
        ctx,
        release.productId,
        input.request_id,
        input.size,
        file,
        async (assetId) => {
          const stored = await directAsset(ctx, release.id, assetId);
          if (input.replace_asset !== undefined) {
            const current = await findAsset(ctx, release.id, input.replace_asset);
            const replaced = current?.r2Key.startsWith(uploadKeyPrefix(ctx, assetId));
            if (!stored && !replaced) return false;
            if (!stored && current?.sha256 === input.sha256 && current.size === input.size)
              return true;
            throw new Refusal("conflict", "This request_id already stored another file", 409);
          }
          if (stored) {
            if (
              stored.filename === file.filename &&
              stored.size === input.size &&
              file.sha256 === stored.sha256 &&
              JSON.stringify(stored.planIds) === JSON.stringify(planIds) &&
              stored.replaces === replaces
            )
              return true;
            throw new Refusal(
              "conflict",
              "This upload is already confirmed with different file details",
              409,
            );
          }
          return false;
        },
        async () => {
          if (input.replace_asset !== undefined) {
            const current = await findAsset(ctx, release.id, input.replace_asset);
            if (!current) throw new Refusal("not_found", "No such release file", 404);
            if (current.filename !== input.filename || planIds || replaces)
              throw new Refusal(
                "invalid_input",
                `replace_asset: give the filename ${current.filename}, without plan_ids or replaces`,
                400,
              );
            return;
          }
          await checkAssetSettings(ctx, release, input.filename, input.plan_ids, input.replaces);
          const [existing] = await ctx.db
            .select({ id: releaseAssets.id })
            .from(releaseAssets)
            .where(
              and(
                eq(releaseAssets.releaseId, release.id),
                eq(releaseAssets.filename, input.filename),
              ),
            );
          const legacyKey = `${ctx.auth.sellerId}/${release.productId}/${release.version}/${input.filename}`;
          if (
            existing ||
            (!(await awaitsCleanup(ctx, legacyKey)) && (await ctx.files.head(legacyKey)))
          )
            throw new Refusal("conflict", "This release already has a file with this name", 409);
        },
      );
    },
  }),
  defineOp({
    name: "releases.confirmUpload",
    summary:
      "Verify the complete R2 file and register its immutable SHA-256. Safe to retry after a lost response.",
    scope: "admin",
    input: z.object({ release: id("release"), asset: id("asset") }),
    output: assetOut,
    http: { method: "POST", path: "/v1/releases/{release}/confirm-upload" },
    handler: async (ctx, { release: releaseId, asset: assetId }) => {
      const release = await findRelease(ctx, releaseId);
      let asset = await directAsset(ctx, releaseId, assetId);
      if (!asset) {
        try {
          await confirmDirectUpload(ctx, assetId, releaseId, async (upload) => {
            const { filename, planIds, replaces } = upload;
            await checkAssetSettings(
              ctx,
              release,
              filename,
              planIds ?? undefined,
              replaces ?? undefined,
            );
          });
        } catch (error) {
          asset = await directAsset(ctx, releaseId, assetId);
          if (!asset) throw error;
        }
        asset ??= await directAsset(ctx, releaseId, assetId);
      }
      if (!asset) throw new Error("Asset missing after confirmation");
      await purgeLatest(ctx, release.productId);
      return toAsset(asset);
    },
  }),
  defineOp({
    name: "releases.replaceAsset",
    summary:
      "Replace the bytes of one stored file, also in a published release, with explicit confirmation. Prepare the new file with releases.prepareUpload and replace_asset and send it first. The file keeps its ID, name, plans and download links. Buyers who already installed this version are not offered an update. Safe to retry after a lost response.",
    scope: "admin",
    input: z.object({
      release: id("release"),
      asset: id("asset"),
      upload: id("asset").describe("asset_id from releases.prepareUpload"),
      confirm: z.literal(true),
    }),
    output: assetOut,
    http: { method: "POST", path: "/v1/releases/{release}/replace-asset" },
    handler: async (ctx, input) => {
      const release = await findRelease(ctx, input.release);
      const load = async () => {
        const row = await findAsset(ctx, release.id, input.asset);
        if (!row) throw new Refusal("not_found", "No such release file", 404);
        return row;
      };
      const replaced = (row: AssetRow) =>
        input.upload !== row.id && row.r2Key.startsWith(uploadKeyPrefix(ctx, input.upload));
      let asset = await load();
      if (!replaced(asset)) {
        try {
          await replaceWithDirectUpload(ctx, input.upload, asset);
        } catch (error) {
          if (!replaced(await load())) throw error;
        }
        asset = await load();
      }
      await purgeLatest(ctx, release.productId);
      return toAsset(asset);
    },
  }),
  defineOp({
    name: "releases.removeAsset",
    summary:
      "Permanently remove one file with explicit confirmation. If the release has not been yanked, a newer stable release must provide a verified equivalent file.",
    scope: "admin",
    input: z.object({ release: id("release"), asset: id("asset"), confirm: z.literal(true) }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: "POST", path: "/v1/releases/{release}/remove-asset" },
    handler: async (ctx, input) => {
      const release = await findRelease(ctx, input.release);
      await withQuotaFileWrite(ctx, () => removeReleaseAsset(ctx, release, input.asset));
      await purgeLatest(ctx, release.productId);
      return { ok: true as const };
    },
  }),
  defineOp({
    name: "releases.cancelUpload",
    summary:
      "Cancel a prepared transfer by its request ID and reclaim its reservation. A confirmed file stays registered.",
    scope: "admin",
    input: z.object({ release: id("release"), request_id: z.uuid() }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: "POST", path: "/v1/releases/{release}/cancel-upload" },
    handler: async (ctx, { release, request_id }) => {
      await findRelease(ctx, release);
      await cancelDirectUpload(ctx, release, request_id);
      return { ok: true as const };
    },
  }),
  defineOp({
    name: "releases.publish",
    summary:
      "Move a release to stable once all expected files are confirmed. Create the release on beta before starting transfers.",
    scope: "admin",
    input: z.object({ release: id("release"), assets: z.array(id("asset")).min(1) }),
    output: releaseOut,
    http: { method: "POST", path: "/v1/releases/{release}/publish" },
    handler: async (ctx, { release: releaseId, assets }) => {
      const release = await findRelease(ctx, releaseId);
      const [published] = await ctx.db
        .update(releases)
        .set({ channel: "stable", updatedAt: nowIso(ctx) })
        .where(
          and(
            eq(releases.id, release.id),
            isNull(releases.yankedAt),
            await noPendingRemoval(ctx, release.productId),
            sql`NOT EXISTS (SELECT 1 FROM json_each(${JSON.stringify(assets)}) expected
            WHERE NOT EXISTS (SELECT 1 FROM release_assets
              WHERE release_id = ${release.id} AND seller_id = ${ctx.auth.sellerId} AND id = expected.value))`,
          ),
        )
        .returning({ id: releases.id });
      if (!published)
        throw new Refusal(
          "conflict",
          "Finish pending file removals and confirm every expected file before publishing",
          409,
        );
      await purgeLatest(ctx, release.productId);
      return loadRelease(ctx, release.id);
    },
  }),
  defineOp({
    name: "releases.list",
    summary: "List a product's releases with their assets, highest version first.",
    scope: "read",
    input: z.object({ product: ref("product") }),
    output: z.object({ releases: z.array(releaseOut) }),
    http: { method: "GET", path: "/v1/releases" },
    handler: async (ctx, input) => {
      const product = await findProduct(ctx, input.product);
      const rows = await ctx.db
        .select()
        .from(releases)
        .where(and(eq(releases.sellerId, ctx.auth.sellerId), eq(releases.productId, product.id)));
      return { releases: await withAssets(ctx, rows) };
    },
  }),
  defineOp({
    name: "releases.latest",
    proxy: true,
    summary:
      "The highest stable release that is not yanked and has a file. With a plan, the highest one with a file for that plan, and the file it updates to: the plan's own build of a file (named with the plan as a suffix) replaces it; other plan-only files are extras.",
    scope: "read",
    input: z.object({ product: ref("product"), plan: id("plan").optional() }),
    output: z.object({ release: releaseOut.nullable(), asset: assetOut.nullable() }),
    http: { method: "GET", path: "/v1/products/{product}/releases/latest" },
    handler: async (ctx, input) => {
      const product = await findProduct(ctx, input.product);
      return latestFor(ctx, product.id, input.plan ?? null);
    },
  }),
  defineOp({
    name: "releases.setChannel",
    summary: "Move a release to the stable or the beta channel.",
    scope: "admin",
    input: z.object({ release: id("release"), channel }),
    output: releaseOut,
    http: { method: "PUT", path: "/v1/releases/{release}/channel" },
    handler: async (ctx, input) => {
      const row = await findRelease(ctx, input.release);
      const [updated] = await ctx.db
        .update(releases)
        .set({ channel: input.channel, updatedAt: nowIso(ctx) })
        .where(
          and(
            eq(releases.id, row.id),
            await noPendingRemoval(ctx, row.productId),
            input.channel === "stable" ? await noPendingDirectUploads(ctx, row.id) : undefined,
          ),
        )
        .returning({ id: releases.id });
      if (!updated)
        throw new Refusal(
          "conflict",
          "Finish pending file uploads or removal before moving the release",
          409,
        );
      await purgeLatest(ctx, row.productId);
      return loadRelease(ctx, row.id);
    },
  }),
  defineOp({
    name: "releases.yank",
    summary:
      "Yank a release: it is no longer offered as an update or a download. Its files stay stored.",
    scope: "admin",
    input: z.object({ release: id("release") }),
    output: releaseOut,
    http: { method: "POST", path: "/v1/releases/{release}/yank" },
    handler: async (ctx, input) => {
      const row = await findRelease(ctx, input.release);
      if (row.yankedAt === null) {
        const at = nowIso(ctx);
        const [updated] = await ctx.db
          .update(releases)
          .set({ yankedAt: at, updatedAt: at })
          .where(and(eq(releases.id, row.id), await noPendingRemoval(ctx, row.productId)))
          .returning({ id: releases.id });
        if (!updated)
          throw new Refusal(
            "conflict",
            "Finish pending file removal before yanking the release",
            409,
          );
      }
      await purgeLatest(ctx, row.productId);
      return loadRelease(ctx, row.id);
    },
  }),
  defineOp({
    name: "releases.downloadLink",
    proxy: true,
    summary:
      "Make a download link for a file, valid for 1 hour. With a license, the link works only while that license may download the file.",
    scope: "admin",
    input: z.object({ asset: id("asset"), license_id: id("license").nullable().default(null) }),
    output: z.object({ url: z.string(), expires_at: z.string() }),
    http: { method: "POST", path: "/v1/assets/{asset}/download-link" },
    handler: async (ctx, input) => {
      if (ctx.auth.scope === "proxy" && input.license_id !== null) {
        throw new Refusal("forbidden", "A proxy can only request a link without a license", 403);
      }
      const now = ctx.now();
      const access = await checkDownload(
        ctx.db,
        input.asset,
        input.license_id,
        now,
        ctx,
        ctx.auth.sellerId,
      );
      if (!access.ok) {
        if (access.denial === "test_purchase") throw testPurchaseRefusal();
        if (access.denial === "asset")
          throw new Refusal("not_found", `No asset "${input.asset}"`, 404);
        throw new Refusal("forbidden", `This file cannot be downloaded (${access.denial})`, 403);
      }
      const expiresAt = Math.floor(now.getTime() / 1000) + downloadLinkSeconds;
      const token = await signDownload(ctx.secrets.downloadHmacKey, {
        assetId: input.asset,
        licenseId: input.license_id,
        expiresAt,
      });
      return {
        url: `${ctx.apiOrigin}/download/${token}?expires=${expiresAt}`,
        expires_at: new Date(expiresAt * 1000).toISOString(),
      };
    },
  }),
];
