import { z } from "zod";
import { type Op, pathParams, type Registry } from "./registry";

type JsonSchema = Record<string, unknown> & {
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

function jsonSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, {
    io,
    unrepresentable: "any",
  }) as JsonSchema;
  return rest;
}

export function inputSchema(op: Op): JsonSchema {
  return jsonSchema(op.input, "input");
}

export function nonPathInput(op: Op): JsonSchema {
  const params = new Set(pathParams(op.http.path));
  const schema = inputSchema(op);
  const properties = Object.fromEntries(
    Object.entries(schema.properties ?? {}).filter(([name]) => !params.has(name)),
  );
  const required = (schema.required ?? []).filter((name) => !params.has(name));
  return { ...schema, properties, required };
}

export function usesQuery(op: Op): boolean {
  return (
    op.http.method === "GET" ||
    op.http.method === "DELETE" ||
    op.http.body === false ||
    op.upload === true
  );
}

const errorSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: { code: { type: "string" }, message: { type: "string" } },
      required: ["code", "message"],
    },
  },
  required: ["error"],
};

function operation(op: Op) {
  const schema = inputSchema(op);
  const params = pathParams(op.http.path).map((name) => ({
    name,
    in: "path",
    required: true,
    schema: schema.properties?.[name] ?? { type: "string" },
  }));
  const rest = nonPathInput(op);
  const query = usesQuery(op)
    ? Object.entries(rest.properties ?? {}).map(([name, property]) => ({
        name,
        in: "query",
        required: rest.required?.includes(name) ?? false,
        schema: property,
        ...(property.type === "array" ? { style: "form", explode: true } : {}),
      }))
    : [];
  const body = op.upload
    ? {
        required: true,
        content: {
          "application/octet-stream": { schema: { type: "string", format: "binary" } },
        },
      }
    : usesQuery(op)
      ? undefined
      : { required: true, content: { "application/json": { schema: rest } } };
  return {
    operationId: op.name,
    summary: op.summary,
    tags: [op.name.split(".")[0]],
    "x-scope": op.scope,
    ...(op.scope === "public" ? { security: [] } : {}),
    ...(op.scope === "customer" ? { security: [{ customerSession: [] }] } : {}),
    parameters: [...params, ...query],
    ...(body ? { requestBody: body } : {}),
    responses: {
      "200": {
        description: "OK",
        content: { "application/json": { schema: jsonSchema(op.output, "output") } },
      },
      default: {
        description: "Refusal",
        content: { "application/json": { schema: errorSchema } },
      },
    },
  };
}

export function buildOpenApi(registry: Registry, serverUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of registry.values()) {
    paths[op.http.path] ??= {};
    (paths[op.http.path] as Record<string, unknown>)[op.http.method.toLowerCase()] = operation(op);
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Ownkey API",
      version: "1",
      description:
        "License keys, site activations, releases and update delivery. Authorize with a secret key: Authorization: Bearer ok_live_… or ok_test_….",
    },
    servers: [{ url: serverUrl }],
    security: [{ secretKey: [] }],
    components: {
      securitySchemes: {
        secretKey: { type: "http", scheme: "bearer" },
        customerSession: {
          type: "http",
          scheme: "bearer",
          description:
            "A customer session token from account.createSession, or an embed token from sessions.createEmbed",
        },
      },
    },
    paths,
  };
}
