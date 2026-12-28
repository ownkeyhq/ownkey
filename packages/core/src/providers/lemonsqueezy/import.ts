import { and, eq, inArray, sql } from "drizzle-orm";
import {
  type ConnectionRow,
  externalRefs,
  importRuns,
  planGrants,
  plans,
  products,
  providerPrices,
  releaseAssets,
  releases,
} from "../../db/schema";
import { toHex } from "../../encoding";
import { newId } from "../../ids";
import type { OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { createRelease, purgeLatest } from "../../ops/releases";
import { chunks, withProductFields } from "../../ops/shared";
import { suffixed } from "../../releases/choose";
import { compareVersions, isVersion } from "../../releases/semver";
import { type PreparedReservation, storeAsset, withReservedAssets } from "../../releases/store";
import {
  fetchFiles,
  fetchProducts,
  fetchStore,
  type LsFile,
  type LsProduct,
  type LsVariant,
  planNameOf,
  sellableVariants,
} from "./catalog";
import { type LemonSqueezy, LemonSqueezyRateLimited, LemonSqueezyUnreachable } from "./client";

export const parts = [
  "catalog",
  "files",
  "customers",
  "payments",
  "subscriptions",
  "licenses",
] as const;
export type Part = (typeof parts)[number];
export const lemonSqueezyFileRef = "lemonsqueezy.file";
const downloadHost = "https://app.lemonsqueezy.com/";
const userAgent = "ownkey-importer/1 (+https://ownkey.dev)";
const downloadHosts = /^([a-z0-9-]+\.)*(lemonsqueezy\.com|amazonaws\.com)$/;
const maxFileBytes = 40_000_000;

type ProductRow = Pick<typeof products.$inferSelect, "id" | "slug" | "name">;

export interface Counts {
  [name: string]: number;
}

/** A published version whose files leave some plans of the product without one. */
interface VersionGap {
  product: string;
  version: string;
  plans: string[];
}

export interface Report {
  unmapped: { ls_product_id: string; name: string; candidates: string[] }[];
  unplaced: { ls_file_id: string; name: string; reason: string }[];
  failed: { ls_file_id: string; name: string; error: string }[];
  versions_without_file?: VersionGap[];
  selected_parts?: Part[];
  pending?: true;
  stalled?: true;
  last_progress_at?: string;
  failure?: "unauthorized" | "provider" | "internal";
  notes?: { resource: string; id: string; reason: string }[];
  rate_limited?: {
    at: string;
    retry_after: string | null;
    limit: string | null;
    remaining: string | null;
  };
}

export interface Session {
  ctx: OpContext;
  connection: ConnectionRow;
  client: LemonSqueezy;
  map: Record<string, string>;
  deadline: number;
  waitSeconds: number | null;
  advanced: boolean;
}

export function emptyReport(): Report {
  return { unmapped: [], unplaced: [], failed: [] };
}

function bump(counts: Counts, name: string, by = 1) {
  counts[name] = (counts[name] ?? 0) + by;
}

/** The products an import may give licenses. */
async function brandProducts(s: Session): Promise<ProductRow[]> {
  const rows = await withProductFields(({ salesOnly }) =>
    s.ctx.db
      .select({ id: products.id, slug: products.slug, name: products.name, salesOnly })
      .from(products)
      .where(
        and(eq(products.sellerId, s.ctx.auth.sellerId), eq(products.brandId, s.connection.brandId)),
      ),
  );
  return rows.filter(({ salesOnly }) => !salesOnly);
}

function matchProduct(
  ls: Pick<LsProduct, "id" | "name" | "slug">,
  candidates: ProductRow[],
  map: Record<string, string>,
): { productId: string | null; candidates: string[] } {
  const wanted = map[ls.id];
  if (wanted !== undefined) {
    const hit = candidates.find((c) => c.id === wanted || c.slug === wanted);
    return { productId: hit?.id ?? null, candidates: hit ? [hit.slug] : [] };
  }
  const name = ls.name.toLowerCase();
  const hits = candidates.filter((c) => {
    const own = c.name.toLowerCase();
    return (
      own === name ||
      c.slug === ls.slug ||
      ls.slug.startsWith(`${c.slug}-`) ||
      (/^\s*[-–—]/.test(name.slice(own.length)) && name.startsWith(own))
    );
  });
  return {
    productId: hits.length === 1 ? (hits[0]?.id ?? null) : null,
    candidates: hits.map((h) => h.slug),
  };
}

function planFields(product: LsProduct, variant: LsVariant, currency: string) {
  if (variant.isSubscription && variant.interval !== "month" && variant.interval !== "year") {
    throw new Refusal("unsupported", `Variant ${variant.id} renews every ${variant.interval}`, 422);
  }
  const interval = variant.isSubscription ? (variant.interval as "month" | "year") : null;
  return {
    name: planNameOf(product, variant),
    kind: "single" as const,
    activationLimit: variant.activationLimit,
    interval,
    intervalCount: interval === null ? 1 : variant.intervalCount,
    downloads: interval === null ? ("lifetime" as const) : ("while_paid" as const),
    priceAmount: variant.price,
    renewalAmount: interval === null ? null : variant.price,
    currency,
  };
}

async function mappedVariants(
  s: Session,
): Promise<Map<string, { planId: string; productId: string; bundle: boolean }>> {
  const rows = await s.ctx.db
    .select({
      variantId: providerPrices.externalPriceId,
      planId: providerPrices.planId,
      productId: plans.productId,
      kind: plans.kind,
    })
    .from(providerPrices)
    .innerJoin(plans, eq(plans.id, providerPrices.planId))
    .where(and(eq(providerPrices.connectionId, s.connection.id), eq(providerPrices.kind, "new")));
  return new Map(
    rows
      .filter((r) => r.variantId !== null)
      .map((r) => [
        r.variantId as string,
        { planId: r.planId, productId: r.productId, bundle: r.kind === "bundle" },
      ]),
  );
}

export async function planCatalog(s: Session) {
  const store = await fetchStore(s.client, s.connection.externalStoreId ?? "");
  const lsProducts = await fetchProducts(s.client, store.id);
  const own = await brandProducts(s);
  const mapped = await mappedVariants(s);
  return {
    store,
    products: lsProducts.map((p) => {
      const match = matchProduct(p, own, s.map);
      return {
        ls_product_id: p.id,
        name: p.name,
        slug: p.slug,
        product: own.find((o) => o.id === match.productId)?.slug ?? null,
        candidates: match.candidates,
        plans: sellableVariants(p).map((v) => ({
          ls_variant_id: v.id,
          variant: v.name,
          status: v.status,
          plan_id: mapped.get(v.id)?.planId ?? null,
          ...(() => {
            const f = planFields(p, v, store.currency);
            return {
              name: f.name,
              activation_limit: f.activationLimit,
              interval: f.interval,
              downloads: f.downloads,
              price_amount: f.priceAmount,
            };
          })(),
        })),
      };
    }),
  };
}

export async function runCatalog(s: Session, counts: Counts, report: Report): Promise<boolean> {
  const store = await fetchStore(s.client, s.connection.externalStoreId ?? "");
  const lsProducts = await fetchProducts(s.client, store.id);
  const own = await brandProducts(s);
  const mapped = await mappedVariants(s);
  for (const product of lsProducts) {
    const match = matchProduct(product, own, s.map);
    if (match.productId === null) {
      report.unmapped.push({
        ls_product_id: product.id,
        name: product.name,
        candidates: match.candidates,
      });
      bump(counts, "products_unmapped");
      continue;
    }
    bump(counts, "products_mapped");
    for (const variant of sellableVariants(product)) {
      if (mapped.has(variant.id)) {
        bump(counts, "plans_unchanged");
        continue;
      }
      const fields = planFields(product, variant, store.currency);
      const planId = newId("pln");
      const { sellerId } = s.ctx.auth;
      try {
        await s.ctx.db.batch([
          s.ctx.db
            .insert(plans)
            .values({ id: planId, sellerId, productId: match.productId, ...fields }),
          s.ctx.db
            .insert(planGrants)
            .values({ id: newId("pgr"), sellerId, planId, productId: match.productId }),
          s.ctx.db.insert(providerPrices).values({
            id: newId("ppr"),
            sellerId,
            connectionId: s.connection.id,
            planId,
            kind: "new",
            amount: variant.price,
            currency: store.currency,
            interval: fields.interval,
            intervalCount: fields.interval === null ? null : fields.intervalCount,
            externalProductId: product.id,
            externalPriceId: variant.id,
          }),
        ]);
        bump(counts, "plans_created");
      } catch (error) {
        if (!/UNIQUE constraint failed/.test(String((error as Error).cause ?? error))) throw error;
        bump(counts, "plans_unchanged");
      }
    }
  }
  return true;
}

interface PendingFile extends LsFile {
  lsProductId: string;
  productId: string;
  planId: string;
}

interface ProductFiles {
  name: string;
  /** Plan names by id. */
  plans: Map<string, string>;
  /** The plans with a published file, by version. */
  versions: Map<string, Set<string>>;
}

/** `planned` also counts the plans the catalog part would create, by their variant id. */
async function listFiles(s: Session, { planned }: { planned: boolean }) {
  const lsProducts = await fetchProducts(s.client, s.connection.externalStoreId ?? "");
  const mapped = await mappedVariants(s);
  const own = await brandProducts(s);
  const planRows = await s.ctx.db
    .select({ id: plans.id, name: plans.name })
    .from(plans)
    .where(eq(plans.sellerId, s.ctx.auth.sellerId));
  const planNames = new Map(planRows.map((p) => [p.id, p.name]));
  const byProduct = new Map<string, ProductFiles>();
  function productFiles(id: string) {
    const name = own.find((p) => p.id === id)?.name ?? id;
    const product = byProduct.get(id) ?? { name, plans: new Map(), versions: new Map() };
    byProduct.set(id, product);
    return product;
  }
  for (const { productId, planId, bundle } of mapped.values()) {
    if (!bundle) productFiles(productId).plans.set(planId, planNames.get(planId) ?? planId);
  }
  const files: PendingFile[] = [];
  const skipped: LsFile[] = [];
  const bundled: LsFile[] = [];
  for (const product of lsProducts) {
    const { productId } = matchProduct(product, own, s.map);
    const sellable = sellableVariants(product);
    for (const variant of product.variants) {
      const target = mapped.get(variant.id);
      let plan = target?.bundle ? undefined : target;
      if (planned && !target && productId !== null && sellable.includes(variant)) {
        plan = { productId, planId: variant.id, bundle: false };
        productFiles(productId).plans.set(variant.id, planNameOf(product, variant));
      }
      for (const file of await fetchFiles(s.client, variant.id)) {
        if (!target) skipped.push(file);
        else if (target.bundle) bundled.push(file);
        else files.push({ ...file, lsProductId: product.id, ...target });
        if (plan && file.version !== null && isVersion(file.version) && file.status !== "draft") {
          const { versions } = productFiles(plan.productId);
          versions.set(file.version, (versions.get(file.version) ?? new Set()).add(plan.planId));
        }
      }
    }
  }
  const seen = await s.ctx.db
    .select({ externalId: externalRefs.externalId })
    .from(externalRefs)
    .where(
      and(
        eq(externalRefs.connectionId, s.connection.id),
        eq(externalRefs.kind, lemonSqueezyFileRef),
      ),
    );
  const done = new Set(seen.map((r) => r.externalId));
  return { files, skipped, bundled, done, planNames, byProduct };
}

function versionGaps(byProduct: Map<string, ProductFiles>): VersionGap[] {
  return [...byProduct.values()].flatMap(({ name, plans, versions }) =>
    [...versions]
      .sort(([a], [b]) => compareVersions(b, a))
      .map(([version, withFile]) => ({
        product: name,
        version,
        plans: [...plans].filter(([id]) => !withFile.has(id)).map(([, plan]) => plan),
      }))
      .filter((gap) => gap.plans.length > 0),
  );
}

/** Bundle plans that grant each product: their buyers get the files its own plans share. */
function bundleGrants(s: Session) {
  return s.ctx.db
    .select({ planId: planGrants.planId, productId: planGrants.productId })
    .from(planGrants)
    .innerJoin(plans, eq(plans.id, planGrants.planId))
    .where(and(eq(planGrants.sellerId, s.ctx.auth.sellerId), eq(plans.kind, "bundle")));
}

export async function planFiles(s: Session) {
  const {
    files,
    skipped,
    bundled,
    done,
    byProduct: listed,
  } = await listFiles(s, { planned: true });
  const all = [...files, ...skipped, ...bundled];
  const byProduct = new Map<
    string,
    { files: number; pending: number; versions: Set<string>; draft: number; unversioned: number }
  >();
  for (const f of files) {
    const p = byProduct.get(f.productId) ?? {
      files: 0,
      pending: 0,
      versions: new Set(),
      draft: 0,
      unversioned: 0,
    };
    p.files += 1;
    if (!done.has(f.id)) p.pending += 1;
    if (f.version === null) p.unversioned += 1;
    else p.versions.add(f.version);
    if (f.status === "draft") p.draft += 1;
    byProduct.set(f.productId, p);
  }
  return {
    files: all.length,
    pending: [...files, ...skipped].filter((f) => !done.has(f.id)).length,
    variant_without_plan: skipped.length,
    bundle_variant: bundled.length,
    versions_without_file: versionGaps(listed),
    products: [...byProduct.entries()].map(([productId, p]) => ({
      product_id: productId,
      files: p.files,
      pending: p.pending,
      versions: p.versions.size,
      draft: p.draft,
      unversioned: p.unversioned,
    })),
  };
}

function limitedBy(current: LemonSqueezyRateLimited | null, next: LemonSqueezyRateLimited) {
  return current === null || next.seconds() < current.seconds() ? next : current;
}

export function waitForLemonSqueezy(
  s: Session,
  report: Report,
  limited: LemonSqueezyRateLimited,
): false {
  s.waitSeconds = limited.seconds();
  report.rate_limited = {
    at: s.ctx.now().toISOString(),
    retry_after: limited.headers.get("retry-after"),
    limit: limited.headers.get("x-ratelimit-limit"),
    remaining: limited.headers.get("x-ratelimit-remaining"),
  };
  return false;
}

async function download(s: Session, file: LsFile): Promise<Uint8Array<ArrayBuffer>> {
  if (!file.downloadUrl.startsWith(downloadHost)) {
    throw new Error("download URL is not on app.lemonsqueezy.com");
  }
  if (!Number.isSafeInteger(file.size) || file.size < 0) {
    throw new Error("file has an invalid size");
  }
  if (file.size > maxFileBytes) throw new Error(`file is ${file.size} bytes, over ${maxFileBytes}`);
  let url = file.downloadUrl;
  let res: Response;
  for (let hop = 0; ; hop++) {
    res = await s.ctx
      .fetch(url, { redirect: "manual", headers: { "User-Agent": userAgent } })
      .catch(() => {
        throw new LemonSqueezyUnreachable();
      });
    if (res.status === 429) {
      await res.body?.cancel();
      throw new LemonSqueezyRateLimited(res.headers, "Lemon Squeezy rate-limited the download");
    }
    const location = res.headers.get("location");
    if (res.status < 300 || res.status > 399 || location === null) break;
    await res.body?.cancel();
    const next = new URL(location, url);
    if (hop >= 3 || next.protocol !== "https:" || !downloadHosts.test(next.host)) {
      throw new Error(`download redirected to ${next.host}`);
    }
    url = next.toString();
  }
  if (!res.ok) {
    await res.body?.cancel();
    const why = [res.headers.get("server"), res.headers.get("cf-mitigated")].filter(Boolean);
    throw new Error(
      `download answered ${res.status} from ${new URL(url).host}${why.length ? ` (${why.join(", ")})` : ""}`,
    );
  }
  const bytes = new Uint8Array(file.size);
  let downloaded = 0;
  try {
    for await (const chunk of res.body ?? []) {
      const offset = downloaded;
      downloaded += chunk.byteLength;
      if (downloaded > bytes.length) break;
      bytes.set(chunk, offset);
    }
  } catch {
    throw new LemonSqueezyUnreachable();
  }
  if (downloaded > file.size) throw new Error(`download exceeded ${file.size} bytes`);
  if (downloaded < file.size)
    throw new Error(`downloaded ${downloaded} bytes, expected ${file.size}`);
  return bytes;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

function streamOf(bytes: Uint8Array<ArrayBuffer>) {
  return {
    stream: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    }),
    length: bytes.length,
  };
}

