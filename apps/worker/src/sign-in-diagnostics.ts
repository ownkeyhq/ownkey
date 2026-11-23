import { log } from "@ownkey/core";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AppEnv, connectionIp, rateLimit } from "./context";

type Transport = "storefront" | "bearer";

const diagnosis = z.strictObject({
  attempt: z.uuidv4(),
  transport: z.enum(["storefront", "bearer"]),
  failure: z.enum(["empty_code", "network", "timeout", "invalid_reply", "http"]),
  status: z.int().min(100).max(599).nullable(),
});

const workerCodes = new Set([
  "exchange_limited",
  "forbidden_origin",
  "internal",
  "invalid_code",
  "invalid_cookie",
  "invalid_input",
  "invalid_json",
  "misconfigured",
  "rate_limited",
  "too_large",
]);

const attemptHeader = "X-Ownkey-Sign-In-Attempt";

function writeMetric(
  c: Context<AppEnv>,
  attempt: string,
  source: "browser" | "worker",
  transport: Transport,
  failure: string,
  status: number | null,
): void {
  try {
    c.env.SIGN_IN_METRICS.writeDataPoint({
      indexes: [attempt],
      blobs: [source, transport, failure],
      doubles: [status ?? 0],
    });
  } catch {
    log("warn", "sign-in diagnostics unavailable");
  }
}

export function diagnoseSignInExchange(transport: Transport): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (transport === "storefront") {
      const data: unknown = await c.req.json().catch(() => null);
      if (
        typeof data !== "object" ||
        data === null ||
        !("operation" in data) ||
        data.operation !== "browserSession.exchange"
      ) {
        return next();
      }
    }

    await next();
    const response = c.res;
    if (response.status < 400) return;

    const body = await response
      .clone()
      .json<{ error?: { code?: string } }>()
      .catch(() => null);
    const code = body?.error?.code;
    const attempt = crypto.randomUUID();
    writeMetric(
      c,
      attempt,
      "worker",
      transport,
      typeof code === "string" && workerCodes.has(code) ? code : "http",
      response.status,
    );
    if (transport === "storefront" && typeof code === "string") {
      // The storefront relays the JSON body but does not forward arbitrary response headers.
      c.res = new Response(JSON.stringify({ ...body, sign_in_attempt: attempt }), response);
    } else {
      c.header(attemptHeader, attempt);
    }
  };
}

export function mountSignInDiagnostics(app: Hono<AppEnv>): void {
  app.post(
    "/app/account/sign-in-diagnostics",
    bodyLimit({ maxSize: 512, onError: (c) => c.body(null, 413) }),
    async (c) => {
      c.header("Cache-Control", "no-store");
      if (
        new URL(c.req.url).origin !== c.env.API_ORIGIN ||
        c.req.header("Origin") !== c.env.API_ORIGIN
      ) {
        return c.body(null, 403);
      }
      if (c.req.header("Content-Type") !== "application/json") return c.body(null, 415);
      const parsed = diagnosis.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.body(null, 400);
      if (!(await rateLimit(c.env, "ip", `sign-in-diagnostics:${connectionIp(c) ?? "unknown"}`))) {
        return c.body(null, 429);
      }

      const { attempt, transport, failure, status } = parsed.data;
      writeMetric(c, attempt, "browser", transport, failure, status);
      return c.body(null, 204);
    },
  );
}
