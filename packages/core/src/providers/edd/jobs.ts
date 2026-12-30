import { and, desc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { ZodError, z } from "zod";
import { requireLicenseRoom } from "../../billing/trial-limits";
import { connections, importRuns } from "../../db/schema";
import { newId } from "../../ids";
import { log } from "../../log";
import type { OpContext } from "../../ops/context";
import { Refusal, type Upload } from "../../ops/registry";
import { eddSource, selectEddSources } from "./connection";
import { maxEddMappingQueries, planEddImportForSeller } from "./preflight";
import {
  type EddSnapshotRef,
  readEddSnapshot,
  removeEddSnapshot,
  storeEddSnapshot,
} from "./snapshot";
import {
  type EddWriteCheckpoint,
  type EddWriteProvenance,
  eddPlanFitsWriteBudget,
  writeEddImportSliceForSeller,
} from "./write";

const lifetimeMs = 24 * 60 * 60 * 1000;
const cleanupBatchSize = 32;
const maxPreflightConflictQueries = 800;
const part = "snapshot";
const source = "edd";
const openStatuses = ["uploading", "ready"] as const;
const terminalStatuses = ["done", "expired"] as const;

const metadataSchema = z.object({
  brandId: z.string(),
  storeSlug: z.string(),
  content: z
    .object({ size: z.int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
    .optional(),
});
const statusSchema = z.enum([...openStatuses, ...terminalStatuses]);
const writePhase = z.enum(["entitlements", "history"]);
const cursorSchema = z.object({
  phase: writePhase,
  offset: z.int().nonnegative(),
});
const counts = z.record(z.string(), z.int().nonnegative());
export const eddJobReceipt = z.object({
  id: z.string(),
  status: statusSchema,
  phase: writePhase.nullable(),
  counts,
  expiresAt: z.iso.datetime(),
});
export const eddJobHistory = eddJobReceipt.pick({ id: true, status: true, counts: true }).extend({
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
});
export const eddJobPlan = z.object({
  counts: z.object({
    licenses: z.int().nonnegative(),
    activations: z.int().nonnegative(),
    historicalSales: z.int().nonnegative(),
  }),
  issues: counts,
  billingIssues: counts,
  historySkipped: counts,
});
type Metadata = z.infer<typeof metadataSchema>;
type JobContext = Pick<OpContext, "db" | "d1" | "auth" | "now" | "files">;
type JobRow = typeof importRuns.$inferSelect;

function admin(ctx: JobContext): void {
  if (ctx.auth.scope !== "admin") {
    throw new Refusal("forbidden", "An admin key is required for EDD imports", 403);
  }
}

function snapshotJobs() {
  return and(eq(importRuns.part, part), eq(importRuns.source, source));
}

function ownedSnapshotJobs(sellerId: string) {
  return and(snapshotJobs(), eq(importRuns.sellerId, sellerId));
}

function ownedJob(sellerId: string, id: string) {
  return and(ownedSnapshotJobs(sellerId), eq(importRuns.id, id));
}

async function loadJob(ctx: JobContext, id: string) {
  admin(ctx);
  const [row] = await ctx.db
    .select()
    .from(importRuns)
    .where(ownedJob(ctx.auth.sellerId, id))
    .limit(1);
  if (!row) throw new Refusal("not_found", "No EDD import with that ID", 404);
  const { sellerId, connectionId, startedAt } = row;
  const ref: EddSnapshotRef = {
    id,
    sellerId,
    connectionId,
    expiresAt: new Date(Date.parse(startedAt) + lifetimeMs).toISOString(),
  };
  return {
    row,
    ref,
    metadata: metadataSchema.parse(row.report),
    status: statusSchema.parse(row.status),
  };
}

type Job = Awaited<ReturnType<typeof loadJob>>;

function view(job: Job): z.input<typeof eddJobReceipt> {
  return {
    id: job.row.id,
    status: job.status,
    phase:
      job.status !== "ready"
        ? null
        : job.row.cursor
          ? cursorSchema.parse(JSON.parse(job.row.cursor)).phase
          : "entitlements",
    counts: job.row.counts,
    expiresAt: job.ref.expiresAt,
  };
}

function sameCheckpoint(ctx: JobContext, row: JobRow) {
  return and(
    ownedJob(ctx.auth.sellerId, row.id),
    eq(importRuns.status, row.status),
    row.cursor === null ? isNull(importRuns.cursor) : eq(importRuns.cursor, row.cursor),
  );
}

function terminal(status: string): boolean {
  return terminalStatuses.some((closed) => closed === status);
}

async function expireOrClean(ctx: JobContext, job: Job): Promise<Job> {
  let current = job;
  if (!terminal(job.status) && Date.parse(job.ref.expiresAt) <= ctx.now().getTime()) {
    const now = ctx.now().toISOString();
    await ctx.db
      .update(importRuns)
      .set({ status: "expired", finishedAt: now, updatedAt: now })
      .where(
        and(ownedJob(ctx.auth.sellerId, job.row.id), inArray(importRuns.status, openStatuses)),
      );
    current = await loadJob(ctx, job.row.id);
  }
  if (terminal(current.status)) await removeEddSnapshot(ctx.files, current.ref);
  return current;
}

export async function sweepEddSnapshots(ctx: Pick<JobContext, "db" | "files">, now: Date) {
  const attemptedAt = now.toISOString();
  const cutoff = new Date(now.getTime() - lifetimeMs).toISOString();
  const rows = await ctx.db
    .select({
      id: importRuns.id,
      sellerId: importRuns.sellerId,
      connectionId: importRuns.connectionId,
      status: importRuns.status,
      updatedAt: importRuns.updatedAt,
    })
    .from(importRuns)
    .where(
      and(
        snapshotJobs(),
        or(
          and(inArray(importRuns.status, terminalStatuses), lt(importRuns.updatedAt, attemptedAt)),
          and(inArray(importRuns.status, openStatuses), lte(importRuns.startedAt, cutoff)),
        ),
      ),
    )
    .orderBy(importRuns.updatedAt, importRuns.id)
    .limit(cleanupBatchSize);

  for (const row of rows) {
    try {
      const [claimed] = await ctx.db
        .update(importRuns)
        .set({
          updatedAt: attemptedAt,
          ...(terminal(row.status) ? {} : { status: "expired", finishedAt: attemptedAt }),
        })
        .where(
          and(
            ownedJob(row.sellerId, row.id),
            eq(importRuns.connectionId, row.connectionId),
            eq(importRuns.status, row.status),
            eq(importRuns.updatedAt, row.updatedAt),
          ),
        )
        .returning({ id: importRuns.id });
      if (claimed) await removeEddSnapshot(ctx.files, row);
    } catch {
      log("warn", "EDD snapshot cleanup attempt failed");
    }
  }
}

async function loadEddSource(ctx: Pick<JobContext, "auth" | "db">, connectionId: string) {
  const [row] = await selectEddSources(ctx.db, ctx.auth.sellerId, eq(connections.id, connectionId));
  const selected = eddSource.safeParse(row);
  if (!selected.success)
    throw new Refusal("not_found", "No registered EDD source with that ID", 404);
  return selected.data;
}

export async function listEddJobs(
  ctx: Pick<JobContext, "auth" | "db">,
  {
    source: connectionId,
    before,
    limit,
  }: {
    source: string;
    before?: string | undefined;
    limit: number;
  },
) {
  await loadEddSource(ctx, connectionId);
  const where = and(
    ownedSnapshotJobs(ctx.auth.sellerId),
    eq(importRuns.connectionId, connectionId),
  );
  const cursor =
    before === undefined
      ? undefined
      : ctx.db
          .select({ startedAt: importRuns.startedAt, id: importRuns.id })
          .from(importRuns)
          .where(and(where, eq(importRuns.id, before)));
  const rows = await ctx.db
    .select({
      id: importRuns.id,
      status: importRuns.status,
      counts: importRuns.counts,
      startedAt: importRuns.startedAt,
      finishedAt: importRuns.finishedAt,
    })
    .from(importRuns)
    .where(and(where, cursor && sql`(${importRuns.startedAt}, ${importRuns.id}) < (${cursor})`))
    .orderBy(desc(importRuns.startedAt), desc(importRuns.id))
    .limit(limit);
  return { jobs: eddJobHistory.array().parse(rows) };
}

export async function reserveEddJob(ctx: JobContext, connectionId: string) {
  admin(ctx);
  const selected = await loadEddSource(ctx, connectionId);

  const id = newId("imp");
  const now = ctx.now().toISOString();
  const report: Metadata = { brandId: selected.brand_id, storeSlug: selected.slug };
  await ctx.db.insert(importRuns).values({
    id,
    sellerId: ctx.auth.sellerId,
    connectionId,
    part,
    source,
    status: "uploading",
    report,
    startedAt: now,
    updatedAt: now,
  });
  return view(await loadJob(ctx, id));
}

export async function uploadEddJob(ctx: JobContext, id: string, upload: Upload) {
  const job = await expireOrClean(ctx, await loadJob(ctx, id));
  if (terminal(job.status)) throw new Refusal("conflict", "This EDD import is already closed", 409);

  const content = await storeEddSnapshot(ctx, job.ref, upload);
  const report = { ...job.metadata, content };
  await ctx.db
    .update(importRuns)
    .set({ status: "ready", report, updatedAt: ctx.now().toISOString() })
    .where(and(ownedJob(ctx.auth.sellerId, id), eq(importRuns.status, "uploading")));

  const current = await expireOrClean(ctx, await loadJob(ctx, id));
  if (terminal(current.status)) return view(current);
  if (current.metadata.content?.sha256 !== content.sha256) {
    throw new Refusal("snapshot_changed", "The stored EDD snapshot does not match the import", 409);
  }
  return view(current);
}

function payload(text: string, connectionId: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Refusal("invalid_input", "The EDD snapshot body is not valid JSON", 400);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Refusal("invalid_input", "The EDD snapshot body must be an object", 400);
  }
  return { ...value, connectionId };
}

function statusAt(job: Job, now: Date): Job["status"] {
  return !terminal(job.status) && Date.parse(job.ref.expiresAt) <= now.getTime()
    ? "expired"
    : job.status;
}

export async function statusOfEddJob(ctx: JobContext, id: string) {
  const job = await loadJob(ctx, id);
  return view({ ...job, status: statusAt(job, ctx.now()) });
}

function tallyCodes(issues: Iterable<{ code: string }>) {
  const counts: Record<string, number> = {};
  for (const { code } of issues) counts[code] = (counts[code] ?? 0) + 1;
  return counts;
}

export async function planEddJob(ctx: JobContext, id: string) {
  const job = await loadJob(ctx, id);
  const status = statusAt(job, ctx.now());
  if (status === "expired") throw new Refusal("not_found", "No available EDD snapshot", 404);
  if (status !== "ready" || !job.metadata.content) {
    throw new Refusal("conflict", "A ready EDD snapshot is required to plan an import", 409);
  }
  const snapshot = await readEddSnapshot(ctx, job.ref, job.metadata.content);
  try {
    const plan = await planEddImportForSeller(ctx, payload(snapshot, job.row.connectionId), {
      expectedSource: {
        connectionId: job.row.connectionId,
        brandId: job.metadata.brandId,
        storeSlug: job.metadata.storeSlug,
      },
      maxMappingQueries: maxEddMappingQueries,
      maxConflictQueries: maxPreflightConflictQueries,
      historyAt: job.row.startedAt,
    });
    if (!eddPlanFitsWriteBudget(ctx, plan, job.row.startedAt)) {
      throw new Refusal("slice_item_limit", "An EDD item exceeds the import limit", 422);
    }
    const skipped = plan.historicalSales.filter((item) => "code" in item);
    return {
      counts: {
        licenses: plan.licenses.length,
        activations: plan.activations.length,
        historicalSales: plan.historicalSales.length - skipped.length,
      },
      issues: tallyCodes(plan.issues),
      billingIssues: tallyCodes(plan.billingIssues),
      historySkipped: tallyCodes(skipped),
    };
  } catch (error) {
    if (error instanceof ZodError) {
      throw new Refusal("invalid_input", "Invalid EDD snapshot envelope", 400);
    }
    if (error instanceof Refusal) throw error;
    throw new Refusal("planning_failed", "The EDD import preflight could not finish", 503, {
      cause: error,
    });
  }
}

export async function advanceEddJob(ctx: JobContext, id: string) {
  const job = await expireOrClean(ctx, await loadJob(ctx, id));
  if (terminal(job.status)) return view(job);
  if (job.status !== "ready" || !job.metadata.content) {
    throw new Refusal("conflict", "Upload the EDD snapshot before continuing", 409);
  }
  // The checkpoint stays, so the import goes on from here once there is room.
  if (
    job.row.cursor === null ||
    cursorSchema.parse(JSON.parse(job.row.cursor)).phase === "entitlements"
  ) {
    await requireLicenseRoom(ctx);
  }
  const provenance: EddWriteProvenance = {
    sellerId: job.row.sellerId,
    connectionId: job.row.connectionId,
    brandId: job.metadata.brandId,
    storeSlug: job.metadata.storeSlug,
    snapshotDigest: job.metadata.content.sha256,
    acceptedAt: job.row.startedAt,
  };
  const previous: EddWriteCheckpoint | undefined = job.row.cursor
    ? { provenance, position: cursorSchema.parse(JSON.parse(job.row.cursor)) }
    : undefined;
  let snapshot: string;
  try {
    snapshot = await readEddSnapshot(ctx, job.ref, job.metadata.content);
  } catch (error) {
    if (error instanceof Refusal && error.status === 404) {
      const current = await expireOrClean(ctx, await loadJob(ctx, id));
      if (terminal(current.status)) return view(current);
    }
    throw error;
  }
  const next = await writeEddImportSliceForSeller(
    ctx,
    payload(snapshot, job.row.connectionId),
    provenance,
    previous,
  );
  if (!next.ok) {
    const current = await loadJob(ctx, id);
    if (current.status !== job.status || current.row.cursor !== job.row.cursor) {
      return view(await expireOrClean(ctx, current));
    }
    throw new Refusal(next.code, "The EDD import could not advance", next.retryable ? 503 : 422);
  }
  const counts = { ...job.row.counts };
  const { phase, applied, skipped, activationIssues } = next.summary;
  counts[phase] = (counts[phase] ?? 0) + applied;
  for (const [code, count] of Object.entries(skipped)) {
    const key = `${phase}:skipped:${code}`;
    counts[key] = (counts[key] ?? 0) + count;
  }
  for (const [code, count] of Object.entries(activationIssues)) {
    const key = `activation:${code}`;
    counts[key] = (counts[key] ?? 0) + count;
  }

  const done = next.checkpoint.position.phase === "complete";
  const now = ctx.now().toISOString();
  await ctx.db
    .update(importRuns)
    .set({
      status: done ? "done" : "ready",
      cursor: JSON.stringify(next.checkpoint.position),
      counts,
      finishedAt: done ? now : null,
      updatedAt: now,
    })
    .where(sameCheckpoint(ctx, job.row));
  return view(await expireOrClean(ctx, await loadJob(ctx, id)));
}
