import {
  accountOfCode,
  brandLogoPath,
  buyerStorefront,
  dashboardRegistry,
  endSession,
  exchangeUserCode,
  inputSchema,
  log,
  productLogoPath,
  publicBrand,
  purchaseAccountUrl,
  purchaseRegistry,
  Refusal,
  readBrandLogo,
  readProductLogo,
  renewalLinkTarget,
  runOp,
  sendUserSignIn,
  sha256Hex,
  signInCodeMs,
  signupRegistry,
  userAuth,
} from "@ownkey/core";
import { drizzle } from "drizzle-orm/d1";
import type { Context, Hono } from "hono";
import { mountBrowserSession } from "./browser-session";
import {
  type AppEnv,
  connectionIp,
  directUploadSigner,
  linkFailureReporter,
  mailOf,
  opContext,
  rateLimit,
  refusal,
  requireTrialRate,
  signupEnabled,
  verifyLinkRequest,
} from "./context";
import { downloadEddExporter, eddExporterPath } from "./edd-exporter";
import { downloadExport } from "./export-download";
import { mountRest } from "./rest";
import { siteIcon } from "./site-icon";
import { queryInput, uploadOf } from "./upload";

const cookieName = "ownkey_session";
const linkCookieName = "ownkey_link";
const maxJsonBytes = 1_000_000;
const hashedAsset = /^\/assets\/[^/]+-[\w-]{8}\.\w+$/;

function hostOf(origin: string): string {
  return new URL(origin).host;
}

function onApp(c: Context<AppEnv>): boolean {
  return new URL(c.req.url).host === hostOf(c.env.APP_ORIGIN);
}

function onApi(c: Context<AppEnv>): boolean {
  return new URL(c.req.url).host === hostOf(c.env.API_ORIGIN);
}

function json(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

function directUploadHost(env: AppEnv["Bindings"]) {
  const signer = directUploadSigner(env);
  return signer ? `https://${signer.account}.r2.cloudflarestorage.com` : null;
}

function sentryIngestOrigin(dsn: string): string | null {
  if (!dsn) return null;
  try {
    const url = new URL(dsn);
    return /^https:\/\/o[0-9]+\.ingest(?:\.[a-z]+)?\.sentry\.io$/.test(url.origin)
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

async function page(
  c: Context<AppEnv>,
  file: "/account.html" | "/dashboard.html",
  config: object,
  frameAncestors: string,
): Promise<Response> {
  const asset = await c.env.ASSETS.fetch(new URL(file, c.req.url));
  if (!asset.ok) return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
  const siteKey = c.env.TURNSTILE_SITE_KEY;
  const settings = siteKey ? { ...config, turnstile_site_key: siteKey } : config;
  const html = (await asset.text()).replace(
    "<!--ownkey-config-->",
    `<script id="ownkey-config" type="application/json">${json(settings)}</script>`,
  );
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        [
          "img-src 'self' https: data:",
          file === "/dashboard.html" && c.env.API_ORIGIN.startsWith("http:")
            ? c.env.API_ORIGIN
            : null,
        ]
          .filter(Boolean)
          .join(" "),
        [
          "connect-src",
          "'self'",
          sentryIngestOrigin(c.env.SENTRY_WEB_DSN),
          file === "/dashboard.html" ? directUploadHost(c.env) : null,
        ]
          .filter(Boolean)
          .join(" "),
        "base-uri 'none'",
        "form-action 'self'",
        `frame-ancestors ${frameAncestors}`,
      ].join("; "),
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
  });
}

function notFound(c: Context<AppEnv>) {
  return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
}

async function body(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  if (Number(c.req.header("content-length") ?? "0") > maxJsonBytes) {
    throw new Refusal("too_large", "The JSON body is over 1 MB", 413);
  }
  const text = await c.req.text();
  if (text.length > maxJsonBytes) throw new Refusal("too_large", "The JSON body is over 1 MB", 413);
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  throw new Refusal("invalid_json", "The body is not a JSON object", 400);
}

function cookieOf(c: Context<AppEnv>, wanted: string): string | null {
  const header = c.req.header("cookie") ?? "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === wanted) return rest.join("=");
  }
  return null;
}

