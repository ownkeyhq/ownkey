import {
  type Auth,
  authenticate,
  bearerKey,
  hashApiKey,
  hostedPolarConfig,
  isCredentialsKey,
  isOnTrial,
  keyModeFor,
  log,
  type MailMessage,
  type OpContext,
  Refusal,
  type SignupContext,
  trialRequestRefusal,
} from "@ownkey/core";
import { httpHandler, type LinkOperation } from "@ownkey/core/telemetry";
import { captureException } from "@sentry/cloudflare";
import { drizzle } from "drizzle-orm/d1";
import type { Context, MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { z } from "zod";
import { emailQuota } from "./email-budget";

export type WorkerBindings = Env & {
  EMAIL?: SendEmail;
  TURNSTILE_SECRET?: string;
  TRUSTED_PROXY_KEY_SHA256?: string;
  TRUSTED_SECONDARY_PROXY_KEY_SHA256?: string;
  EDD_LEGACY_PROXY_KEY_SHA256?: string;
  EDD_LEGACY_ENABLED?: string;
  BRAND_EMAIL_SENDERS?: string;
  R2_DIRECT_UPLOAD_SIGNER?: string;
  VAPID_PRIVATE_KEY?: string;
  OFFLINE_SIGNING_KEY?: string;
  HOSTED_POLAR_CATALOG?: string;
  HOSTED_POLAR_TOKEN?: string;
  HOSTED_POLAR_WEBHOOK_SECRET?: string;
};

export type AppEnv = {
  Bindings: WorkerBindings;
  Variables: { auth: Auth };
};

export function signupEnabled(env: Env): boolean {
  return env.SELLER_SIGNUP_ENABLED === "true";
}

export function sandboxProvidersOnly(env: Env): boolean {
  return env.ENVIRONMENT === "staging" && env.PROVIDER_CONNECTION_MODE !== "all";
}

export function hostedPolarOf(env: WorkerBindings) {
  return hostedPolarConfig(
    env.HOSTED_POLAR_CATALOG,
    env.HOSTED_POLAR_TOKEN,
    env.HOSTED_POLAR_WEBHOOK_SECRET,
    env.ENVIRONMENT === "production" ? "live" : "sandbox",
  );
}

export function secretsOf(env: Env): OpContext["secrets"] {
  const credentialsKey = env.CREDENTIALS_KEY ?? "";
  const downloadHmacKey = env.DOWNLOAD_HMAC_KEY ?? "";
  if (!isCredentialsKey(credentialsKey) || downloadHmacKey.length < 32) {
    throw new Refusal("misconfigured", "The server is missing a required secret", 500);
  }
  return { credentialsKey, downloadHmacKey };
}

const brandSenders = z.record(
  z.string().regex(/^sel_[0-9a-z]{1,40}\/brd_[0-9a-z]{1,40}$/),
  z.email().max(254),
);

function configuredBrandSender(raw: string | undefined, sellerId: string, brandId: string) {
  if (!raw) return null;
  try {
    return brandSenders.parse(JSON.parse(raw))[`${sellerId}/${brandId}`] ?? null;
  } catch {
    log("warn", "brand email senders setting is invalid");
    return null;
  }
}

export function mailOf(env: WorkerBindings) {
  return {
    mailer: env.EMAIL ?? null,
    reserveEmail: async (source) => emailQuota(env).reserve(source),
    mailQueue: env.EMAIL_QUEUE as Queue<MailMessage>,
    emailFrom: env.EMAIL_FROM === "" ? null : env.EMAIL_FROM,
    brandEmailFrom: (sellerId: string, brandId: string) =>
      configuredBrandSender(env.BRAND_EMAIL_SENDERS, sellerId, brandId),
    appOrigin: env.APP_ORIGIN,
  } satisfies Partial<OpContext>;
}

const uploadSigner = z.object({
  account: z.string().regex(/^[a-f0-9]{32}$/),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  accessKeyId: z.string().regex(/^[a-f0-9]{32}$/),
  secretAccessKey: z.string().regex(/^[a-f0-9]{64}$/),
});

export function directUploadSigner(env: WorkerBindings) {
  try {
    return uploadSigner.safeParse(JSON.parse(env.R2_DIRECT_UPLOAD_SIGNER ?? "null")).data;
  } catch {
    return undefined;
  }
}

export function linkFailureReporter(c: Context<AppEnv>, operation: LinkOperation) {
  const handler = httpHandler(routePath(c));
  const report: NonNullable<OpContext["reportLinkFailure"]> = (error, stage) => {
    captureException(error, { tags: { handler, operation, stage } });
  };
  return report;
}

export function opContext(c: Context<AppEnv>, auth: Auth): OpContext {
  const directUpload = directUploadSigner(c.env);
  return {
    db: drizzle(c.env.DB),
    ...(directUpload ? { directUpload } : {}),
    d1: c.env.DB,
    files: c.env.FILES,
    auth,
    secrets: secretsOf(c.env),
    apiOrigin: c.env.API_ORIGIN,
    eddLegacyEnabled: c.env.EDD_LEGACY_ENABLED === "true",
    includeKeyVisibility:
      c.req.path.startsWith("/app/ops/") || c.req.header("X-Ownkey-Key-Visibility") === "1",
    keyMode: keyModeFor(c.env.ENVIRONMENT),
    ...(sandboxProvidersOnly(c.env) ? { providerMode: "sandbox" } : {}),
    now: () => new Date(),
    fetch: (input, init) => fetch(input, init),
    cache: typeof caches === "undefined" ? null : caches.default,
    waitUntil: (promise) => c.executionCtx.waitUntil(promise),
    events: c.env.EVENTS,
    clientIp: connectionIp(c),
    rateLimit: (bucket, key) => rateLimit(c.env, bucket, key),
    verifyBuyerSignIn: (email) => verifyLinkRequest(c, "buyer_signin", email),
    reportLinkFailure: linkFailureReporter(c, "sign-in"),
    ...mailOf(c.env),
    vapidPrivateKey: c.env.VAPID_PRIVATE_KEY,
    offlineSigningKey: c.env.OFFLINE_SIGNING_KEY,
    hostedPolar: hostedPolarOf(c.env),
    hostedCheckoutEnabled: signupEnabled(c.env),
  };
}

export async function rateLimit(
  env: Env,
  bucket:
    | Parameters<OpContext["rateLimit"]>[0]
    | Parameters<SignupContext["rateLimit"]>[0]
    | "sign-in-repeat"
    | "download"
    | "trial",
  key: string,
): Promise<boolean> {
  const limiter = {
    download: env.DOWNLOAD_LIMIT,
    ip: env.PUBLIC_IP_LIMIT,
    key: env.PUBLIC_KEY_LIMIT,
    proxy: env.PUBLIC_PROXY_LIMIT,
    "signup-ip": env.SIGNUP_IP_LIMIT,
    "signup-email": env.SIGNUP_EMAIL_LIMIT,
    "sign-in-repeat": env.SIGN_IN_REPEAT_LIMIT,
    trial: env.TRIAL_SELLER_LIMIT,
  }[bucket];
  if (!limiter) throw new Refusal("misconfigured", "Rate limiting is unavailable", 500);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${bucket}:${key}`)),
  );
  const id = [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (await limiter.limit({ key: id })).success;
}

/** Counts a seller's own request. Only a seller over the limit costs a read of its plan. */
export async function overTrialRate(
  env: Env,
  sellerId: string,
  countedAs = sellerId,
): Promise<Refusal | null> {
  if (await rateLimit(env, "trial", countedAs)) return null;
  return (await isOnTrial(env.DB, sellerId)) ? trialRequestRefusal() : null;
}

export async function requireTrialRate(env: Env, sellerId: string, countedAs?: string) {
  const refused = await overTrialRate(env, sellerId, countedAs);
  if (refused) throw refused;
}

export async function verifyLinkRequest(
  c: Context<AppEnv>,
  action: "seller_signup" | "seller_signin" | "buyer_signin",
  email: string,
) {
  if (!c.env.TURNSTILE_SITE_KEY) return;
  if (action !== "seller_signup") {
    if (await rateLimit(c.env, "sign-in-repeat", `${action}:${email}`)) return;
    // Server clients cannot solve a browser challenge. Omitting Origin is not a bypass.
    if (action === "buyer_signin" && c.req.header("Origin") !== c.env.API_ORIGIN) {
      throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
    }
  }
  const token = c.req.header("X-Ownkey-Turnstile");
  if (!token) {
    throw new Refusal("verification_required", "Verify your request and try again.", 403);
  }
  const secret = c.env.TURNSTILE_SECRET;
  if (!secret) throw new Refusal("misconfigured", "Verification is unavailable", 503);
  const origin = action === "buyer_signin" ? c.env.API_ORIGIN : c.env.APP_ORIGIN;
  if (token.length <= 2048) {
    const ip = c.req.header("cf-connecting-ip");
    try {
      const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        body: new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) }),
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const result = await response.json<{
          success: boolean;
          action: string;
          hostname: string;
        }>();
        if (
          result.success === true &&
          result.action === action &&
          result.hostname === new URL(origin).hostname
        )
          return;
      }
    } catch {
      // Do not log Siteverify requests or forward provider errors to the browser.
    }
  }
  throw new Refusal("verification_failed", "Verification failed. Please try again.", 403);
}

const expectedRefusals = new Set([
  "direct_upload_unavailable",
  "push_unavailable",
  "release_uploads_paused",
]);

export function reportRefusal(error: Refusal, handler: string) {
  if (error.status !== 500 && error.status !== 503) return;
  if (expectedRefusals.has(error.code) && error.cause === undefined) return;
  captureException(error, { tags: { handler, refusal: error.code } });
}

export function refusal(c: Context, error: Refusal) {
  reportRefusal(error, httpHandler(routePath(c)));
  return c.json({ error: { code: error.code, message: error.message } }, error.status);
}

function touchKey(c: Context<AppEnv>, touch: Promise<unknown> | null) {
  if (touch) {
    c.executionCtx.waitUntil(
      Promise.resolve(touch).catch((error: unknown) =>
        log("warn", "api key last_used_at update failed", { error }),
      ),
    );
  }
}

function canonicalIp(address: string): string | null {
  if (address.length > 45 || !/^[0-9a-f:.]+$/i.test(address)) return null;
  const ipv6 = address.includes(":");
  if (!ipv6 && !/^\d+\.\d+\.\d+\.\d+$/.test(address)) return null;
  const host = URL.parse(ipv6 ? `http://[${address}]` : `http://${address}`)?.hostname;
  if (!host) return null;
  if (!ipv6) return host === address ? host : null;
  const canonical = host.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1] ?? "", 16);
  const low = Number.parseInt(mapped[2] ?? "", 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/** One client usually has a whole IPv6 /64, so its addresses share a rate limit. */
function limitedAs(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head = [], tail = []] = ip.split("::").map((part) => part.split(":").filter(Boolean));
  const zeros = Array(Math.max(0, 8 - head.length - tail.length)).fill("0");
  return `${[...head, ...zeros, ...tail].slice(0, 4).join(":")}::/64`;
}

