import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { hostedAccountUrl, publicBrand } from "../account/brand";
import { newToken } from "../auth/sessions";
import {
  activations,
  brands,
  deviceChallenges,
  licenses,
  planGrants,
  plans,
  products,
} from "../db/schema";
import { sha256Hex } from "../encoding";
import { newId } from "../ids";
import { accessStateAt, licenseForProduct, publicProduct } from "../licenses/access";
import { activateMachine, deviceLabel } from "../licenses/activations";
import {
  requireDesktopSchema,
  requireDevice,
  requireDeviceSession,
  signOfflineLicense,
} from "../licenses/devices";
import { admit } from "../licenses/service";
import type { OpContext } from "./context";
import { activationRefusal } from "./public-licenses";
import { defineOp, Refusal } from "./registry";
import { id, ref } from "./shared";

const installation = z.object({
  product_id: id("product"),
  fingerprint: z
    .string()
    .min(1)
    .max(500)
    .describe("A random ID stored by this installation, not a hardware serial number"),
});
const credential = installation.extend({ device_token: z.string().min(1).max(100) });
const activated = z.object({ device_token: z.string(), instance_id: z.string() });
const deactivated = z.object({ deactivated: z.boolean() });
const approval = z.object({ brand: ref("brand"), user_code: z.string().min(1).max(20) });
const path = "/v1/products/{product_id}/devices";

const invalidCode = () =>
  new Refusal(
    "invalid_device_code",
    "This code is invalid or expired. Start again in the app.",
    403,
  );

async function inspect(ctx: OpContext, input: z.output<typeof approval>) {
  if (ctx.auth.apiKeyId !== "session:customer" || !ctx.auth.customerId) {
    throw new Refusal("forbidden", "Sign in to your hosted account to approve a device", 403);
  }
  await admit(ctx, `device-approval:${ctx.auth.customerId}`);
  await requireDesktopSchema(ctx);
  const brand = await publicBrand(ctx, input.brand);
  if (!brand || brand.sellerId !== ctx.auth.sellerId) throw invalidCode();
  const now = ctx.now().toISOString();
  const hash = await sha256Hex(input.user_code.replace(/[-\s]/g, "").toUpperCase());
  const [request] = await ctx.db
    .select({ code: deviceChallenges.codeHash, productId: products.id, name: products.name })
    .from(deviceChallenges)
    .innerJoin(products, eq(products.id, deviceChallenges.productId))
    .where(
      and(
        eq(deviceChallenges.userCodeHash, hash),
        gt(deviceChallenges.expiresAt, now),
        isNull(deviceChallenges.licenseId),
        eq(products.brandId, brand.id),
        eq(products.sellerId, brand.sellerId),
      ),
    );
  if (!request) throw invalidCode();
  const eligible = await ctx.db
    .select({
      license_id: licenses.id,
      plan_name: plans.name,
      paid_until: licenses.paidUntil,
      trial: sql<boolean>`${licenses.source} = 'trial'`.mapWith(Boolean),
    })
    .from(licenses)
    .innerJoin(plans, eq(plans.id, licenses.planId))
    .innerJoin(planGrants, eq(planGrants.planId, plans.id))
    .where(
      and(
        eq(licenses.sellerId, brand.sellerId),
        eq(licenses.customerId, ctx.auth.customerId),
        eq(planGrants.productId, request.productId),
        eq(accessStateAt(now), "valid"),
      ),
    )
    .orderBy(asc(licenses.createdAt), asc(licenses.id));
  return { request, eligible };
}

async function exchange(
  ctx: OpContext,
  input: z.output<typeof installation>,
  source: { key: string } | { device_code: string },
) {
  const viaAccount = "device_code" in source;
  await admit(ctx, viaAccount ? source.device_code : source.key);
  await requireDesktopSchema(ctx);
  const now = ctx.now();
  const product = await publicProduct(ctx.db, input.product_id);
  const missing = viaAccount
    ? invalidCode()
    : new Refusal("license_not_found", "No license for this key and product", 404);
  if (!product) throw missing;
  let identity: string | { id: string };
  let device_token: string;
  let codeHash: string | undefined;
  let claimed = false;
  if (viaAccount) {
    codeHash = await sha256Hex(source.device_code);
    const [request] = await ctx.db
      .select()
      .from(deviceChallenges)
      .where(
        and(
          eq(deviceChallenges.codeHash, codeHash),
          eq(deviceChallenges.productId, product.id),
          gt(deviceChallenges.expiresAt, now.toISOString()),
          eq(deviceChallenges.fingerprintHash, await sha256Hex(`${codeHash}:${input.fingerprint}`)),
        ),
      );
    if (!request) throw missing;
    if (!request.licenseId)
      throw new Refusal("authorization_pending", "Waiting for account approval", 409);
    identity = { id: request.licenseId };
    claimed = request.claimedAt !== null;
    // A lost poll response is recoverable with the private code, never with its stored digest.
    device_token = `okd_${await sha256Hex(`session:${source.device_code}`)}`;
  } else {
    identity = source.key;
    device_token = newToken("okd_");
  }
  const license = await licenseForProduct(ctx.db, product, identity, now, ctx);
  if (!license) throw missing;
  if (license.state !== "valid") throw activationRefusal(license.state);
  const result = await activateMachine(ctx.d1, license, product.id, input.fingerprint, now, {
    tokenHash: await sha256Hex(device_token),
    ...(codeHash ? { codeHash } : {}),
  });
  if (!result.ok) throw claimed ? missing : activationRefusal(result.reason);
  return { device_token, instance_id: result.activation.instance_id };
}

