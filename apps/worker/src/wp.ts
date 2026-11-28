import {
  activate,
  admit,
  deactivate,
  findActivation,
  type LicenseForProduct,
  mayDownload,
  Refusal,
  resolve,
  stateOf,
  updateInfo,
} from "@ownkey/core";
import type { Context } from "hono";
import { type AppEnv, publicOpContext } from "./context";

// plugins-api sends an empty key or a UUID v4 to Lemon Squeezy and anything else to EDD, and
// each answers in its own words, so the answer follows the key's shape.
type Dialect = "lemonsqueezy" | "edd";

const uuidV4 = /^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/i;
const maxBodyBytes = 16_384;

const messages = {
  lemonsqueezy: {
    keyRequired: "The license key field is required.",
    urlRequired: "The instance name field is required.",
    notFound: "license_key not found.",
    wrongProduct: "This license key is for a different product.",
    disabled: "This license key is disabled.",
    expired: "This license key is expired.",
    limit: "This license key has reached the activation limit.",
    invalidForUpdate: "Invalid license_key",
  },
  edd: {
    urlRequired: "URL not provided",
    notFound: "License doesn't exist",
    disabled: "License key revoked",
    expired: "License has expired",
    limit: "No activations left",
  },
} as const;

interface WpRequest {
  license: string;
  url: string;
  instanceId: string;
  version: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function body(c: Context<AppEnv>): Promise<WpRequest | null> {
  const raw = await c.req.text();
  if (raw.length > maxBodyBytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const b = parsed as Record<string, unknown>;
  return {
    license: text(b.license),
    url: text(b.url),
    instanceId: text(b.instance_id),
    version: text(b.version),
  };
}

function dialectOf(license: string): Dialect {
  return license === "" || uuidV4.test(license) ? "lemonsqueezy" : "edd";
}

function fail(c: Context<AppEnv>, error: string, status: 400 | 429 = 400) {
  return c.json({ success: false, error }, status);
}

function refusedFor(dialect: Dialect, license: LicenseForProduct, now: Date): string | null {
  const state = stateOf(license, now);
  if (state === "disabled") return messages[dialect].disabled;
  if (!mayDownload(license, now)) return messages[dialect].expired;
  return null;
}

export async function wordpress(c: Context<AppEnv>) {
  const action = c.req.param("action");
  if (action !== "activate" && action !== "deactivate" && action !== "update") {
    return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
  }
  const request = await body(c);
  if (request === null) return fail(c, "The body must be a JSON object");
  const lemonKey = uuidV4.test(request.license);
  const ctx = publicOpContext(c, action === "update", lemonKey);
  const dialect = dialectOf(request.license);
  const now = ctx.now();
  try {
    await admit(ctx, request.license);
  } catch (error) {
    if (error instanceof Refusal && error.status === 429) return fail(c, error.message, 429);
    throw error;
  }
  const { product, license } = await resolve(ctx, c.req.param("product_id") ?? "", request.license);

  const sellerId = await ctx.proxySellerId();
  const proxiedLemon = license?.source === "lemonsqueezy" && license.sellerId === sellerId;
  if (action !== "deactivate" && lemonKey && license === null && product !== null) {
    if (
      sellerId === product.sellerId &&
      (await ctx.d1
        .prepare(
          `SELECT 1 FROM licenses l
         WHERE l.seller_id = ? AND l.key_normalized = upper(?) AND l.source = 'lemonsqueezy'
           AND NOT EXISTS (SELECT 1 FROM plan_grants g WHERE g.plan_id = l.plan_id AND g.product_id = ?)`,
        )
        .bind(sellerId, request.license, product.id)
        .first())
    ) {
      return fail(c, messages.lemonsqueezy.wrongProduct);
    }
  }

  if (action === "update") {
    if (dialect === "lemonsqueezy" && request.license !== "") {
      if (license === null || refusedFor(dialect, license, now) !== null) {
        return fail(c, messages.lemonsqueezy.invalidForUpdate);
      }
    }
    // EDD answers check_license with site_inactive for a site the key is not active on, and
    // plugins-api then sends no link.
    const siteActive =
      dialect === "lemonsqueezy" ||
      (license !== null &&
        product !== null &&
        request.url !== "" &&
        (await findActivation(ctx.d1, license, product.id, { siteUrl: request.url })) !== null);
    const info =
      product === null
        ? { version: null, downloadLink: null }
        : await updateInfo(ctx, product, siteActive ? license : null, now);
    return c.json({
      success: true,
      name: product?.name ?? "",
      version: info.version ?? request.version,
      download_link: info.downloadLink ?? "",
    });
  }

  if (dialect === "lemonsqueezy" && request.license === "") {
    return fail(c, messages.lemonsqueezy.keyRequired);
  }

  if (action === "deactivate") {
    if (license === null || product === null) {
      return dialect === "edd" ? c.json({ success: true }) : fail(c, messages[dialect].notFound);
    }
    const target =
      dialect === "lemonsqueezy" && request.instanceId !== ""
        ? { instanceId: request.instanceId }
        : { siteUrl: request.url };
    const deactivated =
      ("instanceId" in target || target.siteUrl !== "") &&
      (await deactivate(ctx.d1, license, product.id, target, now));
    return c.json(proxiedLemon ? { success: true, deactivated } : { success: true });
  }

  if (license === null || product === null) return fail(c, messages[dialect].notFound);
  if (request.url === "") return fail(c, messages[dialect].urlRequired);
  const refused = refusedFor(dialect, license, now);
  if (refused !== null) return fail(c, refused);
  const result = await activate(ctx.d1, license, product.id, request.url, null, now);
  if (!result.ok) {
    if (result.reason === "invalid_url") return fail(c, messages[dialect].urlRequired);
    if (result.reason === "limit") return fail(c, messages[dialect].limit);
    return fail(c, messages[dialect][result.reason]);
  }
  if (dialect === "edd") return c.json({ success: true });
  const supplied =
    proxiedLemon && request.instanceId !== ""
      ? await findActivation(ctx.d1, license, product.id, { instanceId: request.instanceId })
      : null;
  return c.json({
    success: true,
    instance_id:
      supplied?.site_url === result.activation.siteUrl
        ? supplied.instance_id
        : result.activation.instanceId,
  });
}
