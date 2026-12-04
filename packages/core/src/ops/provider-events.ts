import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { connections, providerEvents } from "../db/schema";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { id, nowIso } from "./shared";

const status = z.enum(["pending", "processed", "failed"]);

const eventOut = z.object({
  id: z.string(),
  connection_id: z.string(),
  type: z.string(),
  status,
  attempts: z.int(),
  received_at: z.string(),
  processed_at: z.string().nullable(),
  error: z.string().nullable(),
});

type EventRow = typeof providerEvents.$inferSelect;

function toEvent(row: EventRow): z.input<typeof eventOut> {
  return {
    id: row.id,
    connection_id: row.connectionId,
    type: row.type,
    status: row.status,
    attempts: row.attempts,
    received_at: row.receivedAt,
    processed_at: row.processedAt,
    error: row.error,
  };
}

async function requireEvent(ctx: OpContext, event: string, withEdd: boolean) {
  const [matched] = await ctx.db
    .select({ event: providerEvents, mode: connections.mode })
    .from(providerEvents)
    .innerJoin(connections, eq(connections.id, providerEvents.connectionId))
    .where(
      and(
        eq(providerEvents.sellerId, ctx.auth.sellerId),
        eq(providerEvents.id, event),
        withEdd ? undefined : ne(connections.provider, "edd"),
      ),
    )
    .limit(1);
  if (!matched) throw new Refusal("not_found", `No event "${event}"`, 404);
  return matched;
}

const listInput = z.object({
  connection: id("connection").optional(),
  status: status.optional(),
  before: id("event").optional().describe("id of the last event of the previous page"),
  limit: z.int().min(1).max(200).default(50),
});
const dashboardListInput = listInput.extend({
  brand: id("brand").optional(),
  sort: z.enum(["newest", "oldest"]).optional(),
});
const listOutput = z.object({ events: z.array(eventOut) });

async function listEvents(ctx: OpContext, input: z.output<typeof dashboardListInput>) {
  const seller = ctx.auth.sellerId;
  const oldest = input.sort === "oldest";
  const order = oldest ? asc : desc;
  const cursor = sql`(SELECT e.received_at, e.id FROM provider_events e WHERE e.seller_id = ${seller} AND e.id = ${input.before})`;
  const position = sql`(${providerEvents.receivedAt}, ${providerEvents.id})`;
  const rows = await ctx.db
    .select()
    .from(providerEvents)
    .where(
      and(
        eq(providerEvents.sellerId, seller),
        input.connection === undefined
          ? undefined
          : eq(providerEvents.connectionId, input.connection),
        input.status === undefined ? undefined : eq(providerEvents.status, input.status),
        input.brand === undefined
          ? undefined
          : sql`EXISTS (
          SELECT 1 FROM ${connections}
          WHERE ${connections.id} = ${providerEvents.connectionId}
            AND ${connections.sellerId} = ${seller}
            AND ${connections.brandId} = ${input.brand}
        )`,
        input.before === undefined
          ? undefined
          : oldest
            ? sql`${position} > ${cursor}`
            : sql`${position} < ${cursor}`,
      ),
    )
    .orderBy(order(providerEvents.receivedAt), order(providerEvents.id))
    .limit(input.limit);
  return { events: rows.map(toEvent) };
}

export const dashboardEventOps = [
  defineOp({
    name: "providerEvents.listForDashboard",
    summary: "List provider events by brand and selected sort order.",
    scope: "read",
    input: dashboardListInput,
    output: listOutput,
    http: { method: "POST", path: "/app/ops/providerEvents.listForDashboard" },
    handler: listEvents,
  }),
];

export const providerEventOps = [
  defineOp({
    name: "providerEvents.list",
    summary:
      "List incoming provider events, newest first, optionally of one connection or status. Failed ones can be replayed.",
    scope: "read",
    input: listInput,
    output: listOutput,
    http: { method: "GET", path: "/v1/provider-events" },
    handler: listEvents,
  }),
  defineOp({
    name: "providerEvents.get",
    summary: "Read one incoming provider event by id.",
    scope: "read",
    input: z.object({ event: id("event") }),
    output: eventOut,
    http: { method: "GET", path: "/v1/provider-events/{event}" },
    handler: async (ctx, input) => toEvent((await requireEvent(ctx, input.event, true)).event),
  }),
  defineOp({
    name: "providerEvents.replay",
    summary:
      "Apply a provider event again: it goes back to pending and into the queue. Payments and refunds are keyed by their provider ids, so a replay adds nothing twice.",
    scope: "admin",
    input: z.object({ event: id("event") }),
    output: eventOut,
    http: { method: "POST", path: "/v1/provider-events/{event}/replay" },
    handler: async (ctx, input) => {
      const { event: row, mode } = await requireEvent(ctx, input.event, false);
      if (ctx.providerMode !== undefined && mode !== ctx.providerMode) {
        throw new Refusal("conflict", "This environment only replays sandbox events", 409);
      }
      if (row.body === null) {
        throw new Refusal("conflict", "This event's body was deleted after 90 days", 409);
      }
      if (ctx.events === null) throw new Refusal("misconfigured", "No event queue", 500);
      await ctx.db
        .update(providerEvents)
        .set({ status: "pending", attempts: 0, error: null, updatedAt: nowIso(ctx) })
        .where(eq(providerEvents.id, row.id));
      await ctx.events.send({ eventId: row.id });
      const [after] = await ctx.db
        .select()
        .from(providerEvents)
        .where(eq(providerEvents.id, row.id));
      return toEvent(after ?? row);
    },
  }),
];
