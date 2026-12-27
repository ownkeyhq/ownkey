import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { apiKeyPrefix, generateApiKey, hashApiKey } from "../auth/api-keys";
import { apiKeys } from "../db/schema";
import { newId } from "../ids";
import { defineOp, Refusal } from "./registry";
import { id, nowIso, timestamps } from "./shared";

const sellerScope = z.enum(["admin", "read"]);
const scope = z.enum([...sellerScope.options, "proxy", "automation_read", "automation_write"]);
const createInput = z.object({ name: z.string().min(1).max(120), scope });

const apiKeyOut = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string().describe("the first 12 characters of the key"),
  scope,
  last_used_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
  ...timestamps,
});

function toApiKey(row: typeof apiKeys.$inferSelect): z.input<typeof apiKeyOut> {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scope: row.scope,
    last_used_at: row.lastUsedAt,
    revoked_at: row.revokedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export const apiKeyOps = [
  defineOp({
    name: "apiKeys.list",
    summary:
      "List the seller's secret keys by prefix. A key itself is shown only once, at creation.",
    scope: "admin",
    input: z.object({}),
    output: z.object({ api_keys: z.array(apiKeyOut) }),
    http: { method: "GET", path: "/v1/api-keys" },
    handler: async (ctx) => {
      const rows = await ctx.db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.sellerId, ctx.auth.sellerId))
        .orderBy(asc(apiKeys.createdAt));
      return { api_keys: rows.map(toApiKey) };
    },
  }),
  defineOp({
    name: "apiKeys.create",
    summary: "Create a secret key. The response is the only time the key is shown.",
    scope: "admin",
    input: createInput,
    mcp: createInput.extend({ scope: sellerScope }),
    output: apiKeyOut.extend({ key: z.string() }),
    http: { method: "POST", path: "/v1/api-keys" },
    handler: async (ctx, input) => {
      const key = generateApiKey(ctx.keyMode);
      const keyId = newId("apk");
      await ctx.db.insert(apiKeys).values({
        id: keyId,
        sellerId: ctx.auth.sellerId,
        name: input.name,
        prefix: apiKeyPrefix(key),
        hash: await hashApiKey(key),
        scope: input.scope,
      });
      const [row] = await ctx.db.select().from(apiKeys).where(eq(apiKeys.id, keyId));
      if (!row) throw new Error("api key vanished after insert");
      return { ...toApiKey(row), key };
    },
  }),
  defineOp({
    name: "apiKeys.revoke",
    summary: "Revoke a secret key. Requests with it fail from now on.",
    scope: "admin",
    input: z.object({ api_key: id("API key") }),
    output: apiKeyOut,
    http: { method: "POST", path: "/v1/api-keys/{api_key}/revoke" },
    handler: async (ctx, input) => {
      const at = nowIso(ctx);
      await ctx.db
        .update(apiKeys)
        .set({ revokedAt: at, updatedAt: at })
        .where(
          and(
            eq(apiKeys.id, input.api_key),
            eq(apiKeys.sellerId, ctx.auth.sellerId),
            isNull(apiKeys.revokedAt),
          ),
        );
      const [row] = await ctx.db
        .select()
        .from(apiKeys)
        .where(and(eq(apiKeys.id, input.api_key), eq(apiKeys.sellerId, ctx.auth.sellerId)));
      if (!row) throw new Refusal("not_found", `No API key "${input.api_key}"`, 404);
      return toApiKey(row);
    },
  }),
];
