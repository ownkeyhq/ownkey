import { z } from "zod";
import { stateOf } from "../licenses/access";
import { activate, deactivate, findActivation, touch } from "../licenses/activations";
import { admit, publicUpdateInfo, resolve } from "../licenses/service";
import { defineOp, Refusal } from "./registry";

const key = z.string().min(1).max(200).describe("the license key");
const siteUrl = z.string().min(1).max(500).describe("the site's home URL");
const productId = z.string().min(1).max(80).describe("product id");
const assetTarget = z.string().min(1).max(80).optional();
const kind = z.enum(["production", "staging", "local"]);

const notFound = () => new Refusal("license_not_found", "No license for this key and product", 404);

const activationOut = z.object({
  instance_id: z.string(),
  site_url: z.string(),
  kind,
});

export const publicLicenseOps = [
  defineOp({
    name: "releases.checkUpdate",
    summary:
      "Check the latest published stable version without a seller key. An eligible license gets a one-hour download link when an asset matches the requested platform and architecture.",
    scope: "public",
    input: z.object({
      product_id: productId,
      key: z.string().max(200).optional().describe("the license key"),
      platform: assetTarget.describe("exact asset platform; untagged assets are generic"),
      arch: assetTarget.describe("exact asset architecture; untagged assets are generic"),
    }),
    output: z.object({
      version: z.string().nullable().describe("null when there is no published stable release"),
      notes: z.string().nullable(),
      download_link: z.string().nullable().describe("null when no download is available"),
    }),
    http: { method: "POST", path: "/v1/products/{product_id}/update" },
    handler: async (ctx, input) => {
      const key = input.key ?? "";
      await admit(ctx, key);
      const { product, license } = await resolve(ctx, input.product_id, key);
      if (product === null) return { version: null, notes: null, download_link: null };
      return publicUpdateInfo(ctx, product, license, input);
    },
  }),
  defineOp({
    name: "licenses.validate",
    summary:
      "Check a license key for a product, without a seller key. With instance_id or site_url, also the activation of that site. An unknown key, a malformed key and a key that does not grant the product answer the same.",
    scope: "public",
    input: z.object({
      product_id: productId,
      key,
      instance_id: z.string().min(1).max(100).optional(),
      site_url: siteUrl.optional(),
    }),
    output: z.object({
      valid: z.boolean(),
      status: z.enum(["valid", "expired", "disabled", "not_found"]),
      paid_until: z.string().nullable().describe("null = lifetime, or when not found"),
      activation_limit: z.int().nullable().describe("null = unlimited, or when not found"),
      activation: activationOut.nullable(),
    }),
    http: { method: "POST", path: "/v1/products/{product_id}/licenses/validate" },
    handler: async (ctx, input) => {
      await admit(ctx, input.key);
      const { product, license } = await resolve(ctx, input.product_id, input.key);
      if (product === null || license === null) {
        return {
          valid: false,
          status: "not_found" as const,
          paid_until: null,
          activation_limit: null,
          activation: null,
        };
      }
      const now = ctx.now();
      const status = stateOf(license, now);
      const target =
        input.instance_id !== undefined
          ? { instanceId: input.instance_id }
          : input.site_url !== undefined
            ? { siteUrl: input.site_url }
            : null;
      const row =
        target === null ? null : await findActivation(ctx.d1, license, product.id, target);
      if (row) await touch(ctx.d1, row.id, now);
      return {
        valid: status === "valid",
        status,
        paid_until: license.paidUntil,
        activation_limit: license.activationLimit,
        activation: row
          ? { instance_id: row.instance_id, site_url: row.site_url, kind: row.kind }
          : null,
      };
    },
  }),
  defineOp({
    name: "licenses.activate",
    summary:
      "Activate a license key on a site, without a seller key. The same site again returns the same instance_id. Local and staging sites take no slot, up to the free-site cap.",
    scope: "public",
    input: z.object({
      product_id: productId,
      key,
      site_url: siteUrl,
      environment: z
        .string()
        .max(40)
        .optional()
        .describe("what the client reports (wp_get_environment_type); stored, never trusted"),
    }),
    output: activationOut.extend({ created: z.boolean() }),
    http: { method: "POST", path: "/v1/products/{product_id}/licenses/activate" },
    handler: async (ctx, input) => {
      await admit(ctx, input.key);
      const { product, license } = await resolve(ctx, input.product_id, input.key);
      if (product === null || license === null) throw notFound();
      const result = await activate(
        ctx.d1,
        license,
        product.id,
        input.site_url,
        input.environment ?? null,
        ctx.now(),
      );
      if (result.ok) {
        return {
          instance_id: result.activation.instanceId,
          site_url: result.activation.siteUrl,
          kind: result.activation.kind,
          created: result.created,
        };
      }
      switch (result.reason) {
        case "disabled":
          throw new Refusal("license_disabled", "This license is disabled", 403);
        case "expired":
          throw new Refusal("license_expired", "This license has expired", 403);
        case "limit":
          throw new Refusal("activation_limit", "This license has no free activation left", 409);
        case "invalid_url":
          throw new Refusal("invalid_input", "site_url: not a site address", 400);
      }
    },
  }),
  defineOp({
    name: "licenses.deactivate",
    summary:
      "Deactivate a site by its instance_id, or by its site_url when the client has no instance_id, without a seller key.",
    scope: "public",
    input: z
      .object({
        product_id: productId,
        key,
        instance_id: z.string().min(1).max(100).optional(),
        site_url: siteUrl.optional(),
      })
      .refine((i) => i.instance_id !== undefined || i.site_url !== undefined, {
        message: "give instance_id or site_url",
      }),
    output: z.object({ deactivated: z.boolean() }),
    http: { method: "POST", path: "/v1/products/{product_id}/licenses/deactivate" },
    handler: async (ctx, input) => {
      await admit(ctx, input.key);
      const { product, license } = await resolve(ctx, input.product_id, input.key);
      if (product === null || license === null) throw notFound();
      const target =
        input.instance_id !== undefined
          ? { instanceId: input.instance_id }
          : { siteUrl: input.site_url as string };
      return { deactivated: await deactivate(ctx.d1, license, product.id, target, ctx.now()) };
    },
  }),
];
