import { type Auth, Refusal, sellerExportNames, sellerExportSlot } from "@ownkey/core";
import type { Context } from "hono";
import { z } from "zod";
import { type AppEnv, refusal } from "./context";

export const exportDownloadCacheControl = "private, no-store";
const exportFormat = z.enum(["json", "csv"]);
const attachments = {
  json: { filename: "ownkey-export.json", contentType: "application/json" },
  csv: { filename: "ownkey-export.zip", contentType: "application/zip" },
} as const;

const unavailable = () => new Refusal("not_found", "The export is unavailable", 404);

export async function downloadExport(
  c: Context<AppEnv>,
  auth: Auth | null,
  exportId: string,
  requestedFormat: string,
): Promise<Response> {
  c.header("Cache-Control", exportDownloadCacheControl);
  if (!auth) return refusal(c, new Refusal("signed_out", "Sign in", 401));
  if (auth.scope !== "admin") {
    return refusal(c, new Refusal("forbidden", "An administrator is required", 403));
  }

  const format = exportFormat.safeParse(requestedFormat);
  if (!format.success || !z.uuidv4().safeParse(exportId).success) return refusal(c, unavailable());

  const ready = await sellerExportSlot(c.env.FILES, auth.sellerId, exportId.toLowerCase())
    .readReady()
    .catch((error: unknown) => {
      if (error instanceof SyntaxError || error instanceof z.ZodError) return null;
      throw error;
    });
  if (!ready) return refusal(c, unavailable());
  const now = Date.now();
  if (now < Date.parse(ready.completed_at) || now >= Date.parse(ready.expires_at)) {
    return refusal(c, unavailable());
  }

  const { key, bytes, sha256 } = ready.files[sellerExportNames[format.data]];
  const object = await c.env.FILES.get(key);
  if (object === null) return refusal(c, unavailable());
  if (object.size !== bytes) {
    await object.body.cancel();
    return refusal(c, unavailable());
  }

  const { filename, contentType } = attachments[format.data];
  const isHead = c.req.method === "HEAD";
  if (isHead) await object.body.cancel();
  return new Response(isHead ? null : object.body, {
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(bytes),
      "Content-Disposition": `attachment; filename="${filename}"; filename*=UTF-8''${filename}`,
      "Cache-Control": exportDownloadCacheControl,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Checksum-Sha256": sha256,
    },
  });
}