async function releaseFor(s: Session, productId: string, version: string, group: PendingFile[]) {
  const [existing] = await s.ctx.db
    .select()
    .from(releases)
    .where(and(eq(releases.productId, productId), eq(releases.version, version)));
  if (existing) return existing;
  const releasedAt = group.map((f) => f.createdAt).sort()[0] ?? s.ctx.now().toISOString();
  try {
    await createRelease(s.ctx, productId, {
      version,
      channel: "stable",
      notes: null,
      releasedAt: new Date(releasedAt).toISOString(),
      yankedAt: group.every((f) => f.status === "draft") ? s.ctx.now().toISOString() : null,
    });
  } catch (error) {
    if (!(error instanceof Refusal && error.code === "conflict")) throw error;
  }
  const [row] = await s.ctx.db
    .select()
    .from(releases)
    .where(and(eq(releases.productId, productId), eq(releases.version, version)));
  if (!row) throw new Error("release vanished after insert");
  return row;
}

interface Cluster {
  sha256: string;
  filename: string;
  bytes: Uint8Array<ArrayBuffer>;
  planIds: string[] | null;
  replaces: string | null;
  files: PendingFile[];
}

function clusterGroup(
  group: { file: PendingFile; sha256: string; bytes: Uint8Array<ArrayBuffer> }[],
  planNames: Map<string, string>,
  productPlans: { store: ReadonlySet<string>; bundles: string[] },
  stored: { sha256: string; filename: string; planIds: string[] | null }[],
): Cluster[] {
  const plansWithFiles = new Set(group.map((g) => g.file.planId));
  const bySha = new Map<string, Cluster>();
  for (const g of group) {
    const c = bySha.get(g.sha256) ?? {
      sha256: g.sha256,
      filename: g.file.name,
      bytes: g.bytes,
      planIds: [],
      replaces: null,
      files: [],
    };
    c.files.push(g.file);
    if (!c.planIds?.includes(g.file.planId)) c.planIds?.push(g.file.planId);
    bySha.set(g.sha256, c);
  }
  const clusters = [...bySha.values()].map((c) => {
    const own = c.planIds ?? [];
    const newToRelease = stored.length > 0 && !stored.some((k) => k.sha256 === c.sha256);
    if (newToRelease || own.length < plansWithFiles.size) return { ...c, planIds: own.sort() };
    // Every plan with a file has this one. It is shared only when no plan of the store lacks it.
    const shared = [...productPlans.store].every((plan) => own.includes(plan));
    return { ...c, planIds: shared ? null : [...own, ...productPlans.bundles].sort() };
  });
  clusters.sort(
    (a, b) =>
      Number(a.planIds !== null) - Number(b.planIds !== null) || a.sha256.localeCompare(b.sha256),
  );
  const taken = new Set<string>(stored.map((k) => k.filename));
  const shared = new Set<string>(stored.filter((k) => k.planIds === null).map((k) => k.filename));
  for (const c of clusters) {
    let name = c.filename;
    if (c.planIds !== null && shared.has(name)) c.replaces = name;
    if (taken.has(name)) {
      name = suffixed(c.filename, (c.planIds ?? []).map((p) => planNames.get(p) ?? p).join("-"));
      for (let n = 2; taken.has(name); n++) name = suffixed(c.filename, String(n));
    }
    taken.add(name);
    if (c.planIds === null) shared.add(name);
    c.filename = name;
  }
  return clusters;
}

