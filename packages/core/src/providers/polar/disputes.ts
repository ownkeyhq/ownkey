import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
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
const disputePage = z.object({
  items: z.array(disputeFields.extend({ customer: z.object({ organization_id: uuid }) })),
  pagination: z.object({ max_page: z.int().nonnegative() }),
});
export const polarChargeback = disputeFields.extend({
  status: reversalStatus,
  recognized_at: disputeDate,
});

const cutoffRef = "polar_dispute_cutoff";
const warningRef = "polar_dispute_warning";
const chargebackType = "chargeback.created";

async function readPolarDisputePage(polar: Polar, organizationId: string, page: number) {
  const query = new URLSearchParams({
    organization_id: organizationId,
    page: String(page),
    limit: "100",
    sorting: "-created_at",
  });
  const response = await polar.requestResponse(
    "GET",
    `/v1/disputes/?${query}`,
    undefined,
    AbortSignal.timeout(8000),
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Polar answered ${response.status} for disputes`);
  }
  const data = disputePage.parse(await response.json());
  if (data.items.some(({ customer }) => customer.organization_id !== organizationId)) {
    throw new Error("Polar returned a dispute outside the organization");
  }
  return data;
}

async function pollConnection(ctx: OpContext, connection: ConnectionRow, now: string) {
  const organizationId = uuid.parse(connection.externalStoreId);
  const polar = await polarFor(ctx, connection);
  const ref = { sellerId: connection.sellerId, connectionId: connection.id };
  await ctx.db
    .insert(externalRefs)
    .values({ ...ref, kind: cutoffRef, externalId: organizationId, createdAt: now })
    .onConflictDoNothing();
  const refs = await ctx.db
    .select({ kind: externalRefs.kind, id: externalRefs.externalId, at: externalRefs.createdAt })
    .from(externalRefs)
    .where(
      and(
        eq(externalRefs.connectionId, connection.id),
        inArray(externalRefs.kind, [cutoffRef, warningRef]),
      ),
    );
  const cutoff = refs.find((row) => row.kind === cutoffRef && row.id === organizationId)?.at;
  if (!cutoff) throw new Error("missing Polar dispute cutoff");
  const warnings = new Set(refs.filter((row) => row.kind === warningRef).map((row) => row.id));

  // Polar preserves the creation time when it promotes a warning to a dispute.
  for (let page = 1; ; page++) {
    const data = await readPolarDisputePage(polar, organizationId, page);
    const eventIds: string[] = [];
    for (const { customer: _customer, ...dispute } of data.items) {
      const historical = Date.parse(dispute.created_at) < Date.parse(cutoff);
      if (dispute.status === "early_warning" || dispute.status === "prevented") {
        if (historical && !warnings.has(dispute.id)) {
          await ctx.db
            .insert(externalRefs)
            .values({ ...ref, kind: warningRef, externalId: dispute.id })
            .onConflictDoNothing();
          warnings.add(dispute.id);
        }
        continue;
      }
      if (historical && !warnings.has(dispute.id)) continue;
      const { id } = dispute;
      const eventId = newId("evt");
      const inserted = await ctx.db
        .insert(providerEvents)
        .values({
          ...ref,
          id: eventId,
          externalEventId: `polar-dispute:${id}`,
          type: chargebackType,
          receivedAt: now,
          body: JSON.stringify({
            type: chargebackType,
            data: {
              ...dispute,
              recognized_at: historical ? now : new Date(dispute.created_at).toISOString(),
            },
          }),
        })
        .onConflictDoNothing()
        .returning({ id: providerEvents.id });
      if (inserted.length > 0) eventIds.push(eventId);
    }
    await enqueueRecordedEvents(ctx, eventIds);
    if (page >= data.pagination.max_page) return;
  }
}

export async function pollPolarDisputes(ctx: OpContext, mode?: "sandbox") {
  const active = await ctx.db
    .select(connectionColumns)
    .from(connections)
    .where(
      and(
        eq(connections.provider, "polar"),
        ne(connections.state, "closed"),
        isNotNull(connections.externalStoreId),
        mode ? eq(connections.mode, mode) : undefined,
      ),
    );
  const now = ctx.now().toISOString();
  for (const connection of active) {
    try {
      await pollConnection(ctx, connection, now);
    } catch (error) {
      log("warn", "Polar dispute poll failed", { connectionId: connection.id, error });
    }
  }
}
