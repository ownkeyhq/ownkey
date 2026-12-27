import { nowIso } from "./time";

const REDACTED = "[redacted]";

type LogLevel = "debug" | "info" | "warn" | "error";

const secretFieldName =
  /key|token|secret|password|passwd|authorization|cookie|signature|credential|license|session|fingerprint|(?:device|user)_?code/i;

const secretPatterns: RegExp[] = [
  /\bok_(?:live|test)_[A-Za-z0-9]+/g,
  /\bok[bcdprsue]_[A-Za-z0-9]+/g,
  /\b[A-Z0-9]{2,8}(?:-[0-9A-Z]{4}){4}\b/gi,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  /\b[0-9a-f]{32}\b/gi,
];

const urlInText = /\bhttps?:\/\/[^\s"'<>`]+/gi;
const pathInText = /(?<![\w.:/])\/[^\s"'<>`]*/g;

function redactSecrets(text: string): string {
  let out = text.replace(/\bBearer\s+\S+/gi, `Bearer ${REDACTED}`);
  for (const pattern of secretPatterns) out = out.replace(pattern, REDACTED);
  return out;
}

function safeDecode(text: string): string {
  let out = text;
  for (let round = 0; round < 3; round++) {
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch {
      break;
    }
  }
  return out;
}

function redactPart(part: string): string {
  const decoded = safeDecode(part);
  return redactSecrets(decoded) === decoded ? part : REDACTED;
}

function redactPath(path: string): string {
  const segments = path.split("/");
  const out: string[] = [];
  for (const [i, segment] of segments.entries()) {
    const pieces = safeDecode(segment).toLowerCase().split("/");
    if (!pieces.includes("download")) {
      out.push(redactPart(segment));
      continue;
    }
    if (pieces.length > 1) out.push(REDACTED);
    else if (i === segments.length - 1) out.push(segment);
    else out.push(segment, REDACTED);
    break;
  }
  return out.join("/");
}

function redactQuery(query: string): string {
  if (query === "") return "";
  const pairs = query.split("&").map((pair) => {
    const eq = pair.indexOf("=");
    return `${redactPart(eq === -1 ? pair : pair.slice(0, eq))}=${REDACTED}`;
  });
  return `?${pairs.join("&")}`;
}

export function redactUrl(url: string): string {
  // The callback path itself authorizes delivery, even without a query or token header.
  if (/^https?:\/\/hooks\.zapier\.com(?:[:/?#]|$)/i.test(url)) return REDACTED;
  const hashAt = url.indexOf("#");
  const withoutHash = hashAt === -1 ? url : url.slice(0, hashAt);
  const fragment = hashAt === -1 ? "" : `#${REDACTED}`;
  const queryAt = withoutHash.indexOf("?");
  const beforeQuery = queryAt === -1 ? withoutHash : withoutHash.slice(0, queryAt);
  const query = queryAt === -1 ? "" : redactQuery(withoutHash.slice(queryAt + 1));

  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(beforeQuery)?.[0] ?? "";
  const path = beforeQuery.slice(origin.length);
  const safeOrigin = origin.replace(/\/\/[^/]*@/, `//${REDACTED}@`);
  return `${safeOrigin}${redactPath(path)}${query}${fragment}`;
}

export function redactText(text: string): string {
  const urlsDone = text.replace(urlInText, (url) => redactUrl(url));
  return redactSecrets(urlsDone.replace(pathInText, (path) => redactUrl(path)));
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactText(value);
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  if (depth > 6) return "[truncated]";
  seen.add(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
      stack: value.stack === undefined ? undefined : redactText(value.stack),
      cause: value.cause === undefined ? undefined : redactValue(value.cause, depth + 1, seen),
    };
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    out[name] = secretFieldName.test(name) ? REDACTED : redactValue(item, depth + 1, seen);
  }
  return out;
}

function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  return redactValue(fields, 0, new WeakSet()) as Record<string, unknown>;
}

const sinks: Record<LogLevel, (line: string) => void> = {
  debug: (line) => console.debug(line),
  info: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

export function log(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
  const line = { ...redactFields(fields), level, msg: redactText(msg), time: nowIso() };
  sinks[level](JSON.stringify(line));
}
