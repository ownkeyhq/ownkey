import {
  bearerKey,
  findSession,
  nonPathInput,
  type Op,
  pathParams,
  Refusal,
  type Registry,
  runOp,
  usesQuery,
} from "@ownkey/core";
import type { Context, Hono } from "hono";
import { type AppEnv, opContext, publicOpContext, refusal, secretKeyAuth } from "./context";
import { diagnoseSignInExchange } from "./sign-in-diagnostics";
import { queryInput, uploadOf } from "./upload";

const maxJsonBytes = 1_000_000;
// The old WordPress body has a 16,384-unit limit. Renaming license and url to
// key and site_url adds one UTF-16 code unit to an activation request.
const maxLegacyPluginLength = 16_384;

async function jsonInput(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const declared = Number(c.req.header("content-length") ?? "0");
  if (declared > maxJsonBytes) throw new Refusal("too_large", "The JSON body is over 1 MB", 413);
  const text = await c.req.text();
  if (text.length > maxJsonBytes) throw new Refusal("too_large", "The JSON body is over 1 MB", 413);
  if (text.trim() === "") return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Refusal("invalid_json", "The body is not valid JSON", 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Refusal("invalid_input", "The body must be a JSON object", 400);
  }
  return body as Record<string, unknown>;
}

type Mount = "public" | "customer" | "secret" | "proxy";

function mountOf(op: Op): Mount {
  if (op.scope === "public" || op.scope === "customer") return op.scope;
  return op.proxy ? "proxy" : "secret";
}

async function customerAuth(c: Context<AppEnv>): Promise<Refusal | null> {
  const session = await findSession(
    c.env.DB,
    bearerKey(c.req.header("authorization")),
    ["customer", "embed"],
    new Date(),
  );
  if (session === null) {
    return new Refusal("invalid_session", "Sign in again: the session is missing or expired", 401);
  }
  c.set("auth", {
    sellerId: session.sellerId,
    scope: "customer",
    apiKeyId: `session:${session.kind}`,
    customerId: session.subjectId,
  });
  return null;
}

export function mountRest(app: Hono<AppEnv>, registry: Registry, which: Mount): void {
  for (const op of registry.values()) {
    if (mountOf(op) !== which) continue;
    const honoPath = op.http.path.replace(/\{([a-z_]+)\}/g, ":$1");
    const handle = async (c: Context<AppEnv>) => {
      try {
        if (
          op.name.startsWith("devices.") ||
          op.name === "account.requestSignIn" ||
          op.name === "licenses.issueTrial" ||
          op.name === "reminders.stop" ||
          op.name === "releases.prepareUpload" ||
          op.name === "export.run"
        )
          c.header("Cache-Control", "no-store");
        if (which === "customer") {
          c.header("Cache-Control", "no-store");
          const refused = await customerAuth(c);
          if (refused) return refusal(c, refused);
        }
        const params: Record<string, string> = {};
        for (const name of pathParams(op.http.path)) params[name] = c.req.param(name) ?? "";
        const rest = usesQuery(op)
          ? queryInput(nonPathInput(op), new URL(c.req.url))
          : await jsonInput(c);
        const upload = op.upload ? uploadOf(c) : null;
        const marked = c.req.header("X-Ownkey-Legacy-Plugin") === "1";
        const extendedInput =
          marked &&
          op.legacyPluginInput !== undefined &&
          (await c.req.text()).length <=
            maxLegacyPluginLength + (op.name === "licenses.activate" ? 1 : 0);
        const legacyPlugin =
          marked && (op.name === "licenses.activate" || op.name === "releases.checkUpdate");
        if (legacyPlugin || extendedInput) c.header("Cache-Control", "no-store");
        const ctx =
          which === "public" ? publicOpContext(c, legacyPlugin) : opContext(c, c.get("auth"));
        const result = await runOp(
          registry,
          ctx,
          op.name,
          { ...rest, ...params },
          upload,
          extendedInput ? () => (legacyPlugin ? ctx : publicOpContext(c, true)) : undefined,
        );
        if (!result.ok) return refusal(c, result.error);
        if (op.name === "reminders.stop" && c.req.header("Sec-Fetch-Mode") === "navigate") {
          return c.text((result.data as { message: string }).message);
        }
        return c.json(result.data as object, 200);
      } catch (error) {
        if (error instanceof Refusal) return refusal(c, error);
        throw error;
      }
    };
    if (which === "proxy") {
      const proxy = op.name === "licenses.eddLegacy" ? "eddLegacy" : "shared";
      const authorize = secretKeyAuth(proxy);
      app.on(op.http.method, honoPath, authorize, handle);
    } else if (op.name === "account.createSession") {
      app.on(op.http.method, honoPath, diagnoseSignInExchange("bearer"), handle);
    } else app.on(op.http.method, honoPath, handle);
  }
}