/** The connecting client for rate limits. */
export function connectionIp(c: Context<AppEnv>): string | null {
  const ip = c.req.header("cf-connecting-ip");
  return ip === undefined ? null : limitedAs(canonicalIp(ip) ?? ip);
}

function forwardedIp(c: Context<AppEnv>): string | null {
  const ip = canonicalIp(c.req.header("x-ownkey-client-ip") ?? "");
  return ip === null ? null : limitedAs(ip);
}

async function requireRateLimit(c: Context<AppEnv>, bucket: "ip" | "proxy", key: string) {
  if (!(await rateLimit(c.env, bucket, key))) {
    throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
  }
}

async function registeredProxyHash(
  c: Context<AppEnv>,
  key: string,
  proxy: "shared" | "eddLegacy" = "shared",
): Promise<string | null> {
  const sharedHash = c.env.TRUSTED_PROXY_KEY_SHA256;
  const alternateHash =
    proxy === "eddLegacy"
      ? c.env.EDD_LEGACY_PROXY_KEY_SHA256
      : c.env.TRUSTED_SECONDARY_PROXY_KEY_SHA256;
  if (!sharedHash && !alternateHash) return null;
  const hash = await hashApiKey(key);
  return hash === sharedHash || hash === alternateHash ? hash : null;
}

