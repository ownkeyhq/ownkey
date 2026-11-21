import {
  checkDownload,
  checkEddDownload,
  contentTypeOf,
  type Downloadable,
  log,
  openEddDownloadGrant,
  Refusal,
  verifyDownload,
} from "@ownkey/core";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { type AppEnv, refusal, secretsOf } from "./context";

const forbidden = () => new Refusal("forbidden", "This download link is not valid", 403);

function disposition(filename: string): string {
  const ascii = filename.replace(/[^A-Za-z0-9._-]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export async function download(c: Context<AppEnv>) {
  try {
    const { downloadHmacKey } = secretsOf(c.env);
    const now = new Date();
    const verdict = await verifyDownload(
      downloadHmacKey,
      c.req.param("token") ?? "",
      Math.floor(now.getTime() / 1000),
    );
    if (!verdict.ok) throw forbidden();
    const access = await checkDownload(
      drizzle(c.env.DB),
      verdict.claim.assetId,
      verdict.claim.licenseId,
      now,
    );
    if (!access.ok) throw forbidden();
    return await serveDownload(c, access.asset);
  } catch (error) {
    if (error instanceof Refusal) return refusal(c, error);
    throw error;
  }
}

export async function eddDownload(c: Context<AppEnv>) {
  c.header("Cache-Control", "private, no-store");
  try {
    const { credentialsKey } = secretsOf(c.env);
    const grant = await openEddDownloadGrant(credentialsKey, c.req.param("token") ?? "");
    if (!grant) throw forbidden();
    const asset = await checkEddDownload(drizzle(c.env.DB), grant, new Date());
    if (!asset) throw forbidden();
    return await serveDownload(c, asset);
  } catch (error) {
    if (error instanceof Refusal) return refusal(c, error);
    throw error;
  }
}

async function serveDownload(c: Context<AppEnv>, asset: Downloadable) {
  const object = await c.env.FILES.get(asset.r2Key);
  if (object === null) {
    log("error", "asset object missing from R2", { assetId: asset.assetId });
    throw new Refusal("not_found", "The file is missing", 404);
  }
  return new Response(c.req.method === "HEAD" ? null : object.body, {
    headers: {
      "Content-Type": contentTypeOf(asset.filename),
      "Content-Length": String(object.size),
      "Content-Disposition": disposition(asset.filename),
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Checksum-Sha256": asset.sha256,
    },
  });
}
