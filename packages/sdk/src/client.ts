import spec from "../openapi.json" with { type: "json" };
import type { operations as Spec } from "./openapi.ts";

export type OpName = keyof Spec & string;

type Part<T> = [T] extends [undefined] ? object : NonNullable<T>;
type FilterValue<T> = T extends unknown[] ? Readonly<T> : T;

// The query serializer skips undefined and reads array filters without mutating them.
type Query<P, AcceptReadonly extends boolean> = P extends { query: infer Q }
  ? AcceptReadonly extends true
    ? { [K in keyof Q]: FilterValue<Q[K]> }
    : Q
  : P extends { query?: infer Q }
    ? Part<{ [K in keyof Q]: (AcceptReadonly extends true ? FilterValue<Q[K]> : Q[K]) | undefined }>
    : object;

// OpenAPI's empty JSON record would forbid the path keys in the combined input.
type JsonBody<O> = O extends { requestBody: { content: { "application/json": infer B } } }
  ? [B] extends [Record<string, never>]
    ? object
    : B
  : object;

type OperationInput<N extends OpName, AcceptReadonly extends boolean> = N extends OpName
  ? Part<Spec[N]["parameters"]["path"]> &
      Query<Spec[N]["parameters"], AcceptReadonly> &
      JsonBody<Spec[N]>
  : never;

/**
 * An operation input with mutable query filter arrays. Pass a readonly array directly to
 * `client.call`, or copy it with `[...values]` when assigning it to `Input`.
 */
export type Input<N extends OpName> = OperationInput<N, false>;
export type Output<N extends OpName> = Spec[N]["responses"][200]["content"]["application/json"];

export type JsonSchema = {
  type?: string | string[];
  anyOf?: JsonSchema[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  additionalProperties?: JsonSchema | boolean;
  required?: string[];
  description?: string;
  default?: unknown;
  enum?: unknown[];
};

export interface Operation {
  name: string;
  summary: string;
  scope: string;
  method: string;
  path: string;
  pathParams: string[];
  fields: Record<string, JsonSchema>;
  required: string[];
  location: "query" | "body";
  upload: boolean;
}

export interface Upload {
  body: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>;
  length: number;
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface ClientOptions {
  baseUrl: string;
  key: string;
  fetch?: Fetch;
}

export class OwnkeyError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "OwnkeyError";
    this.status = status;
    this.code = code;
  }
}

interface SpecOperation {
  operationId: string;
  summary: string;
  "x-scope": string;
  parameters: { name: string; in: string; required: boolean; schema: JsonSchema }[];
  requestBody?: { content: Record<string, { schema: JsonSchema }> };
}

function table(): Map<string, Operation> {
  const out = new Map<string, Operation>();
  const paths = (spec as unknown as { paths: Record<string, Record<string, SpecOperation>> }).paths;
  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(methods)) {
      const fields: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const param of op.parameters) {
        fields[param.name] = param.schema;
        if (param.required) required.push(param.name);
      }
      const body = op.requestBody?.content["application/json"]?.schema;
      for (const [name, schema] of Object.entries(body?.properties ?? {})) fields[name] = schema;
      required.push(...(body?.required ?? []));
      out.set(op.operationId, {
        name: op.operationId,
        summary: op.summary,
        scope: op["x-scope"],
        method: method.toUpperCase(),
        path,
        pathParams: op.parameters.filter((p) => p.in === "path").map((p) => p.name),
        fields,
        required,
        location: body ? "body" : "query",
        upload: op.requestBody?.content["application/octet-stream"] !== undefined,
      });
    }
  }
  return out;
}

// Lets a bundler that takes only the upload helpers drop the whole specification.
const ops = /* @__PURE__ */ table();

export function operations(): Operation[] {
  return [...ops.values()];
}

function scalar(value: unknown): string {
  return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
}

