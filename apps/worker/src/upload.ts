import { type inputSchema, Refusal, type Upload } from "@ownkey/core";
import type { Context } from "hono";
import type { AppEnv } from "./context";

const maxUploadBytes = 100_000_000;

export function queryInput(
  schema: ReturnType<typeof inputSchema>,
  url: URL,
): Record<string, unknown> {
  const properties = schema.properties ?? {};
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

export function uploadOf(c: Context<AppEnv>): Upload {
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
