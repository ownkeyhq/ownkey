import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { issueSession, signInCodeMs } from "../../../packages/core/src/auth/sessions";
import worker from "../src/index";
import { clientIp } from "./helpers";

export async function dashboard(
  path: string,
  {
    cookie,
    body,
    method = "POST",
    host = env.APP_ORIGIN,
    headers,
    bindings = env,
  }: {
    cookie?: string;
    body?: unknown;
    method?: string;
    host?: string;
    headers?: Record<string, string>;
    bindings?: Env;
  } = {},
) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(host + path, {
      method,
      headers: {
        Origin: env.APP_ORIGIN,
        "CF-Connecting-IP": clientIp(),
        ...(cookie === undefined ? {} : { Cookie: cookie }),
        ...headers,
      },
      body:
        body === undefined
          ? null
          : typeof body === "string" || body instanceof ReadableStream
            ? body
            : JSON.stringify(body),
    }),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

export async function seedDashboardUser(role: "owner" | "admin" | "support" = "owner") {
  const sellerId = newId("sel");
  const userId = newId("usr");
  const membershipId = newId("sus");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sellers (id, name) VALUES (?, 'Synthetic seller')").bind(sellerId),
    env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(
      userId,
      `${userId}@example.test`,
    ),
    env.DB.prepare(
      "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, ?)",
    ).bind(membershipId, sellerId, userId, role),
  ]);
  return { sellerId, userId, membershipId };
}

export async function signIn({ sellerId, userId }: { sellerId: string; userId: string }) {
  const { token } = await issueSession(
    env.DB,
    "signin_code",
    sellerId,
    userId,
    signInCodeMs,
    new Date(),
  );
  const response = await dashboard("/app/session", { body: { code: token, confirmed: true } });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (response.status !== 200 || !cookie) throw new Error("Synthetic sign-in failed");
  return cookie;
}

export const keyPath = "/app/ops/apiKeys.";
export const keyInput = { name: "Synthetic read key", scope: "read" };

export async function keyRows(sellerId: string) {
  const { results } = await env.DB.prepare(
    "SELECT id, name, prefix, scope, hash, revoked_at, last_used_at, created_at, updated_at FROM api_keys WHERE seller_id = ? ORDER BY id",
  )
    .bind(sellerId)
    .all<{ id: string; hash: string; revoked_at: string | null }>();
  return results;
}