export function publicOpContext(c: Context<AppEnv>, allowProxyIdentity = false): OpContext {
  const ctx = opContext(c, { sellerId: "", scope: "public", apiKeyId: "" });
  let counted: string | null = null;
  const resolveAdmission = async () => {
    const direct = { ip: connectionIp(c), proxySellerId: null };
    const ip = forwardedIp(c);
    const key = bearerKey(c.req.header("authorization"));
    const identifyProxy = allowProxyIdentity && c.req.header("origin") === undefined;
    if (key === null || (ip === null && !identifyProxy)) return direct;
    const hash = await registeredProxyHash(c, key);
    if (hash === null) return direct;
    // One client must not use up the limit that everyone behind the proxy shares.
    const client = ip ?? direct.ip ?? "unknown";
    await requireRateLimit(c, "ip", client);
    counted = client;
    await requireRateLimit(c, "proxy", hash);
    try {
      const { auth, touch } = await authenticate(ctx.db, key, ctx.keyMode, ctx.now());
      if (auth.scope !== "proxy") return direct;
      touchKey(c, touch);
      return {
        ip: ip ?? direct.ip,
        proxySellerId: identifyProxy ? auth.sellerId : null,
      };
    } catch (error) {
      if (error instanceof Refusal && error.status === 401) return direct;
      throw error;
    }
  };
  let admission: ReturnType<typeof resolveAdmission> | undefined;
  const admit = () => (admission ??= resolveAdmission());
  return {
    ...ctx,
    rateLimit: async (bucket, key) =>
      (bucket === "ip" && key === counted) || (await ctx.rateLimit(bucket, key)),
    publicClientIp: async () => (await admit()).ip,
    ...(allowProxyIdentity ? { proxySellerId: async () => (await admit()).proxySellerId } : {}),
  };
}