export const deviceOps = [
  defineOp({
    name: "devices.start",
    summary:
      "Start a ten-minute device sign-in. Display the user code, keep the device code private and poll at the indicated interval in seconds.",
    scope: "public",
    input: installation,
    mcp: false,
    output: z.object({
      user_code: z.string(),
      device_code: z.string(),
      verification_uri: z.string(),
      expires_at: z.string(),
      interval: z.int(),
    }),
    http: { method: "POST", path: `${path}/start` },
    handler: async (ctx, input) => {
      await admit(ctx, "");
      await requireDesktopSchema(ctx);
      const [row] = await ctx.db
        .select({ brand: brands })
        .from(products)
        .innerJoin(brands, eq(products.brandId, brands.id))
        .where(
          and(
            eq(products.id, input.product_id),
            eq(products.sellerId, brands.sellerId),
            eq(products.salesOnly, false),
          ),
        );
      if (!row) throw new Refusal("not_found", "No such licensed product", 404);
      const device_code = newToken("okp_");
      const codeHash = await sha256Hex(device_code);
      const short = newToken("").slice(0, 8).toUpperCase();
      const now = ctx.now();
      const expires_at = new Date(now.getTime() + 600_000).toISOString();
      await ctx.d1.batch([
        ctx.d1
          .prepare(`DELETE FROM device_challenges WHERE code_hash IN
          (SELECT code_hash FROM device_challenges WHERE expires_at <= ? LIMIT 100)`)
          .bind(now.toISOString()),
        ctx.d1
          .prepare(`INSERT INTO device_challenges (id,seller_id,code_hash,user_code_hash,fingerprint_hash,product_id,expires_at)
          VALUES (?,?,?,?,?,?,?)`)
          .bind(
            newId("dch"),
            row.brand.sellerId,
            codeHash,
            await sha256Hex(short),
            await sha256Hex(`${codeHash}:${input.fingerprint}`),
            input.product_id,
            expires_at,
          ),
      ]);
      return {
        user_code: `${short.slice(0, 4)}-${short.slice(4)}`,
        device_code,
        verification_uri: `${await hostedAccountUrl(ctx, row.brand)}?device=1`,
        expires_at,
        interval: 5,
      };
    },
  }),
  defineOp({
    name: "account.inspectDevice",
    summary: "Review a code from an app and choose a license in the hosted buyer account.",
    scope: "customer",
    input: approval,
    mcp: false,
    output: z.object({
      product_name: z.string(),
      licenses: z.array(
        z.object({
          license_id: z.string(),
          plan_name: z.string(),
          paid_until: z.string().nullable(),
          trial: z.boolean(),
        }),
      ),
    }),
    http: { method: "POST", path: "/v1/account/devices/inspect" },
    handler: async (ctx, input) => {
      const { request, eligible } = await inspect(ctx, input);
      return { product_name: request.name, licenses: eligible };
    },
  }),
  defineOp({
    name: "account.approveDevice",
    summary: "Approve a device for a license you own. The app claims its seat when it polls.",
    scope: "customer",
    input: approval.extend({ license_id: id("license") }),
    mcp: false,
    output: z.object({ approved: z.boolean() }),
    http: { method: "POST", path: "/v1/account/devices/approve" },
    handler: async (ctx, input) => {
      const { request, eligible } = await inspect(ctx, input);
      if (!eligible.some((l) => l.license_id === input.license_id))
        throw new Refusal("not_found", "No eligible license", 404);
      const result = await ctx.db
        .update(deviceChallenges)
        .set({ licenseId: input.license_id })
        .where(
          and(
            eq(deviceChallenges.codeHash, request.code),
            isNull(deviceChallenges.licenseId),
            gt(deviceChallenges.expiresAt, ctx.now().toISOString()),
          ),
        );
      if (!result.meta.changes) throw invalidCode();
      return { approved: true };
    },
  }),
  defineOp({
    name: "devices.poll",
    summary:
      "Claim the authorized installation. Retry authorization_pending after the interval, until expiry.",
    scope: "public",
    input: installation.extend({ device_code: z.string().min(1).max(100) }),
    mcp: false,
    output: activated,
    http: { method: "POST", path: `${path}/poll` },
    handler: (ctx, input) => exchange(ctx, input, { device_code: input.device_code }),
  }),
  defineOp({
    name: "devices.activate",
    summary:
      "Exchange a license key for a device token. Repeating rotates this installation's previous token.",
    scope: "public",
    input: installation.extend({ key: z.string().min(1).max(200) }),
    mcp: false,
    output: activated,
    http: { method: "POST", path: `${path}/activate` },
    handler: (ctx, input) => exchange(ctx, input, { key: input.key }),
  }),
  defineOp({
    name: "devices.check",
    summary:
      "Check current device access and get plan features and an optional signed offline license.",
    scope: "public",
    input: credential,
    mcp: false,
    output: z.object({
      product_id: z.string(),
      plan_id: z.string(),
      instance_id: z.string(),
      features: z.array(z.string()),
      paid_until: z.string().nullable(),
      trial: z.boolean(),
      offline_license: z.string().nullable(),
    }),
    http: { method: "POST", path: `${path}/check` },
    handler: async (ctx, input) => {
      const { license, instanceId, product, features, offlineDays } = await requireDevice(
        ctx,
        input.product_id,
        input.device_token,
        input.fingerprint,
      );
      const access = {
        product_id: product.id,
        plan_id: license.planId,
        instance_id: instanceId,
        features: features ?? [],
        paid_until: license.paidUntil,
        trial: license.source === "trial",
      };
      return {
        ...access,
        offline_license: await signOfflineLicense(ctx, access, input.fingerprint, offlineDays ?? 0),
      };
    },
  }),
  defineOp({
    name: "devices.deactivate",
    summary: "Release this installation and invalidate its token.",
    scope: "public",
    input: credential,
    mcp: false,
    output: deactivated,
    http: { method: "POST", path: `${path}/deactivate` },
    handler: async (ctx, input) => {
      const { current } = await requireDeviceSession(
        ctx,
        input.product_id,
        input.device_token,
        input.fingerprint,
      );
      const at = ctx.now().toISOString();
      const result = await ctx.db
        .update(activations)
        .set({ deactivatedAt: at, updatedAt: at })
        .where(current);
      return { deactivated: result.meta.changes > 0 };
    },
  }),
  defineOp({
    name: "devices.list",
    summary: "List active devices on a license, without identifiers supplied by the app.",
    scope: "read",
    input: z.object({ license_id: id("license") }),
    output: z.object({
      devices: z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          product_id: z.string(),
          instance_id: z.string(),
          first_seen_at: z.string(),
          last_seen_at: z.string(),
        }),
      ),
    }),
    http: { method: "GET", path: "/v1/licenses/{license_id}/devices" },
    handler: async (ctx, input) => {
      const devices = await ctx.db
        .select({
          id: activations.id,
          label: deviceLabel,
          product_id: activations.productId,
          instance_id: activations.instanceId,
          first_seen_at: activations.firstSeenAt,
          last_seen_at: activations.lastSeenAt,
        })
        .from(activations)
        .where(
          and(
            eq(activations.licenseId, input.license_id),
            eq(activations.sellerId, ctx.auth.sellerId),
            eq(activations.kind, "machine"),
            isNull(activations.deactivatedAt),
          ),
        )
        .orderBy(asc(activations.firstSeenAt), asc(activations.id));
      return { devices };
    },
  }),
  defineOp({
    name: "devices.release",
    summary: "Release one of the seller's active devices and invalidate its token.",
    scope: "admin",
    input: z.object({ activation: id("activation") }),
    output: deactivated,
    http: { method: "POST", path: "/v1/devices/{activation}/release" },
    handler: async (ctx, input) => {
      const at = ctx.now().toISOString();
      const result = await ctx.db
        .update(activations)
        .set({ deactivatedAt: at, updatedAt: at })
        .where(
          and(
            eq(activations.id, input.activation),
            eq(activations.sellerId, ctx.auth.sellerId),
            eq(activations.kind, "machine"),
            isNull(activations.deactivatedAt),
          ),
        );
      if (!result.meta.changes) throw new Refusal("not_found", "No such active device", 404);
      return { deactivated: true };
    },
  }),
];
