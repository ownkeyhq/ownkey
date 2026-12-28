import { z } from "zod";
import {
  fileDenial,
  type LicenseForProduct,
  mayDownload,
  type ProductRef,
} from "../licenses/access";
import {
  type ActivateResult,
  activate,
  activateMachine,
  deactivate,
  deactivateMachine,
  findActivation,
  findMachine,
  hasMachineActivationColumn,
  touch,
} from "../licenses/activations";
import {
  admit,
  isLemonKey,
  lemonKeyForOtherProduct,
  publicUpdateInfo,
  resolve,
  updateInfo,
} from "../licenses/service";
import type { OpContext } from "./context";
import { defineOp, parseInput, Refusal, testPurchaseRefusal } from "./registry";

const key = z.string().min(1).max(200).describe("the license key");
const siteUrl = z.string().min(1).max(500).describe("the site's home URL");
const productId = z.string().min(1).max(80).describe("product id");
const assetTarget = z.string().min(1).max(80).optional();
const kind = z.enum(["production", "staging", "local"]);
const siteInstanceId = z.string().min(1).max(100).optional();

const activateInput = z.object({
  product_id: productId,
  key,
  site_url: siteUrl,
  environment: z
    .string()
    .max(40)
    .optional()
    .describe("what the client reports (wp_get_environment_type); stored, never trusted"),
});
const deactivateInput = z
  .object({ product_id: productId, key, instance_id: siteInstanceId, site_url: siteUrl.optional() })
  .refine((i) => i.instance_id !== undefined || i.site_url !== undefined, {
    message: "give instance_id or site_url",
  });
const legacyKey = key.refine((value) => isLemonKey(value.trim()));

async function ownsLegacyLicense(
  ctx: OpContext,
  product: ProductRef | null,
  license: LicenseForProduct | null,
) {
  return (
    product !== null &&
    (license === null || license.source === "lemonsqueezy") &&
    (await ctx.proxySellerId?.()) === product.sellerId
  );
}

const notFound = () => new Refusal("license_not_found", "No license for this key and product", 404);

async function legacyLicenseNotFound(ctx: OpContext, product: ProductRef, key: string) {
  return (await lemonKeyForOtherProduct(ctx, product, key.trim()))
    ? new Refusal("license_wrong_product", "This license key is for a different product.", 400)
    : notFound();
}

const activationOut = z.object({
  instance_id: z.string(),
  site_url: z.string(),
  kind,
});

const machineInput = z.object({ product_id: productId, key });
const fingerprint = z
  .string()
  .min(1)
  .max(500)
  .describe("an opaque, case-sensitive device identifier");
const machineLookup = machineInput
  .extend({
    instance_id: z.string().min(1).max(100).optional().describe("the machine's instance_id"),
    fingerprint: fingerprint.optional(),
  })
  .refine((input) => input.instance_id !== undefined || input.fingerprint !== undefined, {
    message: "give instance_id or fingerprint",
  })
  .meta({
    allOf: [
      {
        anyOf: [
          {
            type: "object",
            properties: { instance_id: { type: "string" } },
            required: ["instance_id"],
          },
          {
            type: "object",
            properties: { fingerprint: { type: "string" } },
            required: ["fingerprint"],
          },
        ],
      },
    ],
  });
const machineOut = z.object({ instance_id: z.string(), kind: z.literal("machine") });

async function resolveMachine(ctx: OpContext, input: z.output<typeof machineInput>) {
  await admit(ctx, input.key);
  if (!(await hasMachineActivationColumn(ctx.d1))) {
    throw new Refusal(
      "machine_activations_unavailable",
      "Machine activations are temporarily unavailable",
      503,
    );
  }
  return resolve(ctx, input.product_id, input.key);
}

function machineTarget(input: z.output<typeof machineLookup>) {
  return input.instance_id === undefined
    ? { fingerprint: input.fingerprint as string }
    : { instanceId: input.instance_id, fingerprint: input.fingerprint };
}