async function storeCluster(
  s: Session,
  release: typeof releases.$inferSelect,
  cluster: Cluster,
  takeReservation: (filename: string) => PreparedReservation | undefined,
): Promise<string> {
  const existing = await s.ctx.db
    .select()
    .from(releaseAssets)
    .where(eq(releaseAssets.releaseId, release.id));
  const same = existing.find((a) => a.sha256 === cluster.sha256);
  if (same) {
    if (same.planIds !== null) {
      const plans = [...new Set([...same.planIds, ...cluster.files.map((f) => f.planId)])].sort();
      if (plans.length !== same.planIds.length) {
        await s.ctx.db
          .update(releaseAssets)
          .set({ planIds: plans, updatedAt: s.ctx.now().toISOString() })
          .where(eq(releaseAssets.id, same.id));
      }
    }
    return same.id;
  }
  try {
    return await storeAsset(
      s.ctx,
      {
        release,
        filename: cluster.filename,
        upload: streamOf(cluster.bytes),
        planIds: cluster.planIds,
        replaces: cluster.replaces,
      },
      takeReservation(cluster.filename),
    );
  } catch (error) {
    if (!(error instanceof Refusal) || error.code !== "conflict") throw error;
    const [winner] = await s.ctx.db
      .select({ id: releaseAssets.id })
      .from(releaseAssets)
      .where(
        and(
          eq(releaseAssets.releaseId, release.id),
          eq(releaseAssets.filename, cluster.filename),
          eq(releaseAssets.sha256, cluster.sha256),
        ),
      );
    if (!winner) throw error;
    return winner.id;
  }
}