export const secretKeyAuth =
  (proxy?: "shared" | "eddLegacy"): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    try {
      if (c.req.header("origin") !== undefined) {
        throw new Refusal(
          "browser_request",
          "Secret keys belong on a server; this endpoint does not answer browsers",
          403,
        );
      }
      secretsOf(c.env);
      const key = bearerKey(c.req.header("authorization"));
      const hash = proxy && key !== null ? await registeredProxyHash(c, key, proxy) : null;
      if (hash !== null) {
        await requireRateLimit(c, "ip", forwardedIp(c) ?? connectionIp(c) ?? "unknown");
        await requireRateLimit(c, "proxy", hash);
      }
      const { auth, touch } = await authenticate(
        drizzle(c.env.DB),
        key,
        keyModeFor(c.env.ENVIRONMENT),
        new Date(),
      );
      if (auth.scope === "proxy") {
        if (hash === null) throw new Refusal("forbidden", "This endpoint needs a seller key", 403);
        c.header("Cache-Control", "no-store");
      } else if (proxy === "eddLegacy") {
        throw new Refusal("forbidden", "This endpoint needs the registered proxy", 403);
      }
      if (auth.scope === "automation_read" || auth.scope === "automation_write") {
        if (!c.req.path.startsWith("/v1/automation/")) {
          throw new Refusal("forbidden", "This key only permits automation operations", 403);
        }
        c.header("Cache-Control", "no-store");
      }
      if (auth.scope !== "proxy") await requireTrialRate(c.env, auth.sellerId);
      if (c.req.path !== "/v1/automation/connection") touchKey(c, touch);
      c.set("auth", auth);
    } catch (error) {
      if (error instanceof Refusal) {
        if (error.status === 500) log("error", "refused a request", { code: error.code });
        return refusal(c, error);
      }
      throw error;
    }
    await next();
  };
