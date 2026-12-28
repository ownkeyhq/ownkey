import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { publicBrand, purchaseAccountUrl } from "../account/brand";
import { bundleDownloadOut, bundleDownloads, downloadUrl, latestZip } from "../account/downloads";
import { findPurchase, validatePurchaseScope } from "../account/purchase";
import { checkouts } from "../db/schema";
import { checkDownload } from "../downloads/access";
import { fileDenial } from "../licenses/access";
import { buyerKeyVisible } from "../licenses/key-visibility";
import { buyerInstructions, buyerInstructionsOut } from "./buyer-instructions";
import type { OpContext } from "./context";
import { createRegistry, defineOp, Refusal } from "./registry";
import { ref } from "./shared";

const purchaseInput = z.object({ brand: ref("brand"), scope: z.string().max(600) });
const product = z.object({
  name: z.string(),
  logo_url: z.url().nullable(),
  ...buyerInstructionsOut,
});
const linkState = z.enum(["ready", "expired", "unavailable"]);
const checkoutStatus = z.object({
  state: z.enum(["processing", "paid", "unavailable"]),
  purchase_completed: z.literal(true).optional(),
  license_id: z.string().optional(),
});

async function resolveScope(ctx: OpContext, input: z.infer<typeof purchaseInput>, now: Date) {
  const brand = await publicBrand(ctx, input.brand);
  if (brand === null || purchaseAccountUrl(brand) === null) return null;
  const scope = await validatePurchaseScope(ctx, brand, input.scope, now);
  return scope && { brand, ...scope };
}

const recoveredPurchaseOut = z.object({
  product,
  id: z.string(),
  key: z.string(),
  downloadable: z.boolean(),
  version: z.string().nullable(),
  bundle_downloads: z.array(bundleDownloadOut).nullable(),
  test_purchase: z.literal(true).optional(),
});

function testPurchase(row: NonNullable<Awaited<ReturnType<typeof findPurchase>>>) {
  const { license, plan, state, fileState } = row;
  return fileDenial({ state, fileState, source: license.source, downloads: plan.downloads }) ===
    "test_purchase"
    ? { test_purchase: true as const }
    : {};
}

async function recoverPurchase(ctx: OpContext, input: z.output<typeof purchaseInput>) {
  const now = ctx.now();
  const scope = await resolveScope(ctx, input, now);
  if (scope === null || scope.brand.sellerId !== ctx.auth.sellerId || !ctx.auth.customerId) {
    return null;
  }
  const row = await findPurchase(ctx, scope.brand, scope.licenseId, ctx.auth.customerId);
  if (row === null) return null;
  const bundle = row.plan.kind === "bundle" ? await bundleDownloads(ctx, row, now) : null;
  const asset =
    bundle === null ? await latestZip(ctx, row.license, row.license.productId, now) : null;
  const downloadable =
    bundle === null
      ? asset !== null && (await ctx.files.head(asset.r2Key)) !== null
      : bundle.length > 0;
  return {
    planId: row.plan.id,
    purchase: {
      product: { name: row.name, logo_url: row.logoUrl, ...buyerInstructions(row) },
      id: row.license.id,
      key: row.license.key,
      downloadable,
      version: downloadable ? (asset?.version ?? null) : null,
      bundle_downloads: bundle?.map(({ file }) => file) ?? null,
      ...testPurchase(row),
    },
  };
}

