import {
  bearerKey,
  findSession,
  nonPathInput,
  type Op,
  pathParams,
  Refusal,
  type Registry,
  runOp,
  type Upload,
  usesQuery,
} from "@ownkey/core";
import type { Context, Hono } from "hono";
import { type AppEnv, opContext, publicOpContext, refusal, secretKeyAuth } from "./context";

const maxJsonBytes = 1_000_000;
const maxUploadBytes = 100_000_000;

function queryInput(op: Op, url: URL): Record<string, unknown> {
  const properties = nonPathInput(op).properties ?? {};
  const out: Record<string, unknown> = {};
  for (const [name, property] of Object.entries(properties)) {
    const values = url.searchParams.getAll(name);
    if (values.length === 0) continue;
    const type = property.type;
    if (type === "array") out[name] = values;
    else if (type === "integer" || type === "number") out[name] = Number(values[0]);
    else if (type === "boolean")
      out[name] = values[0] === "true" ? true : values[0] === "false" ? false : values[0];
    else out[name] = values[0];
  }
  return out;
}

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

function uploadOf(c: Context<AppEnv>): Upload {
  const header = c.req.header("content-length");
  const length = Number(header);
  if (header === undefined || !Number.isSafeInteger(length) || length < 0) {
    throw new Refusal("length_required", "Send the file with a Content-Length", 411);
  }
  if (length > maxUploadBytes) throw new Refusal("too_large", "The file is over 100 MB", 413);
  const contentEncoding = c.req.header("content-encoding");
  return {
    stream: c.req.raw.body ?? new Blob([]).stream(),
    length,
    ...(contentEncoding === undefined ? {} : { contentEncoding }),
  };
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
        if (which === "customer") {
          c.header("Cache-Control", "no-store");
          const refused = await customerAuth(c);
          if (refused) return refusal(c, refused);
        }
        const params: Record<string, string> = {};
        for (const name of pathParams(op.http.path)) params[name] = c.req.param(name) ?? "";
        const rest = usesQuery(op) ? queryInput(op, new URL(c.req.url)) : await jsonInput(c);
        const upload = op.upload ? uploadOf(c) : null;
        const result = await runOp(
          registry,
          which === "public" ? publicOpContext(c) : opContext(c, c.get("auth")),
          op.name,
          { ...rest, ...params },
          upload,
        );
        if (!result.ok) return c.json({ error: result.error }, result.status as 400);
        return c.json(result.data as object, 200);
      } catch (error) {
        if (error instanceof Refusal) return refusal(c, error);
        throw error;
      }
    };
    if (which === "proxy") {
      const authorize = secretKeyAuth(op.name === "licenses.eddLegacy" ? "eddLegacy" : "shared");
      app.on(op.http.method, honoPath, authorize, handle);
    } else app.on(op.http.method, honoPath, handle);
  }
}