async function recordRefs(
  s: Session,
  refs: { fileId: string; assetId: string | null; note: string }[],
) {
  const rows = refs.map((r) => ({
    id: newId("xrf"),
    sellerId: s.ctx.auth.sellerId,
    connectionId: s.connection.id,
    kind: lemonSqueezyFileRef,
    externalId: r.fileId,
    targetId: r.assetId,
    note: r.note,
  }));
  const statements = chunks(rows, 7).map((part) =>
    s.ctx.db.insert(externalRefs).values(part).onConflictDoNothing(),
  );
  const [head, ...tail] = statements;
  if (head) await s.ctx.db.batch([head, ...tail]);
}

async function importGroup(
  s: Session,
  group: PendingFile[],
  counts: Counts,
  planNames: Map<string, string>,
  productPlans: { store: ReadonlySet<string>; bundles: string[] },
): Promise<LemonSqueezyRateLimited | null> {
  const first = group[0] as PendingFile;
  const version = first.version as string;
  const downloaded: { file: PendingFile; sha256: string; bytes: Uint8Array<ArrayBuffer> }[] = [];
  const seen = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const file of group) {
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await download(s, file);
    } catch (error) {
      if (!(error instanceof LemonSqueezyRateLimited)) throw error;
      return error;
    }
    const digest = await sha256(bytes);
    bump(counts, "files_downloaded");
    bump(counts, "bytes_downloaded", bytes.length);
    if (!seen.has(digest)) seen.set(digest, bytes);
    downloaded.push({ file, sha256: digest, bytes: seen.get(digest) as Uint8Array<ArrayBuffer> });
  }
  const [before] = await s.ctx.db
    .select({ yankedAt: releases.yankedAt })
    .from(releases)
    .where(and(eq(releases.productId, first.productId), eq(releases.version, version)));
  const published =
    group.some((f) => f.status !== "draft") || (before !== undefined && before.yankedAt === null);
  const release = await releaseFor(s, first.productId, version, group);
  const known = await s.ctx.db
    .select({
      id: releaseAssets.id,
      sha256: releaseAssets.sha256,
      filename: releaseAssets.filename,
      planIds: releaseAssets.planIds,
    })
    .from(releaseAssets)
    .where(eq(releaseAssets.releaseId, release.id));
  const kept = downloaded.filter((d) => !published || d.file.status !== "draft");
  const drafts = downloaded.filter((d) => !kept.includes(d));
  await recordRefs(
    s,
    drafts.map((d) => ({ fileId: d.file.id, assetId: null, note: "draft in a published version" })),
  );
  if (drafts.length > 0) bump(counts, "files_skipped_draft", drafts.length);
  const clusters = clusterGroup(kept, planNames, productPlans, known);
  const newFiles = clusters
    .filter((cluster) => !known.some((asset) => asset.sha256 === cluster.sha256))
    .map((cluster) => ({ filename: cluster.filename, size: cluster.bytes.length }));
  await withReservedAssets(s.ctx, release.productId, newFiles, async (takeReservation) => {
    const refs: { fileId: string; assetId: string; note: string }[] = [];
    for (const cluster of clusters) {
      const before = await s.ctx.db
        .select({ id: releaseAssets.id })
        .from(releaseAssets)
        .where(eq(releaseAssets.releaseId, release.id));
      const assetId = await storeCluster(s, release, cluster, takeReservation);
      if (!before.some((asset) => asset.id === assetId)) bump(counts, "assets_created");
      for (const [i, file] of cluster.files.entries()) {
        refs.push({ fileId: file.id, assetId, note: i === 0 ? "asset" : "same bytes" });
      }
    }
    await recordRefs(s, refs);
  });
  await purgeLatest(s.ctx, release.productId);
  bump(counts, "files_imported", kept.length);
  return null;
}

