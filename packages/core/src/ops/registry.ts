import type { z } from "zod";
import type { OpContext } from "./context";

export type Scope =
  "admin" | "read" | "public" | "customer" | "automation_read" | "automation_write";
type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface Upload {
  stream: ReadableStream<Uint8Array>;
  length: number;
  contentEncoding?: string;
}

interface OpHttp {
  method: HttpMethod;
  path: `/v1/${string}` | `/app/${string}`;
  body?: false;
}

interface OpShape<I extends z.ZodObject, O extends z.ZodType, L extends z.ZodType = z.ZodType> {
  name: string;
  summary: string;
  scope: Scope;
  input: I;
  output: O;
  http: OpHttp;
  upload?: boolean;
  mcp?: false | z.ZodObject;
  proxy?: true;
  legacyPluginInput?: L;
}

export interface OpDefinition<
  I extends z.ZodObject,
  O extends z.ZodType,
  C = OpContext,
  L extends z.ZodType = I,
> extends OpShape<I, O, L> {
  handler: (ctx: C, input: z.output<I> | z.output<L>, upload: Upload | null) => Promise<z.input<O>>;
}

export interface Op<C = OpContext> extends OpShape<z.ZodObject, z.ZodType> {
  handler: (ctx: C, input: unknown, upload: Upload | null) => Promise<unknown>;
}

export type Registry<C = OpContext> = ReadonlyMap<string, Op<C>>;

export class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 401 | 403 | 404 | 409 | 411 | 413 | 422 | 429 | 500 | 502 | 503 = 400,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "Refusal";
  }
}

export function testPurchaseRefusal() {
  return new Refusal(
    "test_purchase",
    "This is a test purchase. Release files open only for time paid through a live connection",
    403,
  );
}

export type OpResult = { ok: true; data: unknown } | { ok: false; error: Refusal };

const opName = /^[a-z][a-zA-Z]*(\.[a-z][a-zA-Z]*)+$/;

export function defineOp<
  I extends z.ZodObject,
  O extends z.ZodType,
  C = OpContext,
  L extends z.ZodType = I,
>(definition: OpDefinition<I, O, C, L>): Op<C> {
  return definition as unknown as Op<C>;
}

export function pathParams(path: string): string[] {
  return [...path.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1] as string);
}

export function createRegistry<C>(ops: readonly Op<C>[]): Registry<C> {
  const registry = new Map<string, Op<C>>();
  const routes = new Set<string>();
  for (const op of ops) {
    if (!opName.test(op.name)) throw new Error(`Operation name "${op.name}" is not group.verb`);
    if (registry.has(op.name)) throw new Error(`Operation "${op.name}" is defined twice`);
    const route = `${op.http.method} ${op.http.path.replace(/\{[a-z_]+\}/g, "{}")}`;
    if (routes.has(route)) throw new Error(`Route "${route}" is defined twice`);
    for (const param of pathParams(op.http.path)) {
      if (!(param in op.input.shape)) throw new Error(`${op.name}: input has no "${param}"`);
    }
    routes.add(route);
    registry.set(op.name, op);
  }
  return registry;
}

function issues(error: z.ZodError): string {
  return error.issues
    .map((issue) =>
      issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
    )
    .join("; ");
}

export function refused(error: Refusal): OpResult {
  return { ok: false, error };
}

export function parseInput<I extends z.ZodType>(schema: I, input: unknown): z.output<I> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Refusal("invalid_input", issues(parsed.error), 400);
  return parsed.data;
}

export async function runOp<C extends Pick<OpContext, "auth" | "proxySellerId">>(
  registry: Registry<C>,
  ctx: C,
  name: string,
  rawInput: unknown,
  upload: Upload | null = null,
  legacyContext?: () => C,
): Promise<OpResult> {
  const op = registry.get(name);
  if (!op) return refused(new Refusal("unknown_op", `No operation "${name}"`, 404));
  if (op.scope === "automation_read" || op.scope === "automation_write") {
    if (ctx.auth.scope !== "automation_write" && ctx.auth.scope !== op.scope) {
      return refused(new Refusal("forbidden", `"${name}" needs a dedicated ${op.scope} key`, 403));
    }
  } else if (ctx.auth.scope === "automation_read" || ctx.auth.scope === "automation_write") {
    return refused(new Refusal("forbidden", "This key only permits automation operations", 403));
  }
  const proxyAllowed = op.proxy === true && ctx.auth.scope === "proxy";
  if (op.scope === "admin" && ctx.auth.scope !== "admin" && !proxyAllowed) {
    return refused(new Refusal("forbidden", `"${name}" needs an admin key`, 403));
  }
  if (
    op.scope === "read" &&
    ctx.auth.scope !== "admin" &&
    ctx.auth.scope !== "read" &&
    !proxyAllowed
  ) {
    return refused(new Refusal("forbidden", `"${name}" needs a secret key`, 403));
  }
  if ((op.scope === "customer") !== (ctx.auth.scope === "customer") && op.scope !== "public") {
    return refused(new Refusal("forbidden", `"${name}" is not open to this session`, 403));
  }
  try {
    const legacy = legacyContext && op.legacyPluginInput?.safeParse(rawInput);
    const candidate = legacy?.success ? legacyContext?.() : undefined;
    const legacyCtx = (await candidate?.proxySellerId?.()) ? candidate : undefined;
    const input = legacy?.success && legacyCtx ? legacy.data : parseInput(op.input, rawInput ?? {});
    if (op.upload && upload === null) {
      return refused(new Refusal("invalid_input", `"${name}" needs the file as its body`, 400));
    }
    const data = await op.handler(legacyCtx ?? ctx, input, upload);
    return { ok: true, data: op.output.parse(data) };
  } catch (error) {
    if (error instanceof Refusal) return refused(error);
    throw error;
  }
}
