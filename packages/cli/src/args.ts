import type { JsonSchema } from "@ownkeyhq/sdk";

export class UsageError extends Error {}

export interface Parsed {
  raw: Record<string, string[]>;
  positionals: string[];
  json: boolean;
  help: boolean;
}

export function flagOf(field: string): string {
  return field.replaceAll("_", "-");
}

export function types(schema: JsonSchema): Set<string> {
  const out = new Set<string>();
  if (typeof schema.type === "string") out.add(schema.type);
  for (const type of Array.isArray(schema.type) ? schema.type : []) out.add(type);
  for (const member of schema.anyOf ?? []) for (const type of types(member)) out.add(type);
  return out;
}

function member(schema: JsonSchema, type: string): JsonSchema {
  return schema.anyOf?.find((m) => types(m).has(type)) ?? schema;
}

function isSwitch(schema: JsonSchema): boolean {
  const t = types(schema);
  return t.has("boolean") && !t.has("string");
}

export function parse(args: string[], fields: Record<string, JsonSchema>): Parsed {
  const parsed: Parsed = { raw: {}, positionals: [], json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--") {
      parsed.positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      parsed.positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (name === "json" && inline === undefined) {
      parsed.json = true;
      continue;
    }
    if (name === "help" && inline === undefined) {
      parsed.help = true;
      continue;
    }
    const field = name.replaceAll("-", "_");
    const schema = fields[field];
    if (schema === undefined || name !== flagOf(field)) {
      throw new UsageError(`unknown flag --${name}`);
    }
    let value = inline;
    if (value === undefined) {
      const next = args[i + 1];
      if (isSwitch(schema)) {
        value = next === "true" || next === "false" ? next : "true";
        if (value === next) i += 1;
      } else {
        if (next === undefined) throw new UsageError(`--${name} needs a value`);
        value = next;
        i += 1;
      }
    }
    parsed.raw[field] = [...(parsed.raw[field] ?? []), value];
  }
  return parsed;
}

function json(flag: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`--${flag} is not valid JSON`);
  }
}

export function coerce(flag: string, raw: string[], schema: JsonSchema): unknown {
  const t = types(schema);
  const [first] = raw;
  if (t.has("null") && raw.length === 1 && first === "null") return null;
  if (t.has("array")) {
    if (raw.length === 1 && first?.startsWith("[")) return json(flag, first);
    const items = member(schema, "array").items ?? {};
    return raw
      .flatMap((v) => v.split(","))
      .filter((v) => v !== "")
      .map((v) => coerce(flag, [v], items));
  }
  if (t.has("object")) {
    if (raw.length === 1 && first?.startsWith("{")) return json(flag, first);
    const object = member(schema, "object");
    const out: Record<string, unknown> = {};
    for (const pair of raw) {
      const at = pair.indexOf("=");
      if (at < 1) throw new UsageError(`--${flag} takes key=value or a JSON object`);
      const key = pair.slice(0, at);
      const values =
        object.properties?.[key] ??
        (typeof object.additionalProperties === "object" ? object.additionalProperties : {});
      out[key] = coerce(flag, [pair.slice(at + 1)], values);
    }
    return out;
  }
  if (first === undefined || raw.length > 1) {
    throw new UsageError(`--${flag} takes one value`);
  }
  if (t.has("integer") || t.has("number")) {
    const n = Number(first);
    if (first.trim() !== "" && Number.isFinite(n)) return n;
    if (!t.has("string")) throw new UsageError(`--${flag} takes a number`);
  }
  if (t.has("boolean")) {
    if (first === "true") return true;
    if (first === "false") return false;
    if (!t.has("string")) throw new UsageError(`--${flag} takes true or false`);
  }
  if (t.size === 0) {
    try {
      return JSON.parse(first);
    } catch {
      return first;
    }
  }
  return first;
}

export function input(parsed: Parsed, fields: Record<string, JsonSchema>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, raw] of Object.entries(parsed.raw)) {
    out[field] = coerce(flagOf(field), raw, fields[field] ?? {});
  }
  return out;
}

export function typeLabel(schema: JsonSchema): string {
  if (schema.enum) return schema.enum.join("|");
  const t = types(schema);
  if (t.has("array")) return `${typeLabel(member(schema, "array").items ?? {})},...`;
  if (t.has("object")) return "key=value";
  const named = [...t].filter((x) => x !== "null");
  const choices = schema.anyOf?.flatMap((m) => m.enum ?? []);
  const label = choices?.length ? choices.join("|") : named.join("|") || "value";
  return t.has("null") ? `${label}|null` : label;
}
