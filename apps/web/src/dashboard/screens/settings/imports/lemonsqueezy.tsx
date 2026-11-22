import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../../../shared/errors.ts";
import { formatDateTime } from "../../../../shared/format.ts";
import type { Output } from "../../../api.ts";
import { Drawer, useBusyAction, WriteButton } from "../../../kit/index.ts";
import { queryClient, useOpMutation } from "../../../query.ts";
import { LoadFailure } from "../../customers/load-failure.tsx";
import { LegacyNotice } from "./lemon-connection.tsx";
import { DryRun, History, ProgressRows } from "./lemon-report.tsx";
import {
  countsSummary,
  importProgress,
  importStatusKey,
  orderRuns,
  useImportStatus,
} from "./progress.ts";

type Connection = Output<"connections.list">["connections"][number];
type Report = Output<"imports.lemonsqueezy.plan">;
type Loop = { phase: "calling" | "pausing" } | { phase: "waiting"; seconds: number };

const unreachable = "Ownkey could not be reached. Check your connection, then continue.";

function importError(error: unknown) {
  return error instanceof TypeError || (error instanceof ApiError && error.status === 0)
    ? new Error(unreachable)
    : error;
}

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
  const progress = importProgress(runs);
  const finished = !progress.next;
  const current = progress.next ?? (loop ? progress.rows[0] : undefined);
  const continuation = runs.length > 0 || attempted;

  async function dryRun() {
    const result = await action.run(async () => {
      try {
        return await plan.mutateAsync({ connection: id });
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
      let rerun = finished;
      try {
        while (!active.signal.aborted) {
          setLoop({ phase: "calling" });
          const result = await run.mutateAsync({ connection: id, ...(rerun && { rerun: true }) });
          const key = importStatusKey(id);
          if (rerun && !result.done) {
            // The first rerun call opens later parts before it returns rows for them.
            await status.refetch();
          } else {
            await queryClient.cancelQueries({ queryKey: key, exact: true });
            queryClient.setQueryData<Output<"imports.status">>(key, (previous) => {
              const merged = new Map(previous?.runs.map((run) => [run.id, run]));
              for (const run of result.runs) merged.set(run.id, run);
              return { runs: orderRuns([...merged.values()]).slice(0, 50) };
            });
          }
          rerun = false;
          if (result.done || active.signal.aborted) break;
          if (result.wait_seconds && result.wait_seconds > 0) {
            await waitForProvider(result.wait_seconds, active.signal, (seconds) =>
              setLoop({ phase: "waiting", seconds }),
            );
          }
        }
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
  const runLabel = finished ? "Import again" : continuation ? "Continue import" : "Run import";
  const showRun = continuation || Boolean(report);
  const summary = current?.run && countsSummary(current.run);

  let message = "Start with a dry run. It reads the store and changes nothing.";
  if (loop?.phase === "waiting") {
    message = `Lemon Squeezy asked Ownkey to wait. Continuing in ${loop.seconds} s.`;
  } else if (loop && current) {
    message = `Importing ${current.label.toLowerCase()}…${summary ? ` ${summary}` : ""}`;
  } else if (finished && progress.finishedAt) {
    message = `Imported ${formatDateTime(progress.finishedAt)}. Import again to pick up changes in Lemon Squeezy. Nothing is created twice.`;
  } else if (continuation && current) {
    message = `Stopped at ${current.label}. Continue to pick up where it stopped.`;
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
        status.data && (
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
        <p className="text-muted" role="status">
          Loading imports…
        </p>
      )}
    </Drawer>
  );
}
