import { useContext, useEffect, useRef, useState } from "react";
import { formatDateTime } from "../../../../shared/format.ts";
import type { Output } from "../../../api.ts";
import { count, Drawer, RoleContext, useBusyAction, WriteButton } from "../../../kit/index.ts";
import { Skeleton } from "../../../kit/skeleton.tsx";
import { useOpMutation } from "../../../query.ts";
import { LoadFailure } from "../../customers/load-failure.tsx";
import { importError } from "./import-error.ts";
import { LegacyNotice } from "./lemon-connection.tsx";
import { driveLemonImport } from "./lemon-loop.ts";
import { LemonReconciliation } from "./lemon-reconciliation.tsx";
import { DryRun, History, ProgressRows } from "./lemon-report.tsx";
import {
  countsSummary,
  failureReason,
  importProgress,
  skippedFiles,
  useImportStatus,
} from "./progress.ts";

type Connection = Output<"connections.list">["connections"][number];
type Report = Output<"imports.lemonsqueezy.plan">;
type Loop = { phase: "calling" | "pausing" } | { phase: "waiting"; seconds: number };

function waitForProvider(seconds: number, signal: AbortSignal, tick: (seconds: number) => void) {
  const ends = Date.now() + seconds * 1000;
  return new Promise<void>((resolve) => {
    function finish() {
      clearInterval(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    const timer = setInterval(() => {
      const remaining = Math.ceil((ends - Date.now()) / 1000);
      if (remaining <= 0) finish();
      else tick(remaining);
    }, 200);
    signal.addEventListener("abort", finish, { once: true });
    tick(seconds);
  });
}

export function LemonSqueezyImport({
  connection,
  brand,
  legacyError,
  onClose,
}: {
  connection: Connection;
  brand: string;
  legacyError: string | undefined;
  onClose: () => void;
}) {
  const id = connection.id;
  const { canWrite } = useContext(RoleContext);
  const status = useImportStatus(id);
  const plan = useOpMutation("imports.lemonsqueezy.plan", { invalidates: [] });
  const run = useOpMutation("imports.lemonsqueezy.run", { invalidates: [] });
  const action = useBusyAction();
  const [report, setReport] = useState<Report>();
  const [attempted, setAttempted] = useState(false);
  const [loop, setLoop] = useState<Loop>();
  const controller = useRef<AbortController>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const runs = status.data?.runs ?? [];
  const progress = importProgress(status.data?.phases ?? []);
  const finished = Boolean(progress.finishedAt);
  const current = progress.next ?? (loop ? progress.rows[0] : undefined);
  const continuation = runs.length > 0 || attempted;

  async function dryRun() {
    const result = await action.run(async () => {
      try {
        const parts = progress.included.map(({ part }) => part);
        return await plan.mutateAsync({ connection: id, ...(parts.length && { parts }) });
      } catch (error) {
        throw importError(error);
      }
    });
    if (result.ok) setReport(result.value);
  }

  async function runImport() {
    await action.run(async () => {
      const active = new AbortController();
      controller.current = active;
      setAttempted(true);
      let rerun = progress.failed?.run?.status === "done";
      const parts = progress.included.map(({ part }) => part);
      try {
        await driveLemonImport(
          active.signal,
          async () => {
            setLoop({ phase: "calling" });
            const result = await run.mutateAsync({
              connection: id,
              ...(parts.length && { parts }),
              ...(rerun && { rerun: true }),
            });
            await status.refetch();
            rerun = false;
            return result;
          },
          (wait) =>
            waitForProvider(wait, active.signal, (seconds) =>
              setLoop({ phase: "waiting", seconds }),
            ),
        );
      } catch (error) {
        await status.refetch();
        throw importError(error);
      } finally {
        controller.current = null;
        setLoop(undefined);
      }
    });
  }

  function pause() {
    controller.current?.abort();
    if (loop?.phase === "calling") setLoop({ phase: "pausing" });
  }

  const dryLabel = !continuation && report ? "Dry run again" : "Dry run";
  const runLabel = continuation ? "Continue import" : "Run import";
  const showRun = continuation || Boolean(report);
  const summary = current?.run && countsSummary(current.run);
  const files = progress.rows.find(({ part }) => part === "files")?.run;
  const skipped = files ? skippedFiles(files) : 0;

  let message = "Start with a dry run. It reads the store and changes nothing.";
  if (loop?.phase === "waiting") {
    message = `Lemon Squeezy asked Ownkey to wait. Continuing in ${loop.seconds} s.`;
  } else if (loop && current) {
    message = `Importing ${current.label.toLowerCase()}…${summary ? ` ${summary}` : ""}`;
  } else if (finished) {
    message = "Import finished.";
    if (progress.filesSkipped) message += " Files were skipped.";
    else if (skipped)
      message += ` ${count(skipped, "file")} ${skipped === 1 ? "was" : "were"} skipped.`;
  } else if (progress.failed) {
    const failed = progress.failed;
    message = `${failed.label} failed. ${failureReason(failed)} Continue to retry from ${failed.label}.`;
  } else if (progress.stalled) {
    const stalled = progress.stalled;
    message = stalled.last_progress_at
      ? `No progress at ${stalled.label} since ${formatDateTime(stalled.last_progress_at)}. Continue to pick up where it stopped.`
      : `${stalled.label} stalled. Continue to pick up where it stopped.`;
  } else if (continuation && current) {
    message = `Paused at ${current.label}. Continue to pick up where it stopped.`;
  }

  return (
    <Drawer
      title="Import from Lemon Squeezy"
      rest={`${brand}, store ${connection.external_store_id}`}
      onClose={() => {
        controller.current?.abort();
        onClose();
      }}
      footer={
        canWrite &&
        status.data &&
        (!finished || loop) && (
          <>
            {action.error && (
              <p className="ok-error min-w-0 flex-1 basis-[200px] wrap-anywhere" role="alert">
                {action.error}
              </p>
            )}
            <div className="ml-auto flex flex-wrap justify-end gap-2">
              {loop ? (
                <WriteButton busy={loop.phase === "pausing"} busyLabel="Pausing…" onClick={pause}>
                  Pause
                </WriteButton>
              ) : (
                <>
                  <WriteButton
                    variant={showRun ? "secondary" : "primary"}
                    busy={action.busy}
                    busyLabel="Reading the store…"
                    onClick={() => void dryRun()}
                  >
                    {dryLabel}
                  </WriteButton>
                  {showRun && (
                    <WriteButton
                      variant="primary"
                      disabled={action.busy}
                      onClick={() => void runImport()}
                    >
                      {runLabel}
                    </WriteButton>
                  )}
                </>
              )}
            </div>
          </>
        )
      }
    >
      {connection.state === "active" && <LegacyNotice connection={id} initialError={legacyError} />}
      {status.data ? (
        <>
          <p className="text-muted" role="status">
            {message}
          </p>
          {loop && (
            <p className="mt-1 text-[13px] text-muted">
              Keep this panel open. Closing it pauses the import.
            </p>
          )}
          {(runs.length > 0 || loop) && (
            <ProgressRows progress={progress} looping={Boolean(loop)} />
          )}
          {report && <DryRun report={report} />}
          {runs.length > 0 && <History runs={runs} />}
        </>
      ) : status.error ? (
        <LoadFailure error={status.error} retry={() => void status.refetch()} />
      ) : (
        <Skeleton label="Loading imports…" />
      )}
      <LemonReconciliation key={id} connection={id} />
    </Drawer>
  );
}
