import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { trialLicenseLimit } from "../billing/trial-limits";
import { importRuns } from "../db/schema";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import { LemonSqueezyRateLimited, LemonSqueezyUnreachable } from "../providers/lemonsqueezy/client";
import {
  type Counts,
  closeRun,
  emptyReport,
  openRun,
  type Part,
  parts,
  planCatalog,
  planFiles,
  type Report,
  runCatalog,
  runFiles,
  type Session,
  waitForLemonSqueezy,
} from "../providers/lemonsqueezy/import";
import {
  planRecords,
  runCustomers,
  runLicenses,
  runPayments,
  runSubscriptions,
} from "../providers/lemonsqueezy/import-keys";
import { withQuotaFileWrite } from "../releases/quota";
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

const phaseOut = z.object({
  part,
  status: z.enum(["done", "skipped", "not_selected", "not_started", "paused", "stalled", "failed"]),
  run: runOut.nullable(),
  last_progress_at: z.string().nullable(),
  failure: z.enum(["unauthorized", "provider", "trial_limit", "internal"]).nullable(),
});

type Run = typeof importRuns.$inferSelect;
type Phase = z.input<typeof phaseOut>;

function selectedParts(run: Run | undefined) {
  return (run?.report as Report | null | undefined)?.selected_parts;
}

function phasesOf(latest: Run[]): Phase[] {
  const rows = new Map(latest.map((run) => [run.part, run]));
  const selected = selectedParts(latest[0]);
  const omittedFiles =
    !rows.has("files") &&
    !selected?.includes("files") &&
    (latest.some((run) => {
      const requested = selectedParts(run);
      return requested?.length === parts.length - 1 && !requested.includes("files");
    }) ||
      parts.every((p) => p === "files" || rows.get(p)?.status === "done"));
  return parts.map((p) => {
    const run = rows.get(p);
    const report = run?.report as Report | null | undefined;
    const phase = {
      part: p,
      run: run ? toRun(run) : null,
      last_progress_at: report?.last_progress_at ?? null,
      failure: null,
    };
    if (!run) {
      const status =
        p === "files" && omittedFiles
          ? "skipped"
          : (selected?.includes(p) ?? latest.length > 0)
            ? "not_started"
            : "not_selected";
      return { ...phase, status };
    }
    if (run.status === "failed" || (run.status === "done" && (run.counts.files_failed ?? 0) > 0)) {
      const failure =
        (run.error?.startsWith(trialLicenseLimit) ? "trial_limit" : report?.failure) ??
        (run.error === "Lemon Squeezy refused the API key"
          ? "unauthorized"
          : run.error?.startsWith("Lemon Squeezy answered ")
            ? "provider"
            : "internal");
      return { ...phase, status: "failed", failure };
    }
    if (run.status === "done") return { ...phase, status: "done" };
    if (report?.stalled) return { ...phase, status: "stalled" };
    return { ...phase, status: report?.pending ? "not_started" : "paused" };
  });
}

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
    advanced: false,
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
      progress: z
        .enum(["done", "advanced", "waiting", "stalled"])
        .describe(
          "whether to continue, wait for the provider, or stop because the part did not advance",
        ),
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
      return wanted.includes("files") ? withQuotaFileWrite(ctx, run) : run();
    },
  }),
  defineOp({
    name: "imports.status",
    summary: "List the import runs of a connection, newest first, with their counts and report.",
    scope: "read",
    input: z.object({ connection: id("connection") }),
    output: z.object({ runs: z.array(runOut), phases: z.array(phaseOut).optional() }),
    http: { method: "GET", path: "/v1/imports" },
    handler: async (ctx, input) => {
      const connection = await findPaymentConnection(ctx, input.connection);
      const filter = and(
        eq(importRuns.connectionId, connection.id),
        eq(importRuns.sellerId, ctx.auth.sellerId),
      );
      const history = ctx.db
        .select()
        .from(importRuns)
        .where(filter)
        .orderBy(desc(importRuns.startedAt))
        .limit(50);
      if (connection.provider !== "lemonsqueezy") return { runs: (await history).map(toRun) };
      const latest = ctx.db
        .select()
        .from(importRuns)
        .where(
          inArray(
            importRuns.id,
            sql`(SELECT id FROM (
              SELECT id, row_number() OVER (
                PARTITION BY part ORDER BY started_at DESC, id DESC
              ) AS position
              FROM import_runs WHERE ${filter}
            ) WHERE position = 1)`,
          ),
        )
        .orderBy(desc(importRuns.updatedAt), desc(importRuns.startedAt), desc(importRuns.id));
      const [rows, current] = await ctx.db.batch([history, latest]);
      return { runs: rows.map(toRun), phases: phasesOf(current) };
    },
  }),
];

