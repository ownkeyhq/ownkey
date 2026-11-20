import {
  type Auth,
  authenticate,
  bearerKey,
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

export type AppEnv = { Bindings: Env; Variables: { auth: Auth } };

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

export function mailOf(env: Env) {
  return {
    mailer: env.EMAIL,
    mailQueue: env.EMAIL_QUEUE as Queue<MailMessage>,
    emailFrom: env.EMAIL_FROM === "" ? null : env.EMAIL_FROM,
    appOrigin: env.APP_ORIGIN,
  };
}

export function opContext(c: Context<AppEnv>, auth: Auth): OpContext {
  return {
    db: drizzle(c.env.DB),
    d1: c.env.DB,
    files: c.env.FILES,
    auth,
    secrets: secretsOf(c.env),
    apiOrigin: c.env.API_ORIGIN,
    keyMode: keyModeFor(c.env.ENVIRONMENT),
    now: () => new Date(),
    fetch: (input, init) => fetch(input, init),
    cache: typeof caches === "undefined" ? null : caches.default,
    waitUntil: (promise) => c.executionCtx.waitUntil(promise),
    events: c.env.EVENTS,
    clientIp: c.req.header("cf-connecting-ip") ?? null,
    rateLimit: (bucket, key) => rateLimit(c.env, bucket, key),
    ...mailOf(c.env),
  };
}

export async function rateLimit(
  env: Env,
  bucket: Parameters<OpContext["rateLimit"]>[0] | Parameters<SignupContext["rateLimit"]>[0],
  key: string,
): Promise<boolean> {
  const limiter = {
    ip: env.PUBLIC_IP_LIMIT,
    key: env.PUBLIC_KEY_LIMIT,
    "signup-ip": env.SIGNUP_IP_LIMIT,
    "signup-email": env.SIGNUP_EMAIL_LIMIT,
  }[bucket];
  if (!limiter) throw new Refusal("misconfigured", "Rate limiting is unavailable", 500);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${bucket}:${key}`)),
  );
  const id = [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (await limiter.limit({ key: id })).success;
}

export function refusal(c: Context, error: Refusal) {
  return c.json({ error: { code: error.code, message: error.message } }, error.status);
}

export const requireSecretKey: MiddlewareHandler<AppEnv> = async (c, next) => {
  try {
    if (c.req.header("origin") !== undefined) {
      throw new Refusal(
        "browser_request",
        "Secret keys belong on a server; this endpoint does not answer browsers",
        403,
      );
    }
    secretsOf(c.env);
    const { auth, touch } = await authenticate(
      drizzle(c.env.DB),
      bearerKey(c.req.header("authorization")),
      keyModeFor(c.env.ENVIRONMENT),
      new Date(),
    );
    if (auth.scope === "proxy") {
      throw new Refusal("forbidden", "This endpoint needs a seller key", 403);
    }
    if (touch) {
      c.executionCtx.waitUntil(
        Promise.resolve(touch).catch((error: unknown) =>
          log("warn", "api key last_used_at update failed", { error }),
        ),
      );
    }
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
