import { type Auth, Refusal } from "@ownkey/core";
import type { Context } from "hono";
import { type AppEnv, refusal } from "./context";

export const eddExporterPath = "/app/imports/edd/export.php";
// apps/web/scripts/copy-edd-exporter.mjs copies scripts/edd/export.php here at build.
const assetPath = "/edd/export.php";
const cacheControl = "private, no-store";

export async function downloadEddExporter(c: Context<AppEnv>, auth: Auth | null) {
  c.header("Cache-Control", cacheControl);
  if (!auth) return refusal(c, new Refusal("signed_out", "Sign in", 401));
  if (auth.scope !== "admin") {
    return refusal(c, new Refusal("forbidden", "An administrator is required", 403));
  }

  const asset = await c.env.ASSETS.fetch(new URL(assetPath, c.req.url));
  if (!asset.ok) {
    await asset.body?.cancel();
    return refusal(c, new Refusal("not_found", "The EDD exporter is unavailable", 404));
  }

  const bytes = await asset.arrayBuffer();
  return new Response(c.req.method === "HEAD" ? null : bytes, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": `attachment; filename="export.php"`,
      "Cache-Control": cacheControl,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
