import { and, asc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { enqueueRecordedEvents } from "../../billing/refund-cancellation";
import {
  type ConnectionRow,
  connectionColumns,
  connections,
  externalRefs,
  providerEvents,
} from "../../db/schema";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import { log } from "../../log";
import { polarFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import type { Polar } from "./client";

const uuid = z.uuidv4().toLowerCase();
const disputeDate = z.iso.datetime({ offset: true });
const reversalStatus = z.enum(["needs_response", "under_review", "lost", "won"]);
const disputeFields = z.object({
  id: uuid,
  order_id: uuid,
  status: z.union([reversalStatus, z.enum(["early_warning", "prevented"])]),
  created_at: disputeDate,
  amount: z.int().nonnegative(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/i)
    .toUpperCase(),
});
const upstreamDispute = disputeFields.extend({ customer: z.object({ organization_id: uuid }) });
const disputePage = z.object({
  items: z.array(upstreamDispute),
  pagination: z.object({ max_page: z.int().nonnegative() }),
});
export const polarChargeback = disputeFields.extend({
  status: reversalStatus,
  recognized_at: disputeDate,
});

const cutoffRef = "polar_dispute_cutoff";
const warningRef = "polar_dispute_warning";
const chargebackType = "chargeback.created";
const cursorKey = "ops/polar-disputes-cursor";
const batchSize = 40;

async function readDisputes(polar: Polar, path: string, allowMissing = false): Promise<unknown> {
  const response = await polar.requestResponse("GET", path, undefined, AbortSignal.timeout(8000));
  if (!response.ok) {
    await response.body?.cancel();
    if (allowMissing && response.status === 404) return undefined;
    throw new Error(`Polar answered ${response.status} for disputes`);
  }
  return response.json();
}

async function readPolarDisputePage(polar: Polar, organizationId: string, page: number) {
  const query = new URLSearchParams({
    organization_id: organizationId,
    page: String(page),
    limit: "100",
    sorting: "-created_at",
  });
  return disputePage.parse(await readDisputes(polar, `/v1/disputes/?${query}`));
}

async function pollConnection(ctx: OpContext, connection: ConnectionRow, now: string) {
  const organizationId = uuid.parse(connection.externalStoreId);
  const polar = await polarFor(ctx, connection);
  const ref = { sellerId: connection.sellerId, connectionId: connection.id };
  const refs = await ctx.db
    .select({
      kind: externalRefs.kind,
      id: externalRefs.externalId,
      at: externalRefs.createdAt,
      note: externalRefs.note,
    })
    .from(externalRefs)
    .where(
      and(
        eq(externalRefs.connectionId, connection.id),
        inArray(externalRefs.kind, [cutoffRef, warningRef]),
      ),
    );
  const cutoff = refs.find((row) => row.kind === cutoffRef && row.id === organizationId);
  if (!cutoff) throw new Error("missing Polar dispute cutoff");
  const cutoffTime = Date.parse(cutoff.at);
  const warnings = new Set(refs.filter((row) => row.kind === warningRef).map((row) => row.id));
  const remaining = new Set(warnings);
  const forget = (id: string) =>
    ctx.db
      .delete(externalRefs)
      .where(
        and(
          eq(externalRefs.connectionId, connection.id),
          eq(externalRefs.kind, warningRef),
          eq(externalRefs.externalId, id),
        ),
      );

  async function record(item: z.output<typeof upstreamDispute>) {
    const { customer, ...dispute } = item;
    if (customer.organization_id !== organizationId) {
      throw new Error("Polar returned a dispute outside the organization");
    }
    const { id } = dispute;
    remaining.delete(id);
    const warning = warnings.has(id);
    if (dispute.status === "prevented") {
      if (warning) await forget(id);
      return [];
    }
    if (dispute.status === "early_warning") {
      if (!warning) {
        await ctx.db
          .insert(externalRefs)
          .values({ ...ref, kind: warningRef, externalId: id })
          .onConflictDoNothing();
        warnings.add(id);
      }
      return [];
    }
    if (!warning && Date.parse(dispute.created_at) < cutoffTime) return [];
    const inserted = await ctx.db
      .insert(providerEvents)
      .values({
        ...ref,
        id: newId("evt"),
        externalEventId: `polar-dispute:${id}`,
        type: chargebackType,
        receivedAt: now,
        body: JSON.stringify({
          type: chargebackType,
          data: {
            ...dispute,
            recognized_at: warning ? now : new Date(dispute.created_at).toISOString(),
          },
        }),
      })
      .onConflictDoNothing()
      .returning({ id: providerEvents.id });
    if (warning) await forget(id);
    return inserted.map((row) => row.id);
  }

  for (let page = 1; ; page++) {
    const data = await readPolarDisputePage(polar, organizationId, page);
    const eventIds: string[] = [];
    for (const item of data.items) eventIds.push(...(await record(item)));
    await enqueueRecordedEvents(ctx, eventIds);
    if (page >= data.pagination.max_page) break;
    if (cutoff.note && data.items.every((item) => Date.parse(item.created_at) < cutoffTime)) {
      break;
    }
  }
  if (!cutoff.note) {
    await ctx.db
      .update(externalRefs)
      .set({ note: "initialized" })
      .where(
        and(
          eq(externalRefs.connectionId, connection.id),
          eq(externalRefs.kind, cutoffRef),
          eq(externalRefs.externalId, organizationId),
        ),
      );
  }
  // Polar preserves the creation time on promotion. Track known warnings across the cutoff.
  for (const id of remaining) {
    try {
      const body = await readDisputes(polar, `/v1/disputes/${id}`, true);
      if (body === undefined) {
        await forget(id);
        continue;
      }
      const item = upstreamDispute.parse(body);
      if (item.id !== id) throw new Error("Polar returned an unexpected dispute");
      await enqueueRecordedEvents(ctx, await record(item));
    } catch (error) {
      log("warn", "Polar dispute refresh failed", { connectionId: connection.id, error });
    }
  }
}

export async function pollPolarDisputes(ctx: OpContext, mode?: "sandbox") {
  const now = ctx.now().toISOString();
  const open = and(
    eq(connections.provider, "polar"),
    ne(connections.state, "closed"),
    isNotNull(connections.externalStoreId),
    mode ? eq(connections.mode, mode) : undefined,
  );
  // Also for connections that wait for their turn: a dispute opened meanwhile is a new one.
  await statement(
    ctx.d1,
    sql`INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, created_at, updated_at)
      SELECT 'xrf_' || lower(hex(randomblob(16))), seller_id, id, ${cutoffRef}, lower(external_store_id), ${now}, ${now}
      FROM connections WHERE ${open}
      ON CONFLICT DO NOTHING`,
  ).run();
  const read = (cursor?: string) =>
    ctx.db
      .select(connectionColumns)
      .from(connections)
      .where(and(open, cursor === undefined ? undefined : gt(connections.id, cursor)))
      .orderBy(asc(connections.id))
      .limit(batchSize);
  let active = await read();
  if (active.length === batchSize) {
    // More connections than one run can ask take turns.
    const cursor = (await ctx.files.head(cursorKey))?.customMetadata?.connectionId;
    const next = cursor === undefined ? [] : await read(cursor);
    if (next.length > 0) active = next;
    const connectionId = active.at(-1)?.id ?? "";
    await ctx.files.put(cursorKey, "", { customMetadata: { connectionId } });
  }
  for (const connection of active) {
    try {
      await pollConnection(ctx, connection, now);
    } catch (error) {
      log("warn", "Polar dispute poll failed", { connectionId: connection.id, error });
    }
  }
}