async function placeUnversioned(s: Session, file: PendingFile, counts: Counts, report: Report) {
  const bytes = await download(s, file);
  bump(counts, "files_downloaded");
  bump(counts, "bytes_downloaded", bytes.length);
  const digest = await sha256(bytes);
  const productIds = [...new Set([...(await mappedVariants(s)).values()].map((v) => v.productId))];
  let match: { id: string } | undefined;
  for (const ids of chunks(productIds, 1)) {
    [match] = await s.ctx.db
      .select({ id: releaseAssets.id })
      .from(releaseAssets)
      .innerJoin(releases, eq(releases.id, releaseAssets.releaseId))
      .where(
        and(
          eq(releaseAssets.sellerId, s.ctx.auth.sellerId),
          eq(releaseAssets.sha256, digest),
          inArray(releases.productId, ids),
        ),
      )
      .limit(1);
    if (match) break;
  }
  if (!match) {
    report.unplaced.push({
      ls_file_id: file.id,
      name: file.name,
      reason: "no version and no stored file with its sha256",
    });
    bump(counts, "files_unplaced");
    return;
  }
  await recordRefs(s, [{ fileId: file.id, assetId: match.id, note: "same bytes, no version" }]);
  bump(counts, "files_imported");
}

export async function runFiles(s: Session, counts: Counts, report: Report): Promise<boolean> {
  const { files, bundled, done, planNames, byProduct } = await listFiles(s, { planned: false });
  const bundles = await bundleGrants(s);
  report.versions_without_file = versionGaps(byProduct);
  if (bundled.length > 0) counts.files_skipped_bundle = bundled.length;
  const pending = files.filter((f) => !done.has(f.id));

  const groups = new Map<string, PendingFile[]>();
  for (const file of pending) {
    if (file.version === null) continue;
    if (!isVersion(file.version)) {
      report.failed.push({
        ls_file_id: file.id,
        name: file.name,
        error: `version "${file.version}" is not a version`,
      });
      bump(counts, "files_failed");
      continue;
    }
    const key = `${file.productId} ${file.version}`;
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }
  const ordered = [...groups.values()].sort(
    (a, b) =>
      (a[0]?.productId ?? "").localeCompare(b[0]?.productId ?? "") ||
      compareVersions(a[0]?.version ?? "0", b[0]?.version ?? "0"),
  );
  let limited: LemonSqueezyRateLimited | null = null;
  for (const group of ordered) {
    if (Date.now() > s.deadline)
      return limited === null ? false : waitForLemonSqueezy(s, report, limited);
    try {
      const productId = group[0]?.productId ?? "";
      const groupLimited = await importGroup(s, group, counts, planNames, {
        store: new Set(byProduct.get(productId)?.plans.keys()),
        bundles: bundles.filter((b) => b.productId === productId).map((b) => b.planId),
      });
      if (groupLimited) limited = limitedBy(limited, groupLimited);
    } catch (error) {
      if (
        error instanceof Refusal &&
        (error.status === 502 || error.code === "storage_unavailable")
      )
        throw error;
      for (const file of group) {
        report.failed.push({
          ls_file_id: file.id,
          name: file.name,
          error: (error as Error).message,
        });
      }
      bump(counts, "files_failed", group.length);
    }
  }
  if (limited !== null) return waitForLemonSqueezy(s, report, limited);
  for (const file of pending.filter((f) => f.version === null)) {
    if (Date.now() > s.deadline) return false;
    try {
      await placeUnversioned(s, file, counts, report);
    } catch (error) {
      if (error instanceof LemonSqueezyRateLimited) {
        limited = limitedBy(limited, error);
        continue;
      }
      if (error instanceof Refusal && error.status === 502) throw error;
      report.failed.push({ ls_file_id: file.id, name: file.name, error: (error as Error).message });
      bump(counts, "files_failed");
    }
  }
  return limited === null ? true : waitForLemonSqueezy(s, report, limited);
}

