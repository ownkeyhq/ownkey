import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  type Auth,
  inputSchema,
  type Op,
  type OpContext,
  type Refusal,
  type Registry,
  runOp,
  type Upload,
} from "@ownkey/core";
import { captureException } from "@sentry/cloudflare";
import { reportRefusal } from "./context";

const maxUploadBytes = 15_000_000;
const maxRequestBytes = Math.ceil((maxUploadBytes * 4) / 3) + 1_000_000;

export function toolName(opName: string): string {
  return opName.replaceAll(".", "_");
}

function tools(ops: Iterable<Op>, auth: Auth) {
  return [...ops]
    .filter((op) => op.scope !== "customer" && (op.scope !== "admin" || auth.scope === "admin"))
    .map((op) => {
      const schema = inputSchema(op);
      if (op.upload) {
        schema.properties = {
          ...schema.properties,
          content_base64: { type: "string", description: "the file, base64-encoded (up to 15 MB)" },
        };
        schema.required = [...(schema.required ?? []), "content_base64"];
      }
      return { name: toolName(op.name), description: op.summary, inputSchema: schema };
    });
}

function decodeUpload(args: Record<string, unknown>): Upload | null | "invalid" {
  const content = args.content_base64;
  if (content === undefined) return null;
  if (typeof content !== "string" || content.length > (maxUploadBytes * 4) / 3 + 4)
    return "invalid";
  let binary: string;
  try {
    binary = atob(content);
  } catch {
    return "invalid";
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    length: bytes.length,
  };
}

function text(value: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], isError };
}

function refusedCall({ code, message }: Refusal) {
  return text({ error: { code, message } }, true);
}

function createMcpServer(
  registry: Registry,
  ctx: OpContext,
  admitCall: () => Promise<Refusal | null>,
): Server {
  const byTool = new Map(
    [...registry.values()]
      .filter((op) => op.mcp !== false)
      .map((op) => [toolName(op.name), { ...op, input: op.mcp || op.input }]),
  );
  const mcpRegistry = new Map([...byTool.values()].map((op) => [op.name, op]));
  const listed = tools(byTool.values(), ctx.auth);
  const server = new Server(
    { name: "ownkey", version: "1" },
    {
      capabilities: { tools: {} },
      instructions:
        "Ownkey keeps a seller's brands, products, plans, releases, provider connections and imports. Every tool is one operation of the Ownkey API, scoped to the seller of the secret key.",
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listed }));
  let calls = 0;
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // One HTTP request can carry a batch of calls, and only the request itself was counted.
    const refused = calls++ > 0 ? await admitCall() : null;
    if (refused) return refusedCall(refused);
    const op = byTool.get(request.params.name);
    if (!op) {
      return text(
        { error: { code: "unknown_tool", message: `No tool "${request.params.name}"` } },
        true,
      );
    }
    const { content_base64: _, ...args } = (request.params.arguments ?? {}) as Record<
      string,
      unknown
    >;
    const upload = op.upload ? decodeUpload(request.params.arguments ?? {}) : null;
    if (upload === "invalid") {
      return text(
        { error: { code: "invalid_input", message: "content_base64: not base64 or over 15 MB" } },
        true,
      );
    }
    // The MCP SDK answers a thrown error itself, so it never reaches the app's error handler.
    const result = await runOp(mcpRegistry, ctx, op.name, args, upload).catch((error: unknown) => {
      captureException(error, { tags: { handler: "mcp" } });
      throw error;
    });
    if (result.ok) return text(result.data);
    reportRefusal(result.error, "mcp");
    return refusedCall(result.error);
  });
  return server;
}

export async function handleMcp(
  request: Request,
  registry: Registry,
  ctx: OpContext,
  admitCall: () => Promise<Refusal | null>,
) {
  if (request.method !== "POST") {
    return Response.json(
      {
        error: {
          code: "method_not_allowed",
          message: "This MCP server is stateless; POST JSON-RPC",
        },
      },
      { status: 405, headers: { Allow: "POST" } },
    );
  }
  const server = createMcpServer(registry, ctx, admitCall);
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    maxRequestBodySize: maxRequestBytes,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    ctx.waitUntil(server.close());
  }
}