const sessionCookie = (c: Context<AppEnv>) => cookieOf(c, cookieName);

function sameOrigin(c: Context<AppEnv>): boolean {
  return c.req.header("origin") === c.env.APP_ORIGIN;
}

function setSessionCookie(c: Context<AppEnv>, issued: { token: string; expiresAt: string }): void {
  const maxAge = Math.floor((Date.parse(issued.expiresAt) - Date.now()) / 1000);
  c.header(
    "Set-Cookie",
    `${cookieName}=${issued.token}; HttpOnly; Secure; SameSite=Lax; Path=/app; Max-Age=${maxAge}`,
  );
}

/** Marks the browser that asked for a link to this address, for as long as a link can live. */
async function setLinkCookie(c: Context<AppEnv>, email: string): Promise<void> {
  c.header(
    "Set-Cookie",
    `${linkCookieName}=${await sha256Hex(email)}; HttpOnly; Secure; SameSite=Lax; Path=/app; Max-Age=${signInCodeMs / 1000}`,
  );
}

/**
 * The account to name before a link signs this browser in, or null when it can go ahead: the
 * person confirmed, asked for the link here, or is already signed in with its address.
 */
async function accountToConfirm(
  c: Context<AppEnv>,
  input: Record<string, unknown>,
  signingUp: boolean,
) {
  if (input.confirmed === true || typeof input.code !== "string") return null;
  const account = await accountOfCode(c.env.DB, input.code, signingUp, new Date());
  if (account === null) return null;
  if (cookieOf(c, linkCookieName) === (await sha256Hex(account.email))) return null;
  const user = await userAuth({ d1: c.env.DB, now: () => new Date() }, sessionCookie(c));
  return user?.email === account.email ? null : account;
}

const publicAuth = { sellerId: "", scope: "public", apiKeyId: "" } as const;

const apiKeySessionFreshnessMs = 15 * 60 * 1000;

const dashboard = async (c: Context<AppEnv>) => {
  const enabled = signupEnabled(c.env);
  const path = c.req.path.replace(/\/$/, "");
  const signup = path === "/signup" || path === "/signup/confirm";
  if (signup && !enabled) return notFound(c);
  return page(
    c,
    "/dashboard.html",
    {
      api_origin: c.env.API_ORIGIN,
      signup_enabled: enabled,
      direct_upload_enabled: directUploadHost(c.env) !== null,
    },
    "'none'",
  );
};

