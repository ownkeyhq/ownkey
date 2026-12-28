import { z } from "zod";
import { checkEddDownload } from "../downloads/access";
import { sealEddDownloadGrant } from "../downloads/edd-grant";
import { fileDenial, licenseForProduct, normalizeKey, publicProduct } from "../licenses/access";
import { activate, deactivate, findActivation } from "../licenses/activations";
import { eddLegacyAction, eddLegacyCheck } from "../providers/edd/legacy-contract";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { latestFor } from "./releases";

const activationErrors = {
  disabled: "disabled",
  expired: "expired",
  limit: "no_activations_left",
  invalid_url: "missing_url",
} as const;

const output = z.union([
  eddLegacyCheck,
  z.object({ success: z.literal(true), license: z.enum(["valid", "deactivated"]) }),
  z.object({
    success: z.literal(false),
    license: z.literal("invalid"),
    error: z.string(),
    expires: z.iso.datetime().optional(),
  }),
  z.object({
    new_version: z.string(),
    sections: z.strictObject({}),
    package: z.string(),
    download_link: z.string(),
  }),
]);

const inputSchema = z.strictObject({
  product_id: z.string().regex(/^prd_[0-9a-z]{1,40}$/),
  action: eddLegacyAction,
  key: z.string().max(200),
  site_url: z.string().max(500),
  version: z.string().max(80).optional(),
  environment: z.string().max(40).optional(),
});

export const eddLegacyOp = defineOp({
  name: "licenses.eddLegacy",
  summary: "Serve legacy EDD updaters through the registered proxy for its own seller",
  scope: "admin",
  proxy: true,
  mcp: false,
  http: { method: "POST", path: "/v1/products/{product_id}/edd-legacy" },
  input: inputSchema,
  output,
  handler: async (ctx, input): Promise<z.input<typeof output>> => {
    if (ctx.auth.scope !== "proxy") {
      throw new Refusal("forbidden", "This endpoint needs the registered proxy", 403);
    }
    if (!ctx.eddLegacyEnabled) throw new Refusal("not_found", "Not found", 404);

    const key = normalizeKey(input.key);
    if (key !== "" && !(await ctx.rateLimit("key", key))) {
      throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
    }

    try {
      return await respond(ctx, input, key);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal("edd_legacy_failed", "Legacy updater operation failed", 500, {
        cause: error,
      });
    }
  },
});

async function respond(
  ctx: OpContext,
  input: z.input<typeof inputSchema>,
  key: string,
): Promise<z.input<typeof output>> {
  const product = await publicProduct(ctx.db, input.product_id);
  if (!product || product.sellerId !== ctx.auth.sellerId) {
    throw new Refusal("not_found", "Not found", 404);
  }
  const now = ctx.now();
  const license = key === "" ? null : await licenseForProduct(ctx.db, product, key, now, ctx);
  const url = URL.parse(input.site_url);
  const validSite =
    url !== null &&
    ["http:", "https:"].includes(url.protocol) &&
    url.username === "" &&
    url.password === "";

  if (input.action === "activate_license") {
    if (!license) return { success: false, license: "invalid", error: "missing" };
    if (!validSite) return { success: false, license: "invalid", error: "missing_url" };
    const result = await activate(
      ctx.d1,
      license,
      product.id,
      input.site_url,
      input.environment ?? null,
      now,
    );
    if (result.ok) return { success: true, license: "valid" };
    return {
      success: false,
      license: "invalid",
      error: activationErrors[result.reason],
      ...(result.reason === "expired" && license.paidUntil ? { expires: license.paidUntil } : {}),
    };
  }

  const target = { siteUrl: input.site_url };
  if (input.action === "check_license") {
    if (!license) return { success: false, license: "invalid" };
    const state = license.state;
    const inactive =
      state === "valid" &&
      (!validSite || !(await findActivation(ctx.d1, license, product.id, target)));
    return {
      success: true,
      license: inactive ? "site_inactive" : state,
      expires: license.paidUntil ?? "lifetime",
    };
  }

  if (input.action === "deactivate_license") {
    if (!license || !validSite || !(await deactivate(ctx.d1, license, product.id, target, now))) {
      throw new Refusal("site_inactive", "No active license for this site", 404);
    }
    return { success: true, license: "deactivated" };
  }

  const eligible = license && validSite && fileDenial(license) === null ? license : null;
  const active = eligible && (await findActivation(ctx.d1, eligible, product.id, target));
  const latest = await latestFor(ctx, product.id, active && eligible ? eligible.planId : null);
  let link = "";
  if (active && eligible && latest.asset) {
    const grant = { assetId: latest.asset.id, licenseId: eligible.id, activationId: active.id };
    if ((await checkEddDownload(ctx.db, grant, now, ctx)).ok) {
      const token = await sealEddDownloadGrant(ctx.secrets.credentialsKey, grant);
      link = new URL(`/download/edd/${token}`, ctx.apiOrigin).href;
    }
  }
  return {
    new_version: latest.release?.version ?? input.version ?? "",
    sections: {},
    package: link,
    download_link: link,
  };
}