export const purchaseRegistry = createRegistry([
  defineOp({
    name: "purchase.checkoutStatus",
    summary: "Read the public payment status of a branded checkout.",
    scope: "public",
    input: z.object({
      brand: ref("brand"),
      checkout: z.string().optional(),
      signal: z.literal("purchase-completed").optional(),
    }),
    output: checkoutStatus,
    http: { method: "GET", path: "/app/account/{brand}/checkout/status" },
    handler: async (ctx, input): Promise<z.infer<typeof checkoutStatus>> => {
      if (!(await ctx.rateLimit("ip", ctx.clientIp ?? "unknown"))) {
        throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
      }
      const id = input.checkout;
      if (id === undefined || !/^chk_[0-9a-hjkmnp-tv-z]{20}$/.test(id)) {
        return { state: "unavailable" };
      }
      const brand = await publicBrand(ctx, input.brand);
      if (brand === null) return { state: "unavailable" };
      const [checkout] = await ctx.db
        .select({
          status: checkouts.status,
          expiresAt: checkouts.expiresAt,
          kind: checkouts.kind,
          licenseId: checkouts.licenseId,
        })
        .from(checkouts)
        .where(
          and(
            eq(checkouts.id, id),
            eq(checkouts.brandId, brand.id),
            eq(checkouts.sellerId, brand.sellerId),
          ),
        )
        .limit(1);
      if (checkout?.status === "paid") {
        return {
          state: "paid",
          ...(input.signal && checkout.kind === "new" ? { purchase_completed: true } : {}),
          ...(checkout.licenseId === null ? {} : { license_id: checkout.licenseId }),
        };
      }
      return {
        state:
          checkout?.status === "open" &&
          checkout.expiresAt !== null &&
          Date.parse(checkout.expiresAt) > ctx.now().getTime()
            ? "processing"
            : "unavailable",
      };
    },
  }),
  defineOp({
    name: "purchase.inspect",
    summary: "Show the product and download availability for a scoped purchase email.",
    scope: "public",
    input: purchaseInput,
    output: z.object({
      purchase: z
        .object({
          product,
          key_visible: z.boolean(),
          reference: z.string(),
          state: linkState,
          download_url: z.string().nullable(),
          version: z.string().nullable(),
          bundle_downloads: z.array(bundleDownloadOut.extend({ url: z.string() })).nullable(),
          test_purchase: z.literal(true).optional(),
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
      const visible = await buyerKeyVisible(ctx.d1, row.plan.id);
      const download = scope.download;
      const bundle =
        download?.kind === "bundle" && row.plan.kind === "bundle"
          ? await Promise.all(
              (download.valid ? await bundleDownloads(ctx, row, now) : []).map(
                async ({ assetId, file }) => ({
                  ...file,
                  url: await downloadUrl(ctx, scope.licenseId, assetId, download.expiresAt),
                }),
              ),
            )
          : null;
      const zip = download?.kind === "zip" ? download : null;
      const access = zip?.valid
        ? await checkDownload(ctx.db, zip.assetId, scope.licenseId, now, ctx, scope.brand.sellerId)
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
          product: {
            name: row.name,
            logo_url: row.logoUrl,
            ...buyerInstructions(visible ? row : { ...row, activateInstructions: null }),
          },
          key_visible: visible,
          reference: scope.reference,
          state,
          download_url: available && zip ? `${ctx.apiOrigin}/download/${zip.token}` : null,
          version: available && access?.ok ? access.asset.version : null,
          bundle_downloads: bundle,
          ...testPurchase(row),
        },
      };
    },
  }),
  defineOp({
    name: "purchase.recover",
    summary: "Select only the purchase matching the reference and the signed-in customer.",
    scope: "customer",
    input: purchaseInput,
    output: z.object({ purchase: recoveredPurchaseOut.nullable() }),
    http: { method: "POST", path: "/app/account/{brand}/purchase/license" },
    handler: async (ctx, input) => ({
      purchase: (await recoverPurchase(ctx, input))?.purchase ?? null,
    }),
  }),
  defineOp({
    name: "purchase.recoverForBuyer",
    summary: "Recover a signed-in buyer's purchase with product key visibility applied.",
    scope: "customer",
    input: purchaseInput,
    output: z.object({
      purchase: recoveredPurchaseOut
        .extend({ key: z.string().optional(), key_visible: z.boolean() })
        .nullable(),
    }),
    http: { method: "POST", path: "/app/account/{brand}/purchase/view" },
    handler: async (ctx, input) => {
      const recovered = await recoverPurchase(ctx, input);
      if (recovered === null) return { purchase: null };
      const visible = await buyerKeyVisible(ctx.d1, recovered.planId);
      const { key, product, ...purchase } = recovered.purchase;
      return {
        purchase: {
          ...purchase,
          key_visible: visible,
          ...(visible ? { key } : {}),
          product: visible
            ? product
            : { ...product, activate_instructions: null, activate_html: null },
        },
      };
    },
  }),
]);
