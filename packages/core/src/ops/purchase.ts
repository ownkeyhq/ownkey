import { z } from "zod";
import { publicBrand, purchaseAccountUrl } from "../account/brand";
import { bundleDownloadOut, bundleDownloads, downloadUrl, latestZip } from "../account/downloads";
import { findPurchase, validatePurchaseScope } from "../account/purchase";
import { checkDownload } from "../downloads/access";
import type { OpContext } from "./context";
import { createRegistry, defineOp, Refusal } from "./registry";
import { ref } from "./shared";

const purchaseInput = z.object({ brand: ref("brand"), scope: z.string().max(600) });
const product = z.object({ name: z.string(), kind: z.enum(["plugin", "theme", "app"]) });
const linkState = z.enum(["ready", "expired", "unavailable"]);

async function resolveScope(ctx: OpContext, input: z.infer<typeof purchaseInput>, now: Date) {
  const brand = await publicBrand(ctx, input.brand);
  if (brand === null || purchaseAccountUrl(brand) === null) return null;
  const scope = await validatePurchaseScope(ctx, brand, input.scope, now);
  return scope && { brand, ...scope };
}

export const purchaseRegistry = createRegistry([
  defineOp({
    name: "purchase.inspect",
    summary: "Show the product and download availability for a scoped purchase email.",
    scope: "public",
    input: purchaseInput,
    output: z.object({
      purchase: z
        .object({
          product,
          reference: z.string(),
          state: linkState,
          download_url: z.string().nullable(),
          bundle_downloads: z.array(bundleDownloadOut.extend({ url: z.string() })).nullable(),
        })
        .nullable(),
    }),
    http: { method: "POST", path: "/app/account/{brand}/purchase/link" },
    handler: async (ctx, input) => {
      if (!(await ctx.rateLimit("ip", ctx.clientIp ?? "unknown"))) {
        throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
      }
      const now = ctx.now();
      const scope = await resolveScope(ctx, input, now);
      if (scope === null) return { purchase: null };
      const row = await findPurchase(ctx, scope.brand, scope.licenseId);
      if (row === null) return { purchase: null };
      const download = scope.download;
      const bundle =
        download?.kind === "bundle" && row.plan.kind === "bundle"
          ? await Promise.all(
              (download.valid ? await bundleDownloads(ctx, row.license, row.plan, now) : []).map(
                async ({ assetId, file }) => ({
                  ...file,
                  url: await downloadUrl(ctx, scope.licenseId, assetId, download.expiresAt),
                }),
              ),
            )
          : null;
      const zip = download?.kind === "zip" ? download : null;
      const access = zip?.valid
        ? await checkDownload(ctx.db, zip.assetId, scope.licenseId, now, scope.brand.sellerId)
        : null;
      const available =
        access?.ok === true &&
        access.asset.productId === row.license.productId &&
        access.asset.filename.toLowerCase().endsWith(".zip") &&
        (await ctx.files.head(access.asset.r2Key)) !== null;
      const state: z.infer<typeof linkState> =
        available || (bundle !== null && bundle.length > 0)
          ? "ready"
          : download?.valid === false
            ? "expired"
            : "unavailable";
      return {
        purchase: {
          product: { name: row.name, kind: row.kind },
          reference: scope.reference,
          state,
          download_url: available && zip ? `${ctx.apiOrigin}/download/${zip.token}` : null,
          bundle_downloads: bundle,
        },
      };
    },
  }),
  defineOp({
    name: "purchase.recover",
    summary: "Select only the purchase matching the reference and the signed-in customer.",
    scope: "customer",
    input: purchaseInput,
    output: z.object({
      purchase: z
        .object({
          product,
          id: z.string(),
          key: z.string(),
          downloadable: z.boolean(),
          bundle_downloads: z.array(bundleDownloadOut).nullable(),
        })
        .nullable(),
    }),
    http: { method: "POST", path: "/app/account/{brand}/purchase/license" },
    handler: async (ctx, input) => {
      const now = ctx.now();
      const scope = await resolveScope(ctx, input, now);
      if (scope === null || scope.brand.sellerId !== ctx.auth.sellerId || !ctx.auth.customerId) {
        return { purchase: null };
      }
      const row = await findPurchase(ctx, scope.brand, scope.licenseId, ctx.auth.customerId);
      if (row === null) return { purchase: null };
      const bundle =
        row.plan.kind === "bundle" ? await bundleDownloads(ctx, row.license, row.plan, now) : null;
      const asset =
        bundle === null ? await latestZip(ctx, row.license, row.license.productId, now) : null;
      return {
        purchase: {
          product: { name: row.name, kind: row.kind },
          id: row.license.id,
          key: row.license.key,
          downloadable:
            bundle === null
              ? asset !== null && (await ctx.files.head(asset.r2Key)) !== null
              : bundle.length > 0,
          bundle_downloads: bundle?.map(({ file }) => file) ?? null,
        },
      };
    },
  }),
]);
