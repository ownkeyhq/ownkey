import { eq } from "drizzle-orm";
import { z } from "zod";
import { sellers } from "../db/schema";
import { defineOp, Refusal } from "../ops/registry";

export const automationConnection = defineOp({
  name: "automation.connection",
  summary: "Identify the seller and environment for a dedicated Zapier connection.",
  scope: "automation_read",
  mcp: false,
  http: { method: "GET", path: "/v1/automation/connection" },
  input: z.object({}),
  output: z.object({
    seller_name: z.string(),
    mode: z.enum(["live", "test"]),
    scope: z.enum(["automation_read", "automation_write"]),
  }),
  handler: async (ctx) => {
    const { sellerId, scope } = ctx.auth;
    const seller = await ctx.db
      .select({ name: sellers.name })
      .from(sellers)
      .where(eq(sellers.id, sellerId))
      .get();
    if (!seller || (scope !== "automation_read" && scope !== "automation_write")) {
      throw new Refusal("forbidden", "Connect with a dedicated Zapier key", 403);
    }
    return { seller_name: seller.name, mode: ctx.keyMode, scope };
  },
});
