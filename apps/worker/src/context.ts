import {
  type Auth,
  authenticate,
  bearerKey,
  hashApiKey,
  isCredentialsKey,
  keyModeFor,
  log,
  type MailMessage,
  type OpContext,
  Refusal,
  type SignupContext,
} from "@ownkey/core";
import { drizzle } from "drizzle-orm/d1";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";

export type WorkerBindings = Env & {
  TRUSTED_PROXY_KEY_SHA256?: string;
  EDD_LEGACY_PROXY_KEY_SHA256?: string;
  EDD_LEGACY_ENABLED?: string;
  BRAND_EMAIL_SENDERS?: string;
  R2_DIRECT_UPLOAD_SIGNER?: string;
  VAPID_PRIVATE_KEY?: string;
};

export type AppEnv = {
  Bindings: WorkerBindings;
  Variables: { auth: Auth };
};

export function signupEnabled(env: Env): boolean {
  return env.SELLER_SIGNUP_ENABLED === "true";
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
    mailer: env.EMAIL,
    mailQueue: env.EMAIL_QUEUE as Queue<MailMessage>,
    emailFrom: env.EMAIL_FROM === "" ? null : env.EMAIL_FROM,
    brandEmailFrom: (sellerId: string, brandId: string) =>
      configuredBrandSender(env.BRAND_EMAIL_SENDERS, sellerId, brandId),
    appOrigin: env.APP_ORIGIN,
  };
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
    keyMode: keyModeFor(c.env.ENVIRONMENT),
    now: () => new Date(),
    fetch: (input, init) => fetch(input, init),
    cache: typeof caches === "undefined" ? null : caches.default,
    waitUntil: (promise) => c.executionCtx.waitUntil(promise),
    events: c.env.EVENTS,
    clientIp: c.req.header("cf-connecting-ip") ?? null,
    rateLimit: (bucket, key) => rateLimit(c.env, bucket, key),
    ...mailOf(c.env),
    vapidPrivateKey: c.env.VAPID_PRIVATE_KEY,
  };
}

export async function rateLimit(
  env: Env,
  bucket:
    | Parameters<OpContext["rateLimit"]>[0]
    | Parameters<SignupContext["rateLimit"]>[0]
    | "download",
  key: string,
  background = false,
): Promise<boolean> {
  const limiter = {
    download: env.DOWNLOAD_LIMIT,
    ip: env.PUBLIC_IP_LIMIT,
    key: env.PUBLIC_KEY_LIMIT,
    proxy: env.PUBLIC_PROXY_LIMIT,
    "signup-ip": env.SIGNUP_IP_LIMIT,
    "signup-email": env.SIGNUP_EMAIL_LIMIT,
  }[bucket];
  if (!limiter) throw new Refusal("misconfigured", "Rate limiting is unavailable", 500);
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${background ? "background:" : ""}${bucket}:${key}`),
    ),
  );
  const id = [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (await limiter.limit({ key: id })).success;
}

export function refusal(c: Context, error: Refusal) {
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

export function connectionIp(c: Context<AppEnv>): string | null {
  const ip = c.req.header("cf-connecting-ip");
  return ip === undefined ? null : (canonicalIp(ip) ?? ip);
}

function forwardedIp(c: Context<AppEnv>): string | null {
  const ip = c.req.header("x-ownkey-client-ip");
  return ip === undefined ? null : canonicalIp(ip);
}

async function requireRateLimit(
  c: Context<AppEnv>,
  bucket: "ip" | "proxy",
  key: string,
  background = false,
) {
  if (!(await rateLimit(c.env, bucket, key, background))) {
    throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
  }
}

async function registeredProxyHash(
  c: Context<AppEnv>,
  key: string,
  eddHash?: string,
): Promise<string | null> {
  const sharedHash = c.env.TRUSTED_PROXY_KEY_SHA256;
  if (!sharedHash && !eddHash) return null;
  const hash = await hashApiKey(key);
  return hash === sharedHash || hash === eddHash ? hash : null;
}

export function publicOpContext(
  c: Context<AppEnv>,
  allowBackground = false,
  allowProxyIdentity = false,
): OpContext & { proxySellerId: () => Promise<string | null> } {
  const ctx = opContext(c, { sellerId: "", scope: "public", apiKeyId: "" });
  const background = allowBackground && c.req.header("x-ownkey-traffic") === "background";
  const resolveAdmission = async () => {
    const direct = { ip: connectionIp(c), background: false, proxySellerId: null };
    const ip = forwardedIp(c);
    const key = bearerKey(c.req.header("authorization"));
    const identifyProxy = allowProxyIdentity && c.req.header("origin") === undefined;
    if (key === null || (ip === null && !background && !identifyProxy)) return direct;
    const hash = await registeredProxyHash(c, key);
    if (hash === null) return direct;
    if (!background) await requireRateLimit(c, "proxy", hash);
    try {
      const { auth, touch } = await authenticate(ctx.db, key, ctx.keyMode, ctx.now());
      if (auth.scope !== "proxy") return direct;
      if (background) await requireRateLimit(c, "proxy", hash, true);
      touchKey(c, touch);
      return {
        ip: ip ?? direct.ip,
        background,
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
    publicClientIp: async () => (await admit()).ip,
    proxySellerId: async () => (await admit()).proxySellerId,
    rateLimit: background
      ? async (bucket, key) => rateLimit(c.env, bucket, key, (await admit()).background)
      : ctx.rateLimit,
  };
}

export const secretKeyAuth =
  (proxy?: "shared" | "eddLegacy" | "background"): MiddlewareHandler<AppEnv> =>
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
      const eddHash = proxy === "eddLegacy" ? c.env.EDD_LEGACY_PROXY_KEY_SHA256 : undefined;
      const background = proxy === "background";
      const hash = proxy && key !== null ? await registeredProxyHash(c, key, eddHash) : null;
      if (hash !== null && !background) await requireRateLimit(c, "proxy", hash);
      const { auth, touch } = await authenticate(
        drizzle(c.env.DB),
        key,
        keyModeFor(c.env.ENVIRONMENT),
        new Date(),
      );
      if (auth.scope === "proxy") {
        if (hash === null) throw new Refusal("forbidden", "This endpoint needs a seller key", 403);
        c.header("Cache-Control", "no-store");
        if (background) await requireRateLimit(c, "proxy", hash, true);
        await requireRateLimit(c, "ip", forwardedIp(c) ?? connectionIp(c) ?? "unknown", background);
      } else if (proxy === "eddLegacy") {
        throw new Refusal("forbidden", "This endpoint needs the registered proxy", 403);
      }
      touchKey(c, touch);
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
