import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { importRuns } from "../db/schema";
import {
  type Counts,
  closeRun,
  openRun,
  type Part,
  parts,
  planCatalog,
  planFiles,
  type Report,
  runCatalog,
  runFiles,
  type Session,
} from "../providers/lemonsqueezy/import";
import {
  planRecords,
  runCustomers,
  runLicenses,
  runPayments,
  runSubscriptions,
} from "../providers/lemonsqueezy/import-keys";
import { withReleaseFileWrite } from "../releases/pause";
import { lemonSqueezyFor } from "./connections";

const runners: Record<
  Part,
  (
    s: Session,
    counts: Counts,
    report: Report,
    run: typeof importRuns.$inferSelect,
  ) => Promise<boolean>
> = {
  catalog: runCatalog,
  files: runFiles,
  customers: runCustomers,
  payments: runPayments,
  subscriptions: runSubscriptions,
  licenses: runLicenses,
};

import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { findPaymentConnection, id } from "./shared";

const budgetMs = 20_000;
const part = z.enum(parts);

const common = {
  connection: id("connection"),
  parts: z
    .array(part)
    .min(1)
    .default([...parts])
    .describe(
      "run in this order: catalog maps products and creates plans, files imports every zip, customers, payments (orders and invoices), subscriptions, licenses (keys with their activations)",
    ),
  products: z
    .record(z.string().regex(/^\d+$/), z.string().min(1).max(80))
    .default({})
    .describe(
      "Lemon Squeezy product id → Ownkey product id or slug, where the automatic match fails",
    ),
};

const runOut = z.object({
  id: z.string(),
  connection_id: z.string(),
  part: z.string(),
  status: z.string(),
  counts: z.record(z.string(), z.number()),
  report: z.unknown(),
  error: z.string().nullable(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
});

function toRun(row: typeof importRuns.$inferSelect): z.input<typeof runOut> {
  return {
    id: row.id,
    connection_id: row.connectionId,
    part: row.part,
    status: row.status,
    counts: row.counts,
    report: row.report,
    error: row.error,
    started_at: row.startedAt,
    finished_at: row.finishedAt,
  };
}

async function session(
  ctx: OpContext,
  input: { connection: string; products: Record<string, string> },
): Promise<Session> {
  const connection = await findPaymentConnection(ctx, input.connection);
  if (connection.provider !== "lemonsqueezy") {
    throw new Refusal("invalid_input", "This is not a Lemon Squeezy connection", 400);
  }
  return {
    ctx,
    connection,
    client: await lemonSqueezyFor(ctx, connection),
    map: input.products,
    deadline: Date.now() + budgetMs,
    waitSeconds: null,
  };
}

function ordered(wanted: Part[]): Part[] {
  return parts.filter((p) => wanted.includes(p));
}

export const importOps = [
  defineOp({
    name: "imports.lemonsqueezy.plan",
    summary:
      "Dry run of a Lemon Squeezy import: how its products map to Ownkey products, the plans it would create, and the files it would import. Writes nothing.",
    scope: "admin",
    input: z.object(common),
    output: z.object({
      catalog: z.unknown().nullable(),
      files: z.unknown().nullable(),
      records: z
        .record(z.string(), z.int())
        .nullable()
        .describe(
          "how many of each record the customers, payments, subscriptions and licenses parts read",
        ),
    }),
    http: { method: "POST", path: "/v1/imports/lemonsqueezy/plan" },
    handler: async (ctx, input) => {
      const s = await session(ctx, input);
      const wanted = ordered(input.parts);
      return {
        catalog: wanted.includes("catalog") ? await planCatalog(s) : null,
        files: wanted.includes("files") ? await planFiles(s) : null,
        records: wanted.some((p) => p !== "catalog" && p !== "files") ? await planRecords(s) : null,
      };
    },
  }),
  defineOp({
    name: "imports.lemonsqueezy.run",
    summary:
      "Run a Lemon Squeezy import in parts (catalog, files, customers, payments, subscriptions, licenses), for up to about 20 seconds per call. Call again until done is true; a part that is done is skipped. With rerun, finished parts start over: a rerun creates nothing new.",
    scope: "admin",
    input: z.object({
      ...common,
      rerun: z
        .boolean()
        .default(false)
        .describe("start the parts that are done again; send it on the first call only"),
    }),
    output: z.object({
      done: z.boolean(),
      wait_seconds: z
        .int()
        .nullable()
        .describe("when set, the provider asked to wait this long before the next call"),
      runs: z.array(runOut),
    }),
    http: { method: "POST", path: "/v1/imports/lemonsqueezy/run" },
    handler: async (ctx, input) => {
      const s = await session(ctx, input);
      const wanted = ordered(input.parts);
      const run = () => runImport(s, wanted, input.rerun);
      return wanted.includes("files") ? withReleaseFileWrite(ctx.files, run) : run();
    },
  }),
  defineOp({
    name: "imports.status",
    summary: "List the import runs of a connection, newest first, with their counts and report.",
    scope: "read",
    input: z.object({ connection: id("connection") }),
    output: z.object({ runs: z.array(runOut) }),
    http: { method: "GET", path: "/v1/imports" },
    handler: async (ctx, input) => {
      const connection = await findPaymentConnection(ctx, input.connection);
      const rows = await ctx.db
        .select()
        .from(importRuns)
        .where(
          and(
            eq(importRuns.connectionId, connection.id),
            eq(importRuns.sellerId, ctx.auth.sellerId),
          ),
        )
        .orderBy(desc(importRuns.startedAt))
        .limit(50);
      return { runs: rows.map(toRun) };
    },
  }),
];

async function runImport(s: Session, wanted: Part[], rerun: boolean) {
  const { ctx } = s;
  const runs: z.input<typeof runOut>[] = [];
  // A rerun opens a run for every requested part at once, so the calls that continue it
  // find them running instead of the previous runs done.
  if (rerun) for (const p of wanted) await openRun(s, p);
  for (const p of wanted) {
    const [last] = await ctx.db
      .select()
      .from(importRuns)
      .where(and(eq(importRuns.connectionId, s.connection.id), eq(importRuns.part, p)))
      .orderBy(desc(importRuns.startedAt), desc(importRuns.id))
      .limit(1);
    if (last?.status === "done" && !rerun) {
      runs.push(toRun(last));
      continue;
    }
    const run = await openRun(s, p);
    const counts: Counts = { ...run.counts };
    const report = (run.report as Report | null) ?? { unmapped: [], unplaced: [], failed: [] };
    const runPart = runners[p];
    if (p === "files") {
      report.unplaced = [];
      report.failed = [];
      delete report.rate_limited;
    }
    if (p === "catalog") {
      for (const name of Object.keys(counts)) delete counts[name];
      report.unmapped = [];
    }
    let finished = false;
    try {
      finished = await runPart(s, counts, report, run);
      if (p === "files") {
        counts.files_failed = report.failed.length;
        counts.files_unplaced = report.unplaced.length;
      }
      await closeRun(s, run.id, counts, report, finished, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await closeRun(s, run.id, counts, report, false, message);
      throw error;
    }
    const [row] = await ctx.db.select().from(importRuns).where(eq(importRuns.id, run.id));
    if (row) runs.push(toRun(row));
    if (!finished) return { done: false, wait_seconds: s.waitSeconds, runs };
  }
  return { done: true, wait_seconds: null, runs };
}
