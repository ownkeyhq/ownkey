import { and, eq, exists, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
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
import { withReleaseFileWrite } from "../releases/pause";
import { compareVersions, isVersion } from "../releases/semver";
import { putOnce, storedSha256 } from "../releases/store";
import type { Db, OpContext } from "./context";
import { defineOp, Refusal, type Upload } from "./registry";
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
    .describe("the shared file this plan-only file replaces for its plans, as their update"),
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
  const assets: AssetRow[] = [];
  for (const ids of chunks(
    rows.map((r) => r.id),
    1,
  )) {
    assets.push(
      ...(await ctx.db
        .select()
        .from(releaseAssets)
        .where(
          and(eq(releaseAssets.sellerId, ctx.auth.sellerId), inArray(releaseAssets.releaseId, ids)),
        )),
    );
  }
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

// The Cache API is per data center: a purge reaches this one, the others expire within 5 minutes.
async function stableReleases(ctx: OpContext, productId: string): Promise<ReleaseOut[]> {
  const key = latestCacheKey(productId);
  const cached = await ctx.cache?.match(key);
  if (cached) return (await cached.json()) as ReleaseOut[];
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
  return latestIn(await stableReleases(ctx, productId), planId);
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

export function contentTypeOf(name: string): string {
  return name.toLowerCase().endsWith(".zip") ? "application/zip" : "application/octet-stream";
}

interface NewAsset {
  release: ReleaseRow;
  filename: string;
  planIds: string[] | null;
  replaces: string | null;
  upload: Upload;
}

export function addAsset(ctx: OpContext, asset: NewAsset): Promise<AssetRow> {
  return withReleaseFileWrite(ctx.files, () => storeAsset(ctx, asset));
}

async function storeAsset(ctx: OpContext, asset: NewAsset): Promise<AssetRow> {
  const r2Key = `${ctx.auth.sellerId}/${asset.release.productId}/${asset.release.version}/${asset.filename}`;
  const [existing] = await ctx.db
    .select({ id: releaseAssets.id })
    .from(releaseAssets)
    .where(eq(releaseAssets.r2Key, r2Key));
  if (existing) {
    await asset.upload.stream.cancel().catch(() => {});
    throw new Refusal("conflict", `This release already has ${asset.filename}`, 409);
  }
  const stored = await putOnce(ctx.files, r2Key, asset.upload, contentTypeOf(asset.filename));
  if (!stored.written && (await storedSha256(ctx.files, r2Key)) !== stored.sha256) {
    throw new Refusal("conflict", `Other bytes are stored at ${r2Key}`, 409);
  }
  const assetId = newId("ast");
  await unique(
    ctx.db.insert(releaseAssets).values({
      id: assetId,
      sellerId: ctx.auth.sellerId,
      releaseId: asset.release.id,
      filename: asset.filename,
      r2Key,
      sha256: stored.sha256,
      size: stored.size,
      planIds: asset.planIds,
      replaces: asset.replaces,
    }),
    `This release already has ${asset.filename}`,
  );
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

export const releaseOps = [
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
      "Upload a file to a release. The server computes sha256, stores it once and never overwrites it. plan_ids limits it to some plans; without them every plan that grants the product gets it. With replaces, a plan-only file is those plans' own build of that shared file and their update.",
    scope: "admin",
    upload: true,
    input: z.object({
      release: id("release"),
      filename,
      plan_ids: z.array(id("plan")).min(1).max(50).optional(),
      replaces: filename.optional(),
    }),
    output: assetOut,
    http: { method: "POST", path: "/v1/releases/{release}/assets" },
    handler: async (ctx, input, upload) => {
      const release = await findRelease(ctx, input.release);
      if (input.plan_ids) await checkPlans(ctx, release.productId, input.plan_ids);
      if (input.replaces !== undefined) {
        const [shared] = await ctx.db
          .select({ planIds: releaseAssets.planIds })
          .from(releaseAssets)
          .where(
            and(
              eq(releaseAssets.releaseId, release.id),
              eq(releaseAssets.filename, input.replaces),
            ),
          );
        if (!input.plan_ids || !shared || shared.planIds !== null) {
          throw new Refusal(
            "invalid_input",
            "replaces: name a shared file of this release, and give plan_ids",
            400,
          );
        }
      }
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
      await ctx.db
        .update(releases)
        .set({ channel: input.channel, updatedAt: nowIso(ctx) })
        .where(eq(releases.id, row.id));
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
        await ctx.db
          .update(releases)
          .set({ yankedAt: at, updatedAt: at })
          .where(eq(releases.id, row.id));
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
        ctx.auth.sellerId,
      );
      if (!access.ok) {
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
