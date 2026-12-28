import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { releaseAssets as files, nativeUpdateAssets as metadata, releases } from "../db/schema";
import { checkDownload } from "../downloads/access";
import { fromBase64Url, toBase64Url } from "../encoding";
import type { ProductRef } from "../licenses/access";
import { requireDevice } from "../licenses/devices";
import type { OpContext } from "../ops/context";
import { Refusal, testPurchaseRefusal } from "../ops/registry";
import { chooseTargetAsset } from "./choose";
import { compareVersions, isVersion } from "./semver";

const lifetime = 15 * 60;

interface NativeRequest {
  productId: string;
  platform: string;
  arch: string;
  feed: string;
  token: string;
  fingerprint: string;
  currentVersion?: string | undefined;
  download?: { expires: string; proof: string; filename: string };
}

export async function readNativeFile(
  ctx: OpContext,
  file: { r2Key: string; size: number },
  withBody: boolean,
) {
  const download = withBody ? await ctx.files.get(file.r2Key) : undefined;
  const object = download === undefined ? await ctx.files.head(file.r2Key) : download;
  if (!object || object.size !== file.size || object.customMetadata?.retired === "true")
    throw new Refusal("not_found", "The file is missing", 404);
  return download?.body ?? null;
}

function fingerprint(header: string) {
  const bytes = header.length <= 2000 && fromBase64Url(header);
  if (bytes && toBase64Url(bytes) === header) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (text.length > 0 && text.length <= 500) return text;
    } catch {
      // Invalid UTF-8 must not turn into a different device's fingerprint.
    }
  }
  throw new Refusal("invalid_device", "Send the encoded installation fingerprint", 401);
}

function feedFormat({ platform, arch, feed }: NativeRequest) {
  if (feed === "appcast.xml" && platform === "darwin") return "sparkle";
  if (feed === "tauri.json") return "tauri";
  if (platform === "windows" && feed === "latest.yml") return "electron";
  if (platform === "darwin" && feed === "latest-mac.yml") return "electron";
  const linux = arch === "x64" ? "latest-linux.yml" : `latest-linux-${arch}.yml`;
  if (platform === "linux" && feed === linux) return "electron";
  throw new Refusal("not_found", "No such update feed", 404);
}

async function latestBuild(
  ctx: OpContext,
  product: ProductRef,
  plan: string,
  target: NativeRequest,
  format: ReturnType<typeof feedFormat>,
) {
  const available = {
    electron: isNotNull(metadata.electronSha512),
    tauri: isNotNull(metadata.tauriSignature),
    sparkle: and(isNotNull(metadata.sparkleSignature), isNotNull(metadata.sparkleVersion)),
  };
  // Keep replacements in the selection even while their new bytes await a signature.
  // Otherwise a device would switch to the shared build during that gap.
  const rows = await ctx.db
    .select({
      version: releases.version,
      releasedAt: releases.releasedAt,
      releaseId: releases.id,
      id: files.id,
      filename: files.filename,
      r2Key: files.r2Key,
      size: files.size,
      sha256: files.sha256,
      plan_ids: files.planIds,
      replaces: files.replaces,
      platform: files.platform,
      arch: files.arch,
      registered: metadata.id,
      electronSha512: metadata.electronSha512,
      tauriSignature: metadata.tauriSignature,
      sparkleSignature: metadata.sparkleSignature,
      sparkleVersion: metadata.sparkleVersion,
    })
    .from(releases)
    .innerJoin(files, eq(files.releaseId, releases.id))
    .leftJoin(
      metadata,
      and(
        eq(metadata.assetId, files.id),
        eq(metadata.sha256, files.sha256),
        eq(files.platform, target.platform),
        eq(files.arch, target.arch),
        available[format],
      ),
    )
    .where(
      and(
        eq(releases.productId, product.id),
        eq(releases.sellerId, product.sellerId),
        eq(files.sellerId, product.sellerId),
        eq(releases.channel, "stable"),
        isNull(releases.yankedAt),
        or(isNotNull(metadata.id), isNotNull(files.replaces)),
      ),
    );
  const builds = new Map<string, typeof rows>();
  for (const row of rows) {
    const version = builds.get(row.version) ?? [];
    version.push(row);
    builds.set(row.version, version);
  }
  for (const [_, assets] of [...builds].sort(([a], [b]) => compareVersions(b, a))) {
    const file = chooseTargetAsset(assets, plan, target);
    if (file?.registered) return file;
  }
  return null;
}

export async function nativeUpdate(ctx: OpContext, request: NativeRequest) {
  const { token, productId, platform, arch, feed, download, currentVersion } = request;
  const format = feedFormat(request);
  if (!token || token.length > 100) throw new Refusal("invalid_device", "Send a device token", 401);
  const { product, license } = await requireDevice(
    ctx,
    productId,
    token,
    fingerprint(request.fingerprint),
  );
  const file = await latestBuild(ctx, product, license.planId, request, format);
  const denied = new Refusal("forbidden", "Check for updates again", 403);
  if (!file) {
    if (download) throw denied;
    return null;
  }
  if (!download && format === "tauri" && currentVersion) {
    // Build metadata does not affect SemVer ordering. A literal '+' in a query decodes as a space.
    const [version] = currentVersion.split(/[+ ]/, 1);
    if (!version || version.length > 64 || !isVersion(version))
      throw new Refusal("invalid_input", "Invalid current_version");
    if (compareVersions(file.version, version) <= 0) return null;
  }
  const access = await checkDownload(ctx.db, file.id, license.id, ctx.now(), ctx, product.sellerId);
  if (!access.ok && access.denial === "test_purchase") throw testPurchaseRefusal();

  // The URL is not a bearer grant. Bind the short-lived proof to the authenticated device,
  // current plan and exact bytes, without disclosing any device or license identifiers.
  const now = Math.floor(ctx.now().getTime() / 1000);
  const expires = download ? Number(download.expires) : now + lifetime;
  const path = `/v1/products/${product.id}/updates/${platform}/${arch}/${feed}`;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(ctx.secrets.downloadHmacKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const payload = encoder.encode(
    JSON.stringify([
      "native-update-v1",
      path,
      token,
      license.planId,
      file.id,
      file.sha256,
      expires,
    ]),
  );
  if (download) {
    const proof = download.proof.length === 43 && fromBase64Url(download.proof);
    if (
      !proof ||
      toBase64Url(proof) !== download.proof ||
      download.filename !== file.filename ||
      !Number.isSafeInteger(expires) ||
      expires <= now ||
      expires > now + lifetime ||
      !(await crypto.subtle.verify("HMAC", key, proof, payload))
    )
      throw denied;
    if (!access.ok || access.asset.sha256 !== file.sha256) throw denied;
    return { kind: "download" as const, access, buyer: license.id };
  }

  await readNativeFile(ctx, file, false);
  const [release] = await ctx.db
    .select({ notes: releases.notes })
    .from(releases)
    .where(eq(releases.id, file.releaseId));
  const proof = toBase64Url(await crypto.subtle.sign("HMAC", key, payload));
  // electron-updater may replace the query string and selects installers by pathname extension.
  const url = `${ctx.apiOrigin}${path}/download/${expires}/${proof}/${file.filename}`;
  return { kind: "feed" as const, format, file, url, notes: release?.notes ?? "" };
}
