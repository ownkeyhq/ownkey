import { z } from "zod";
import { licenseForProduct, publicProduct } from "../licenses/access";
import { deactivateLemonInstance } from "../licenses/activations";
import { lemonInstanceIdsAvailable, mirrorLemonActivation } from "../licenses/lemon-instance-ids";
import { normalizeSiteUrl } from "../sites/patterns";
import { defineOp, Refusal } from "./registry";

export const lemonActivationMirrorOp = defineOp({
  name: "licenses.mirrorLemonActivation",
  summary:
    "Record a successful Lemon Squeezy activation or deactivation using the registered proxy bearer. An unknown instance returns 404 on deactivation.",
  scope: "admin",
  proxy: true,
  mcp: false,
  http: { method: "POST", path: "/v1/products/{product_id}/licenses/lemon-activation-mirror" },
  input: z.strictObject({
    product_id: z.string().regex(/^prd_[0-9a-z]{1,40}$/),
    action: z.enum(["activate", "deactivate"]),
    key: z.string().min(1).max(200),
    instance_id: z.string().trim().min(1).max(100),
    site_url: z.string().trim().min(1).max(500).optional().describe("Required for activate"),
  }),
  output: z.object({ active: z.boolean() }),
  handler: async (ctx, input) => {
    if (ctx.auth.scope !== "proxy") {
      throw new Refusal("forbidden", "This endpoint needs the registered proxy", 403);
    }
    const product = await publicProduct(ctx.db, input.product_id);
    if (!product || product.sellerId !== ctx.auth.sellerId) {
      throw new Refusal("not_found", "No Lemon Squeezy license for this product", 404);
    }
    const license = await licenseForProduct(ctx.db, product, input.key);
    if (license?.source !== "lemonsqueezy" || license.productId !== product.id) {
      throw new Refusal("not_found", "No Lemon Squeezy license for this product", 404);
    }
    if (!(await lemonInstanceIdsAvailable(ctx.d1))) {
      throw new Refusal(
        "mirror_unavailable",
        "Lemon Squeezy activation storage is unavailable",
        503,
      );
    }

    const at = ctx.now().toISOString();
    if (input.action === "deactivate") {
      const known = await deactivateLemonInstance(
        ctx.d1,
        license,
        product.id,
        input.instance_id,
        at,
        "mirror",
      );
      if (!known) throw new Refusal("instance_not_found", "No Lemon Squeezy instance", 404);
      return { active: false };
    }

    const siteUrl = input.site_url ?? "";
    const scheme = /^[a-z][a-z0-9+.-]*:(\/\/)?/i.exec(siteUrl);
    const bareHost = !scheme || /^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(siteUrl);
    const url = URL.parse(bareHost ? `http://${siteUrl}` : siteUrl);
    const normalized = normalizeSiteUrl(siteUrl);
    if (
      !url ||
      (!bareHost && !scheme?.[1]) ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      normalized === "" ||
      normalized.length > 500
    ) {
      throw new Refusal("invalid_url", "Give the Lemon Squeezy site URL", 400);
    }
    const active = await mirrorLemonActivation(
      ctx.d1,
      license,
      input.instance_id,
      { url: siteUrl, normalized },
      at,
    );
    if (active === null) {
      throw new Refusal("instance_conflict", "Lemon Squeezy instance belongs to another site", 409);
    }
    return { active };
  },
});