export function mountWeb(app: Hono<AppEnv>): void {
  mountBrowserSession(app);
  app.get("/link-verification", (c) => {
    if (!c.env.TURNSTILE_SITE_KEY || (!onApp(c) && !onApi(c))) return notFound(c);
    // The form mounts Turnstile here, never in a document that can become a signed-in account.
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Robots-Tag", "noindex");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    );
    return c.html(
      '<!doctype html><title>Verification</title><body style="margin:0;overflow:hidden">',
    );
  });
  app.get("/embed.js", async (c) => {
    if (!onApi(c)) return notFound(c);
    const asset = await c.env.ASSETS.fetch(new URL("/embed.js", c.req.url));
    if (!asset.ok) return notFound(c);
    return new Response(asset.body, {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.get("/assets/*", async (c) => {
    const asset = await c.env.ASSETS.fetch(c.req.raw);
    // The build puts a hash of the content in these names. Flags and other copied files have none.
    if (asset.status !== 200 || !hashedAsset.test(c.req.path)) return asset;
    const response = new Response(asset.body, asset);
    response.headers.set("Cache-Control", "public, max-age=31536000, immutable");
    return response;
  });
  for (const [path, type] of [
    ["/sw.js", "text/javascript; charset=utf-8"],
    ["/theme.js", "text/javascript; charset=utf-8"],
    ["/manifest.webmanifest", "application/manifest+json"],
    ["/icons/icon-192.png", "image/png"],
    ["/icons/icon-512.png", "image/png"],
  ] as const) {
    app.get(path, async (c) => {
      if (!onApp(c)) return notFound(c);
      const asset = await c.env.ASSETS.fetch(new URL(path, c.req.url));
      if (!asset.ok) return notFound(c);
      return new Response(asset.body, {
        headers: {
          "Content-Type": type,
          "Cache-Control": path === "/sw.js" ? "no-cache" : "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
        },
      });
    });
  }
  app.get("/app/site-icon/:domain", async (c) => {
    if (!onApp(c) && !onApi(c)) return notFound(c);
    if (!(await rateLimit(c.env, "ip", `site-icon:${connectionIp(c) ?? "unknown"}`))) {
      return c.body(null, 429);
    }
    return siteIcon(c.req.param("domain"));
  });

  const logoRoutes = [
    [brandLogoPath, readBrandLogo],
    [productLogoPath, readProductLogo],
  ] as const;
  for (const [path, readLogo] of logoRoutes) {
    app.get(`${path}/:id/:version`, async (c) => {
      c.header("Cache-Control", "no-store");
      if (!onApi(c)) return notFound(c);
      const object = await readLogo(
        drizzle(c.env.DB),
        c.env.FILES,
        c.env.API_ORIGIN,
        c.req.param("id"),
        c.req.param("version"),
      );
      const type = object?.httpMetadata?.contentType;
      if (!object || (type !== "image/png" && type !== "image/jpeg" && type !== "image/webp")) {
        return notFound(c);
      }
      return c.body(object.body, 200, {
        "Content-Type": type,
        "Content-Length": String(object.size),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cross-Origin-Resource-Policy": "cross-origin",
      });
    });
  }

  app.get("/renew/:checkout", async (c) => {
    if (!onApi(c)) return notFound(c);
    const target = await renewalLinkTarget(opContext(c, publicAuth), c.req.param("checkout"));
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Robots-Tag", "noindex");
    return target === null ? notFound(c) : c.redirect(target);
  });
  app.get("/account/:brand", async (c) => {
    if (!onApi(c)) return notFound(c);
    const ctx = opContext(c, publicAuth);
    const brand = await publicBrand(ctx, c.req.param("brand"));
    if (brand === null) return notFound(c);
    const ancestors =
      c.req.query("device") === "1" || brand.embedOrigins.length === 0
        ? "'none'"
        : brand.embedOrigins.join(" ");
    const purchaseUrl = purchaseAccountUrl(brand);
    const storefront = buyerStorefront(brand);
    return page(
      c,
      "/account.html",
      {
        brand: {
          id: brand.id,
          slug: brand.slug,
          name: brand.name,
          logo_url: brand.logoUrl,
          colors: brand.colors ?? {},
        },
        embed_origins: brand.embedOrigins,
        ...(purchaseUrl === null
          ? {}
          : {
              purchase_account_url: purchaseUrl,
              buyer_account_url: storefront?.accountUrl ?? `${ctx.apiOrigin}/account/${brand.id}`,
            }),
        ...(storefront === null
          ? {}
          : {
              checkout_return_url: storefront.purchaseUrl,
              buyer_support_url: storefront.supportUrl,
            }),
        api_origin: c.env.API_ORIGIN,
      },
      ancestors,
    );
  });

  app.use("/app/account/:brand/:section{purchase|checkout}/*", async (c, next) => {
    if (!onApi(c)) return notFound(c);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  mountRest(app, purchaseRegistry, "public");
  mountRest(app, purchaseRegistry, "customer");

  for (const op of signupRegistry.values()) {
    app.post(op.http.path, async (c) => {
      c.header("Cache-Control", "no-store");
      if (!onApp(c) || !sameOrigin(c) || !signupEnabled(c.env)) return notFound(c);
      try {
        const { confirmed, ...input } = await body(c);
        const signingIn = op.name === "signup.createSession";
        const account = signingIn ? await accountToConfirm(c, { ...input, confirmed }, true) : null;
        if (account) {
          const ip = connectionIp(c) ?? "unknown";
          if (!(await rateLimit(c.env, "ip", `signup:${ip}`))) {
            throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
          }
          return c.json({ signed_in: false, ...account });
        }
        const result = await runOp(
          signupRegistry,
          {
            ...mailOf(c.env),
            auth: publicAuth,
            d1: c.env.DB,
            now: () => new Date(),
            waitUntil: (promise) => c.executionCtx.waitUntil(promise),
            clientIp: connectionIp(c),
            rateLimit: (bucket, key) => rateLimit(c.env, bucket, key),
            verifySignup: (email) => verifyLinkRequest(c, "seller_signup", email),
            reportLinkFailure: linkFailureReporter(c, "sign-up"),
            linkKey: c.env.CREDENTIALS_KEY ?? "",
          },
          op.name,
          input,
        );
        if (!result.ok) return refusal(c, result.error);
        if (signingIn) {
          setSessionCookie(c, result.data as { token: string; expiresAt: string });
          return c.json({ signed_in: true });
        }
        await setLinkCookie(c, String(input.email).trim().toLowerCase());
        return c.json(result.data as object);
      } catch (error) {
        if (error instanceof Refusal) return refusal(c, error);
        throw error;
      }
    });
  }

  app.get("/embed-test/:brand", async (c) => {
    if (!onApp(c) || c.env.ENVIRONMENT !== "staging") return notFound(c);
    const brand = c.req.param("brand").replace(/[^a-z0-9-]/g, "");
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Embed test</title></head><body style="margin:0;font-family:system-ui,sans-serif;background:#fafafa"><main style="max-width:880px;margin:0 auto;padding:32px 16px"><h1 style="font-size:20px">Brand site: account</h1><ownkey-account></ownkey-account></main><script src="${c.env.API_ORIGIN}/embed.js" data-brand="${brand}"></script></body></html>`;
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `default-src 'self'; script-src ${c.env.API_ORIGIN}; style-src 'unsafe-inline'; frame-src ${c.env.API_ORIGIN}; frame-ancestors 'none'`,
      },
    });
  });

  app.post("/app/sign-in", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!onApp(c) || !sameOrigin(c)) return notFound(c);
    try {
      const input = await body(c);
      const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
      if (!/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email)) {
        throw new Refusal("invalid_input", "email: an email address", 400);
      }
      const ctx = opContext(c, publicAuth);
      if (
        !(await ctx.rateLimit("ip", ctx.clientIp ?? "unknown")) ||
        !(await ctx.rateLimit("key", `user-signin:${email}`))
      ) {
        throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
      }
      await verifyLinkRequest(c, "seller_signin", email);
      ctx.waitUntil(
        sendUserSignIn(ctx, email).catch((error: unknown) => {
          ctx.reportLinkFailure?.(error, "prepare");
          log("error", "dashboard sign-in link failed", { error });
        }),
      );
      await setLinkCookie(c, email);
      return c.json({ sent: true });
    } catch (error) {
      if (error instanceof Refusal) return refusal(c, error);
      throw error;
    }
  });

  app.post("/app/session", async (c) => {
    if (!onApp(c) || !sameOrigin(c)) return notFound(c);
    try {
      const input = await body(c);
      const code = typeof input.code === "string" ? input.code : "";
      const ctx = opContext(c, publicAuth);
      if (!(await ctx.rateLimit("ip", ctx.clientIp ?? "unknown"))) {
        throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
      }
      const account = await accountToConfirm(c, input, false);
      if (account) return c.json({ signed_in: false, ...account });
      const issued = await exchangeUserCode(ctx, code);
      if (issued === null) {
        throw new Refusal(
          "invalid_code",
          "This sign-in link is used or expired; ask for a new one",
          401,
        );
      }
      setSessionCookie(c, issued);
      return c.json({ signed_in: true });
    } catch (error) {
      if (error instanceof Refusal) return refusal(c, error);
      throw error;
    }
  });

  app.delete("/app/session", async (c) => {
    if (!onApp(c) || !sameOrigin(c)) return notFound(c);
    const token = sessionCookie(c);
    if (token) await endSession(c.env.DB, token, new Date());
    c.header("Set-Cookie", `${cookieName}=; HttpOnly; Secure; SameSite=Lax; Path=/app; Max-Age=0`);
    return c.json({ signed_in: false });
  });

  app.get("/app/me", async (c) => {
    if (!onApp(c)) return notFound(c);
    const user = await userAuth({ d1: c.env.DB, now: () => new Date() }, sessionCookie(c));
    if (user === null) return c.json({ error: { code: "signed_out", message: "Sign in" } }, 401);
    c.header("Cache-Control", "no-store");
    return c.json({
      email: user.email,
      role: user.role,
      seller_id: user.auth.sellerId,
      seller_name: user.sellerName,
    });
  });

  app.on(["GET", "HEAD"], "/app/exports/:id/:format", async (c) => {
    if (!onApp(c)) return notFound(c);
    const user = await userAuth({ d1: c.env.DB, now: () => new Date() }, sessionCookie(c));
    return downloadExport(c, user?.auth ?? null, c.req.param("id"), c.req.param("format"));
  });

  app.on(["GET", "HEAD"], eddExporterPath, async (c) => {
    if (!onApp(c)) return notFound(c);
    const user = await userAuth({ d1: c.env.DB, now: () => new Date() }, sessionCookie(c));
    return downloadEddExporter(c, user?.auth ?? null);
  });

  app.post("/app/ops/:name", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!onApp(c) || !sameOrigin(c)) return notFound(c);
    try {
      const name = c.req.param("name");
      const creatingKey = name === "apiKeys.create";
      const keyInput = creatingKey ? await body(c) : null;
      const user = await userAuth({ d1: c.env.DB, now: () => new Date() }, sessionCookie(c));
      if (user === null) return c.json({ error: { code: "signed_out", message: "Sign in" } }, 401);
      // Plan and usage counts apart, so a seller over the limit can still pay to lift it.
      const paying = name.startsWith("hostedBilling.") || name === "releases.storageUsage";
      const { sellerId } = user.auth;
      await requireTrialRate(c.env, sellerId, paying ? `plan:${sellerId}` : sellerId);
      const op = dashboardRegistry.get(name);
      if (!op || op.scope === "customer" || op.scope === "public" || op.upload) {
        throw new Refusal("unknown_op", `No operation "${name}" for the dashboard`, 404);
      }
      if (creatingKey && user.auth.scope === "admin") {
        const age = Date.now() - Date.parse(user.sessionCreatedAt);
        if (!(age >= 0 && age < apiKeySessionFreshnessMs)) {
          throw new Refusal("fresh_session_required", "Sign in again to create an API key.", 403);
        }
      }
      const result = await runOp(
        dashboardRegistry,
        opContext(c, user.auth),
        name,
        keyInput ?? (await body(c)),
      );
      if (!result.ok) return refusal(c, result.error);
      return c.json(result.data as object);
    } catch (error) {
      if (error instanceof Refusal) return refusal(c, error);
      throw error;
    }
  });

  app.post("/app/uploads/:name", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!onApp(c) || !sameOrigin(c)) return notFound(c);
    try {
      const user = await userAuth({ d1: c.env.DB, now: () => new Date() }, sessionCookie(c));
      if (user === null) return c.json({ error: { code: "signed_out", message: "Sign in" } }, 401);
      await requireTrialRate(c.env, user.auth.sellerId);
      const name = c.req.param("name");
      const op = dashboardRegistry.get(name);
      if (op?.upload !== true || op.scope === "customer" || op.scope === "public") {
        throw new Refusal("unknown_op", `No operation "${name}" for the dashboard`, 404);
      }
      if (op.scope === "admin" && user.auth.scope !== "admin") {
        throw new Refusal("forbidden", `"${name}" needs an admin session`, 403);
      }
      const mediaType = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (mediaType !== "application/octet-stream") {
        return c.json(
          {
            error: {
              code: "unsupported_media_type",
              message: "Send the file as application/octet-stream",
            },
          },
          415,
        );
      }
      const upload = uploadOf(c);
      const result = await runOp(
        dashboardRegistry,
        opContext(c, user.auth),
        name,
        queryInput(inputSchema(op), new URL(c.req.url)),
        upload,
      );
      if (!result.ok) return refusal(c, result.error);
      return c.json(result.data as object);
    } catch (error) {
      if (error instanceof Refusal) return refusal(c, error);
      throw error;
    }
  });
}

export function mountDashboardPages(app: Hono<AppEnv>): void {
  app.get("*", (c, next) => {
    const path = c.req.path;
    if (
      !onApp(c) ||
      path.startsWith("/app/") ||
      path.startsWith("/assets/") ||
      path.startsWith("/embed-test/") ||
      /[^/]+\.[^/.]+\/?$/.test(path)
    ) {
      return next();
    }
    return dashboard(c);
  });
}