export interface Client {
  call<N extends OpName>(
    name: N,
    input: Input<N> | OperationInput<N, true>,
    upload?: Upload,
  ): Promise<Output<N>>;
  // Parameters<T> uses the last overload, so wrappers can still mutate their input.
  call<N extends OpName>(name: N, input: Input<N>, upload?: Upload): Promise<Output<N>>;
}

export function createClient(options: Omit<ClientOptions, "key"> & { key?: never }): Client;
export function createClient(options: ClientOptions): Client;
export function createClient(options: Omit<ClientOptions, "key"> & { key?: string }): Client {
  const send = options.fetch ?? ((input, init) => fetch(input, init));
  const base = options.baseUrl.replace(/\/+$/, "");

  async function request(name: string, input: Record<string, unknown>, upload?: Upload) {
    const op = ops.get(name);
    if (!op) throw new TypeError(`No operation "${name}"`);
    const rest: Record<string, unknown> = { ...input };
    let path = op.path;
    for (const param of op.pathParams) {
      const value = rest[param];
      if (value === undefined || value === null || value === "") {
        throw new TypeError(`"${name}" needs "${param}"`);
      }
      path = path.replace(`{${param}}`, encodeURIComponent(String(value)));
      delete rest[param];
    }
    const url = new URL(base + path);
    const headers: Record<string, string> = {};
    if (options.key !== undefined) headers.Authorization = `Bearer ${options.key}`;
    const init: RequestInit & { duplex?: "half" } = { method: op.method, headers };
    if (op.location === "query") {
      for (const [field, value] of Object.entries(rest)) {
        if (value === undefined || !Object.hasOwn(op.fields, field)) continue;
        for (const item of Array.isArray(value) ? value : [value]) {
          url.searchParams.append(field, scalar(item));
        }
      }
    } else {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(rest);
    }
    if (op.upload) {
      if (!upload) throw new TypeError(`"${name}" needs a file`);
      headers["Content-Type"] = "application/octet-stream";
      headers["Content-Length"] = String(upload.length);
      init.body = upload.body;
      if (upload.body instanceof ReadableStream) init.duplex = "half";
    }
    const res = await send(url.toString(), init);
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {}
    if (!res.ok) {
      const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
      throw new OwnkeyError(
        res.status,
        typeof error?.code === "string" ? error.code : `http_${res.status}`,
        typeof error?.message === "string" ? error.message : text.slice(0, 200),
      );
    }
    return body;
  }

  return { call: request as unknown as Client["call"] };
}

type Transfer = NonNullable<Output<"releases.prepareUpload">["transfer"]>;

export function releaseTransferUrl(value: string): string {
  const url = URL.parse(value);
  if (
    url?.protocol !== "https:" ||
    !/^[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(url.host) ||
    url.username ||
    url.password
  ) {
    throw new OwnkeyError(0, "invalid_transfer", "The API returned an invalid upload destination");
  }
  return url.href;
}

export async function putReleaseFile(
  transfer: Transfer,
  upload: Upload,
  fetcher: Fetch = fetch,
): Promise<void> {
  const url = releaseTransferUrl(transfer.url);
  const streaming = upload.body instanceof ReadableStream;
  let response: Response;
  try {
    const init: RequestInit & {
      duplex?: "half";
      credentials: "omit";
      referrerPolicy: "no-referrer";
    } = {
      method: "PUT",
      headers: {
        ...transfer.headers,
        ...(streaming ? { "content-length": String(upload.length) } : {}),
      },
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      body: upload.body,
    };
    if (streaming) init.duplex = "half";
    response = await fetcher(url, init);
  } catch {
    throw new OwnkeyError(0, "network", "The transfer stopped. Try the upload again.");
  }
  await response.body?.cancel();
  if (!response.ok && response.status !== 412)
    throw new OwnkeyError(response.status, "transfer_failed", "R2 refused the file transfer");
}

export async function releaseUploadRequestId(input: object): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(input)),
  );
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