export async function openRun(s: Session, part: Part, selected: Part[]) {
  const [running] = await s.ctx.db
    .select()
    .from(importRuns)
    .where(
      and(
        eq(importRuns.connectionId, s.connection.id),
        eq(importRuns.part, part),
        eq(importRuns.status, "running"),
      ),
    )
    .limit(1);
  if (running) return running;
  const id = newId("imp");
  const at = s.ctx.now().toISOString();
  await s.ctx.db.insert(importRuns).values({
    id,
    sellerId: s.ctx.auth.sellerId,
    connectionId: s.connection.id,
    source: "lemonsqueezy",
    part,
    status: "running",
    startedAt: at,
    report: { ...emptyReport(), selected_parts: selected, pending: true },
  });
  const [row] = await s.ctx.db.select().from(importRuns).where(eq(importRuns.id, id));
  if (!row) throw new Error("import run vanished after insert");
  return row;
}

export async function closeRun(
  s: Session,
  runId: string,
  counts: Counts,
  report: Report,
  finished: boolean,
  error: string | null,
) {
  const at = s.ctx.now().toISOString();
  await s.ctx.db
    .update(importRuns)
    .set({
      counts,
      report,
      error,
      status: error !== null ? "failed" : finished ? "done" : "running",
      finishedAt: finished || error !== null ? at : null,
      updatedAt: at,
    })
    .where(and(eq(importRuns.id, runId), sql`${importRuns.status} = 'running'`));
}
