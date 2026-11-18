import { checkDownload, contentTypeOf, log, Refusal, verifyDownload } from "@ownkey/core";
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
    const object = await c.env.FILES.get(access.asset.r2Key);
    if (object === null) {
      log("error", "asset object missing from R2", { assetId: access.asset.assetId });
      throw new Refusal("not_found", "The file is missing", 404);
    }
    return new Response(c.req.method === "HEAD" ? null : object.body, {
      headers: {
        "Content-Type": contentTypeOf(access.asset.filename),
        "Content-Length": String(object.size),
        "Content-Disposition": disposition(access.asset.filename),
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Checksum-Sha256": access.asset.sha256,
      },
    });
  } catch (error) {
    if (error instanceof Refusal) return refusal(c, error);
    throw error;
  }
}
