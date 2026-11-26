import { and, desc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import {
  connections,
  lemonReconciliationMismatches as mismatches,
  lemonReconciliationRuns as runs,
} from "../db/schema";
import { lemonReconciliationAvailable } from "../providers/lemonsqueezy/reconcile";
import { defineOp, Refusal } from "./registry";
import { id } from "./shared";

const differenceValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const report = z.object({
  completed_on: z.iso.date().nullable(),
  clean_days: z.int().nonnegative(),
  in_progress: z.boolean(),
  mismatches: z.array(
    z.object({
      resource: z.enum(["license-keys", "subscriptions", "license-key-instances"]),
      external_id: z.string(),
      field: z.string(),
      ownkey: differenceValue,
      lemon_squeezy: differenceValue,
    }),
  ),
  next_offset: z.int().nullable(),
});

export const lemonReconciliationOp = defineOp({
  name: "lemonReconciliation.list",
  summary:
    "List differences from a completed Lemon Squeezy reconciliation and read the clean-day streak.",
  scope: "read",
  input: z.object({
    connection: id("connection"),
    completed_on: z.iso.date().optional(),
    offset: z.int().nonnegative().default(0),
  }),
  output: report,
  http: { method: "GET", path: "/v1/connections/{connection}/lemon-reconciliation" },
  handler: async (ctx, input) => {
    const [connection] = await ctx.db
      .select({
        id: connections.id,
      })
      .from(connections)
      .where(
        and(
          eq(connections.id, input.connection),
          eq(connections.sellerId, ctx.auth.sellerId),
          eq(connections.provider, "lemonsqueezy"),
        ),
      );
    if (!connection) throw new Refusal("not_found", "No Lemon Squeezy connection", 404);
    const empty = {
      completed_on: null,
      clean_days: 0,
      in_progress: false,
      mismatches: [],
      next_offset: null,
    };
    if (!(await lemonReconciliationAvailable(ctx))) return empty;
    const [latest] = await ctx.db
      .select()
      .from(runs)
      .where(eq(runs.connectionId, connection.id))
      .orderBy(desc(runs.startedOn))
      .limit(1);
    if (!latest) return empty;

    const [completed] = await ctx.db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.connectionId, connection.id),
          isNotNull(runs.completedOn),
          input.completed_on ? eq(runs.completedOn, input.completed_on) : undefined,
        ),
      )
      .orderBy(desc(runs.startedOn))
      .limit(1);
    const inProgress = latest.completedOn === null;
    if (!completed?.completedOn) return { ...empty, in_progress: inProgress };

    const limit = 50;
    const items = await ctx.db
      .select()
      .from(mismatches)
      .where(
        and(
          eq(mismatches.connectionId, connection.id),
          eq(mismatches.startedOn, completed.startedOn),
        ),
      )
      .orderBy(mismatches.resource, mismatches.externalId, mismatches.field)
      .limit(limit + 1)
      .offset(input.offset);

    const yesterday = new Date(ctx.now().getTime() - 86_400_000).toISOString().slice(0, 10);
    return {
      completed_on: completed.completedOn,
      clean_days: !inProgress && completed.completedOn >= yesterday ? completed.cleanDays : 0,
      in_progress: inProgress,
      mismatches: items.slice(0, limit).map((row) => ({
        resource: row.resource,
        external_id: row.externalId,
        field: row.field,
        ownkey: differenceValue.parse(JSON.parse(row.ownkey ?? "null")),
        lemon_squeezy: differenceValue.parse(JSON.parse(row.lemonSqueezy ?? "null")),
      })),
      next_offset: items.length > limit ? input.offset + limit : null,
    };
  },
});