export function activationRefusal(reason: Extract<ActivateResult, { ok: false }>["reason"]) {
  switch (reason) {
    case "disabled":
      return new Refusal("license_disabled", "This license is disabled", 403);
    case "expired":
      return new Refusal("license_expired", "This license has expired", 403);
    case "limit":
      return new Refusal("activation_limit", "This license has no free activation left", 409);
    case "invalid_url":
      return new Refusal("invalid_input", "site_url: not a site address", 400);
  }
}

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
      download_denied: z
        .literal("test_purchase")
        .optional()
        .describe("set when the license was paid only through a sandbox connection"),
    }),
    http: { method: "POST", path: "/v1/products/{product_id}/update" },
    handler: async (ctx, input) => {
      const key = input.key ?? "";
      await admit(ctx, key);
      const now = ctx.now();
      const { product, license } = await resolve(ctx, input.product_id, key, now);
      if (product === null) return { version: null, notes: null, download_link: null };
      if (isLemonKey(key.trim()) && (await ctx.proxySellerId?.()) === product.sellerId) {
        if (license === null) throw await legacyLicenseNotFound(ctx, product, key);
        const denial = fileDenial(license);
        if (denial === "test_purchase") throw testPurchaseRefusal();
        if (denial !== null) throw activationRefusal(denial);
        // A release yanked at another edge can still be in the local release cache.
        const info = await updateInfo({ ...ctx, cache: null }, product, license, now);
        return { version: info.version, notes: null, download_link: info.downloadLink };
      }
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
      const status = license.state;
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
      "Activate a license key on a site, without a seller key. A repeat returns the site's current instance_id. Local and staging sites take no slot, up to the free-site cap.",
    scope: "public",
    input: activateInput,
    legacyPluginInput: activateInput
      .extend({ key: legacyKey, site_url: z.string(), instance_id: z.string().optional() })
      .transform((input) => ({ ...input, legacy: true as const })),
    output: activationOut.extend({ created: z.boolean() }),
    http: { method: "POST", path: "/v1/products/{product_id}/licenses/activate" },
    handler: async (ctx, input) => {
      await admit(ctx, input.key);
      const { product, license } = await resolve(ctx, input.product_id, input.key);
      const legacy = "legacy" in input && (await ownsLegacyLicense(ctx, product, license));
      if ("legacy" in input && !legacy) parseInput(activateInput, input);
      if (product === null) throw notFound();
      if (license === null) throw await legacyLicenseNotFound(ctx, product, input.key);
      if (legacy) {
        if (input.site_url.trim() === "") throw activationRefusal("invalid_url");
        if (license.state === "disabled") throw activationRefusal("disabled");
        if (!mayDownload(license)) throw activationRefusal("expired");
      }
      const result = await activate(
        ctx.d1,
        license,
        product.id,
        input.site_url,
        input.environment ?? null,
        ctx.now(),
      );
      if (result.ok) {
        const instanceId = legacy && "instance_id" in input ? input.instance_id?.trim() : undefined;
        const supplied = instanceId
          ? await findActivation(ctx.d1, license, product.id, { instanceId })
          : null;
        return {
          instance_id:
            supplied?.site_url === result.activation.siteUrl
              ? supplied.instance_id
              : result.activation.instanceId,
          site_url: result.activation.siteUrl,
          kind: result.activation.kind,
          created: result.created,
        };
      }
      throw activationRefusal(result.reason);
    },
  }),
  defineOp({
    name: "licenses.deactivate",
    summary:
      "Deactivate a site by its instance_id, or by its site_url when the client has no instance_id, without a seller key.",
    scope: "public",
    input: deactivateInput,
    legacyPluginInput: deactivateInput
      .safeExtend({ key: legacyKey, instance_id: z.string().min(101) })
      .transform((input) => ({ ...input, legacy: true as const })),
    output: z.object({ deactivated: z.boolean() }),
    http: { method: "POST", path: "/v1/products/{product_id}/licenses/deactivate" },
    handler: async (ctx, input) => {
      await admit(ctx, input.key);
      const { product, license } = await resolve(ctx, input.product_id, input.key);
      if ("legacy" in input && !(await ownsLegacyLicense(ctx, product, license))) {
        parseInput(deactivateInput, input);
      }
      if (product === null || license === null) throw notFound();
      const target =
        input.instance_id !== undefined
          ? { instanceId: input.instance_id }
          : { siteUrl: input.site_url as string };
      return { deactivated: await deactivate(ctx.d1, license, product.id, target, ctx.now()) };
    },
  }),
  defineOp({
    name: "licenses.activateMachine",
    summary:
      "Activate a license key on a machine by fingerprint. A repeat or reactivation keeps the same instance_id. Machines share paid slots with production sites.",
    scope: "public",
    input: machineInput.extend({ fingerprint }),
    output: machineOut.extend({ created: z.boolean() }),
    http: { method: "POST", path: "/v1/products/{product_id}/licenses/machines/activate" },
    handler: async (ctx, input) => {
      const { product, license } = await resolveMachine(ctx, input);
      if (product === null || license === null) throw notFound();
      const result = await activateMachine(
        ctx.d1,
        license,
        product.id,
        input.fingerprint,
        ctx.now(),
      );
      if (!result.ok) throw activationRefusal(result.reason);
      return { ...result.activation, kind: "machine" as const, created: result.created };
    },
  }),
  defineOp({
    name: "licenses.validateMachine",
    summary:
      "Check a license and look up an active machine by instance_id, fingerprint, or both. If both are supplied, both must match.",
    scope: "public",
    input: machineLookup,
    output: z.object({
      valid: z.boolean(),
      status: z.enum(["valid", "expired", "disabled", "not_found"]),
      paid_until: z.string().nullable().describe("null = lifetime, or when not found"),
      activation_limit: z.int().nullable().describe("null = unlimited, or when not found"),
      activation: machineOut.nullable(),
    }),
    http: { method: "POST", path: "/v1/products/{product_id}/licenses/machines/validate" },
    handler: async (ctx, input) => {
      const { product, license } = await resolveMachine(ctx, input);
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
      const status = license.state;
      const row = await findMachine(ctx.d1, license, product.id, machineTarget(input), now);
      return {
        valid: status === "valid",
        status,
        paid_until: license.paidUntil,
        activation_limit: license.activationLimit,
        activation: row ? { ...row, kind: "machine" as const } : null,
      };
    },
  }),
  defineOp({
    name: "licenses.deactivateMachine",
    summary:
      "Deactivate a machine by instance_id, fingerprint, or both. If both are supplied, both must match.",
    scope: "public",
    input: machineLookup,
    output: z.object({ deactivated: z.boolean() }),
    http: { method: "POST", path: "/v1/products/{product_id}/licenses/machines/deactivate" },
    handler: async (ctx, input) => {
      const { product, license } = await resolveMachine(ctx, input);
      if (product === null || license === null) throw notFound();
      return {
        deactivated: await deactivateMachine(
          ctx.d1,
          license,
          product.id,
          machineTarget(input),
          ctx.now(),
        ),
      };
    },
  }),
];