async function claimStore(s: Session, wanted: Part[]) {
  const { ctx, connection } = s;
  const { sellerId } = ctx.auth;
  const store = connection.externalStoreId;
  if (!store) throw new Refusal("invalid_input", "This connection has no Lemon Squeezy store", 400);
  const runsForStore = sql`
    FROM import_runs r JOIN connections c ON c.id = r.connection_id
    WHERE r.seller_id = ${sellerId} AND r.source = 'lemonsqueezy'
      AND c.seller_id = ${sellerId} AND c.provider = 'lemonsqueezy'
      AND ltrim(c.external_store_id, '0') = ltrim(${store}, '0')
  `;
  const id = newId("imp");
  const report = JSON.stringify({ ...emptyReport(), selected_parts: wanted, pending: true });
  // SQLite serializes this conditional insert with other writers to the same database.
  const [inserted, owner] = await ctx.d1.batch<{ connection_id: string }>([
    statement(
      ctx.d1,
      sql`INSERT INTO import_runs (id, seller_id, connection_id, source, part, status, started_at, report)
          SELECT ${id}, ${sellerId}, ${connection.id}, 'lemonsqueezy', ${wanted[0]}, 'running',
            ${ctx.now().toISOString()}, ${report}
          WHERE NOT EXISTS (SELECT 1 ${runsForStore})
          RETURNING connection_id`,
    ),
    statement(
      ctx.d1,
      sql`SELECT r.connection_id ${runsForStore} ORDER BY r.started_at, r.id LIMIT 1`,
    ),
  ]);
  if ((inserted?.results[0] ?? owner?.results[0])?.connection_id !== connection.id) {
    throw new Refusal(
      "conflict",
      "This Lemon Squeezy store was imported through another connection.",
      409,
    );
  }
}

async function runImport(s: Session, wanted: Part[], rerun: boolean) {
  const { ctx } = s;
  const runs: z.input<typeof runOut>[] = [];
  await claimStore(s, wanted);
  // A rerun opens a run for every requested part at once, so the calls that continue it
  // find them running instead of the previous runs done.
  if (rerun) for (const p of wanted) await openRun(s, p, wanted);
  let completedPart = false;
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
    if (completedPart && Date.now() > s.deadline) {
      return { done: false, progress: "advanced", wait_seconds: null, runs } as const;
    }
    const run = await openRun(s, p, wanted);
    const counts: Counts = { ...run.counts };
    const report = (run.report as Report | null) ?? emptyReport();
    report.selected_parts = wanted;
    delete report.pending;
    delete report.stalled;
    delete report.rate_limited;
    s.advanced = false;
    const runPart = runners[p];
    if (p === "files") {
      report.unplaced = [];
      report.failed = [];
    }
    if (p === "catalog") {
      for (const name of Object.keys(counts)) delete counts[name];
      report.unmapped = [];
    }
    let finished: boolean;
    try {
      finished = await runPart(s, counts, report, run);
    } catch (cause) {
      const error =
        cause instanceof LemonSqueezyUnreachable
          ? new Refusal("provider_error", cause.message, 502)
          : cause;
      if (error instanceof LemonSqueezyRateLimited) {
        finished = waitForLemonSqueezy(s, report, error);
      } else {
        report.failure =
          error instanceof Refusal && error.code === "provider_unauthorized"
            ? "unauthorized"
            : error instanceof Refusal && error.code === "provider_error"
              ? "provider"
              : "internal";
        const message = error instanceof Error ? error.message : String(error);
        await closeRun(s, run.id, counts, report, false, message);
        throw error;
      }
    }
    if (p === "files") {
      counts.files_failed = report.failed.length;
      counts.files_unplaced = report.unplaced.length;
      s.advanced = ["files_imported", "files_skipped_draft"].some(
        (key) => (counts[key] ?? 0) > (run.counts[key] ?? 0),
      );
    }
    const advanced = completedPart || s.advanced || finished;
    const progress = s.waitSeconds !== null ? "waiting" : advanced ? "advanced" : "stalled";
    if (s.advanced || finished) report.last_progress_at = ctx.now().toISOString();
    if (progress === "stalled") report.stalled = true;
    await closeRun(s, run.id, counts, report, finished, null);
    const [row] = await ctx.db.select().from(importRuns).where(eq(importRuns.id, run.id));
    if (row) runs.push(toRun(row));
    if (!finished) return { done: false, progress, wait_seconds: s.waitSeconds, runs } as const;
    completedPart = true;
  }
  return { done: true, progress: "done", wait_seconds: null, runs } as const;
}
