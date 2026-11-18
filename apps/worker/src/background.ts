import { keyModeFor, type OpContext } from "@ownkey/core";
import { drizzle } from "drizzle-orm/d1";
import { mailOf, secretsOf } from "./context";

export function backgroundContext(
  env: Env,
  sellerId: string,
  waitUntil: (p: Promise<unknown>) => void,
): OpContext {
  return {
    db: drizzle(env.DB),
    d1: env.DB,
    files: env.FILES,
    auth: { sellerId, scope: "admin", apiKeyId: "background" },
    secrets: secretsOf(env),
    apiOrigin: env.API_ORIGIN,
    keyMode: keyModeFor(env.ENVIRONMENT),
    now: () => new Date(),
    fetch: (input, init) => fetch(input, init),
    cache: typeof caches === "undefined" ? null : caches.default,
    waitUntil,
    events: env.EVENTS,
    clientIp: null,
    rateLimit: async () => true,
    ...mailOf(env),
  };
}
