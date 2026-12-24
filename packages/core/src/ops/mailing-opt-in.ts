import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { hasMailingOptIns, sealMailingKey } from "../billing/mailing-opt-in";
import { mailingOptIns } from "../db/schema";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { findPaymentConnection, id, nowIso } from "./shared";

async function requireTable(ctx: OpContext) {
  if (await hasMailingOptIns(ctx.d1)) return;
  throw new Refusal("mailing_unavailable", "Mailing opt-in is temporarily unavailable", 503);
}

export const mailingOptInOps = [
  defineOp({
    name: "connections.setMailingOptIn",
    summary:
      "Subscribe buyers who tick a Polar checkout checkbox to a Poise project's broadcasts. Automatic renewals subscribe nobody. Setting it again replaces the key, which is never returned. To move to another Poise project, remove it first.",
    scope: "admin",
    input: z.object({
      connection: id("connection"),
      api_key: z.string().min(20).max(500).describe("Poise key issued for purchases"),
      field: z
        .string()
        .regex(/^[a-z0-9_-]{1,100}$/)
        .describe("Slug of the Polar checkbox custom field"),
      notice_version: z
        .string()
        .min(1)
        .max(200)
        .describe("Version of the checkbox label, kept as evidence of consent"),
    }),
    output: z.object({
      connection_id: z.string(),
      field: z.string(),
      notice_version: z.string(),
    }),
    http: { method: "PUT", path: "/v1/connections/{connection}/mailing-opt-in" },
    handler: async (ctx, input) => {
      await requireTable(ctx);
      const connection = await findPaymentConnection(ctx, input.connection);
      if (connection.provider !== "polar" || connection.mode !== "live") {
        throw new Refusal("invalid_input", "Mailing opt-in needs a live Polar connection", 400);
      }
      const values = {
        apiKey: await sealMailingKey(ctx, connection, input.api_key),
        field: input.field,
        noticeVersion: input.notice_version,
      };
      await ctx.db
        .insert(mailingOptIns)
        .values({ sellerId: ctx.auth.sellerId, connectionId: connection.id, ...values })
        .onConflictDoUpdate({
          target: mailingOptIns.connectionId,
          set: { ...values, updatedAt: nowIso(ctx) },
        });
      return {
        connection_id: connection.id,
        field: input.field,
        notice_version: input.notice_version,
      };
    },
  }),
  defineOp({
    name: "connections.removeMailingOptIn",
    summary: "Stop subscribing a connection's buyers to Poise broadcasts and delete the Poise key.",
    scope: "admin",
    input: z.object({ connection: id("connection") }),
    output: z.object({ removed: z.boolean() }),
    http: { method: "DELETE", path: "/v1/connections/{connection}/mailing-opt-in" },
    handler: async (ctx, input) => {
      await requireTable(ctx);
      const connection = await findPaymentConnection(ctx, input.connection);
      const removed = await ctx.db
        .delete(mailingOptIns)
        .where(
          and(
            eq(mailingOptIns.connectionId, connection.id),
            eq(mailingOptIns.sellerId, ctx.auth.sellerId),
          ),
        )
        .returning({ id: mailingOptIns.id });
      return { removed: removed.length > 0 };
    },
  }),
];
