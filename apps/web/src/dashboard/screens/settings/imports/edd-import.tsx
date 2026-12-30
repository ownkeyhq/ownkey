import { type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { ApiError, errorText } from "../../../../shared/errors.ts";
import { type Output, read, upload } from "../../../api.ts";
import { Button as ButtonPrimitive } from "../../../components/ui/button.tsx";
import {
  Button,
  CopyButton,
  Drawer,
  Empty,
  Field,
  Input,
  Mono,
  RoleContext,
  Section,
  Status,
  useBusyAction,
  WriteButton,
} from "../../../kit/index.ts";
import { Skeleton } from "../../../kit/skeleton.tsx";
import { handleError, queryClient, useOp, useOpMutation } from "../../../query.ts";
import { LoadFailure } from "../../customers/load-failure.tsx";
import { formatBytes } from "../../products/format-bytes.ts";
import { EddHistory, eddHistoryKey } from "./edd-history.tsx";
import { EddCounts, EddPreflight, EddTimeLeft } from "./edd-report.tsx";
import { importError } from "./import-error.ts";

type Receipt = Output<"imports.edd.status">;
type Attempt = { controller: AbortController; job: string | undefined };

const fileLimit = 10 * 1024 * 1024;
const exportCommand = `umask 077
export_dir=$(mktemp -d) || exit
wp --path=/path/to/wordpress --skip-plugins --skip-themes \\
  eval-file /private/path/to/export.php --use-include > "$export_dir/edd-export.json"`;

function statusKey(job: string) {
  return ["imports.edd.status", { job }] as const;
}

async function saveReceipt(receipt: Receipt) {
  const key = statusKey(receipt.id);
  await queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData(key, receipt);
}

function refusalMessage(error: unknown) {
  const failure = importError(error);
  if (failure instanceof ApiError && failure.status !== 503) return errorText(failure);
  return failure instanceof Error && failure.message ? failure.message : errorText(failure);
}

function permanent(error: unknown) {
  return (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    // The import goes on once the seller has a paid plan, or a minute later.
    error.code !== "trial_license_limit" &&
    error.status !== 429
  );
}

export function EddImport({
  source,
  slug,
  brand,
  job: requestedJob,
  onClose,
  setJob,
}: {
  source: string;
  slug: string;
  brand: string;
  job: string | undefined;
  onClose: () => void;
  setJob: (job?: string) => Promise<void>;
}) {
  const { canWrite } = useContext(RoleContext);
  const job = canWrite ? requestedJob : undefined;
  const status = useOp(...statusKey(job ?? ""), { enabled: Boolean(job) });
  const receipt = job ? status.data : undefined;
  const plan = useOp(
    "imports.edd.plan",
    { job: job ?? "" },
    {
      enabled: receipt?.status === "ready" && status.isSuccess && !status.isFetching,
      retry: false,
      refetchOnWindowFocus: false,
    },
  );
  const reserve = useOpMutation("imports.edd.reserve", { invalidates: [] });
  const advance = useOpMutation("imports.edd.run", { invalidates: [] });
  const action = useBusyAction();
  const [file, setFile] = useState<File>();
  const [loaded, setLoaded] = useState(0);
  const [loop, setLoop] = useState<"running" | "pausing">();
  const [attempted, setAttempted] = useState<string>();
  const [blocked, setBlocked] = useState<string>();
  const active = useRef<Attempt>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const details = useRef<HTMLElement>(null);
  useEffect(() => () => active.current?.controller.abort(), []);
  useEffect(() => {
    const attempt = active.current;
    if (attempt?.job && attempt.job !== job) attempt.controller.abort();
  }, [job]);

  const refetchStatus = status.refetch;
  const refresh = useCallback(() => void refetchStatus(), [refetchStatus]);
  const oversized = file !== undefined && file.size > fileLimit;

  function stop() {
    active.current?.controller.abort();
  }

  function selectJob(next?: string) {
    if (action.busy || !canWrite || next === job) return;
    setFile(undefined);
    if (fileInput.current) fileInput.current.value = "";
    action.setError(null);
    details.current?.focus();
    void setJob(next);
  }

  function refreshHistory() {
    void queryClient.invalidateQueries({ queryKey: eddHistoryKey(source) });
  }

  async function uploadFile() {
    if (!file || oversized || !canWrite) return;
    await action.run(async () => {
      const controller = new AbortController();
      const attempt = { controller, job };
      active.current = attempt;
      setLoaded(0);
      try {
        if (!attempt.job) {
          const reserved = await reserve.mutateAsync({ source });
          if (controller.signal.aborted) return;
          attempt.job = reserved.id;
          await saveReceipt(reserved);
          if (controller.signal.aborted) return;
          await setJob(reserved.id);
        }
        const uploaded = await upload("imports.edd.upload", { job: attempt.job }, file, {
          onProgress: setLoaded,
          signal: controller.signal,
        });
        await saveReceipt(uploaded);
        setFile(undefined);
      } catch (error) {
        if (controller.signal.aborted) return;
        handleError(error);
        if (attempt.job) {
          const key = statusKey(attempt.job);
          await queryClient
            .fetchQuery({ queryKey: key, queryFn: () => read(...key), retry: false })
            .catch(() => undefined);
        }
        throw new Error(refusalMessage(error));
      } finally {
        active.current = null;
        refreshHistory();
      }
    });
  }

  async function runImport() {
    if (
      !job ||
      !canWrite ||
      status.isFetching ||
      !status.isSuccess ||
      plan.isFetching ||
      !plan.isSuccess
    )
      return;
    await action.run(async () => {
      const controller = new AbortController();
      active.current = { controller, job };
      setAttempted(job);
      setLoop("running");
      try {
        while (!controller.signal.aborted) {
          const next = await advance.mutateAsync({ job });
          await saveReceipt(next);
          if (next.status !== "ready") break;
        }
      } catch (error) {
        if (permanent(error)) setBlocked(job);
        // A 429 left the import as it was, and asking again would get another one.
        if (!(error instanceof ApiError && error.status === 429)) await refetchStatus();
        throw new Error(refusalMessage(error));
      } finally {
        active.current = null;
        setLoop(undefined);
        refreshHistory();
      }
    });
  }

  function pause() {
    stop();
    setLoop("pausing");
  }

  const newImportButton = (variant: "primary" | "secondary" = "secondary") => (
    <WriteButton variant={variant} onClick={() => selectJob()}>
      Start a new import
    </WriteButton>
  );
  let body: ReactNode;
  let buttons: ReactNode;
  let error = action.error;

  const checkingReadyJob = status.isFetching && receipt?.status === "ready";
  if (job && (!receipt || (!action.busy && (status.isError || checkingReadyJob)))) {
    if (status.isFetching) {
      body = (
        <p className="text-muted" role="status">
          Checking import…
        </p>
      );
    } else if (status.error instanceof ApiError && status.error.status === 404) {
      body = <Empty title="This import was not found" action={newImportButton("primary")} />;
    } else if (status.error instanceof ApiError && status.error.status === 403) {
      body = <Empty title="Only an owner or admin can open EDD imports" />;
    } else if (status.error) {
      body = <LoadFailure error={status.error} retry={refresh} />;
      buttons = newImportButton();
    } else {
      body = <Skeleton label="Loading imports…" />;
    }
  } else if (!receipt || receipt.status === "uploading") {
    body = (
      <>
        <p className="text-muted">
          Export your EDD store first: run the exporter with WP-CLI on your server or on a private
          copy of its database. Keep the script and the export outside the web root, because the
          export holds license keys and customer details. On multisite, add your store's{" "}
          <Mono>--url</Mono>. Use the export only when the command exits with status 0.
        </p>
        <pre className="overflow-x-auto rounded-input border border-border px-3 py-2 font-mono text-[13px]">
          {exportCommand}
        </pre>
        <div className="flex flex-wrap items-center gap-2">
          {canWrite && (
            <ButtonPrimitive variant="secondary" size="sm" asChild>
              <a href="/app/imports/edd/export.php" download>
                Download export.php
              </a>
            </ButtonPrimitive>
          )}
          <CopyButton value={exportCommand} label="Copy command" />
        </div>
        <p className="text-muted">
          Choose the envelope: one JSON file with the EDD export and your mappings, up to 10 MB.
          Ownkey keeps it private and deletes it 24 hours after the import starts.
        </p>
        <Field label="Envelope" error={oversized ? "This file is larger than 10 MB." : undefined}>
          {(attrs) => (
            <Input
              {...attrs}
              ref={fileInput}
              type="file"
              accept=".json,application/json"
              disabled={action.busy || !canWrite}
              onChange={(event) => {
                setFile(event.target.files?.[0]);
                action.setError(null);
              }}
            />
          )}
        </Field>
        {action.busy && file && <UploadProgress loaded={loaded} total={file.size} />}
      </>
    );
    buttons = (
      <>
        {job && !action.busy && newImportButton()}
        <WriteButton
          variant="primary"
          busy={action.busy}
          busyLabel="Uploading…"
          disabled={!file || oversized || status.isFetching}
          onClick={() => void uploadFile()}
        >
          {error ? "Try again" : "Upload"}
        </WriteButton>
      </>
    );
  } else if (receipt.status === "done") {
    error = null;
    body = (
      <>
        <p className="text-muted" role="status">
          Import finished.
        </p>
        <EddCounts counts={receipt.counts} />
      </>
    );
    buttons = (
      <>
        {newImportButton()}
        <Button
          variant="primary"
          onClick={() => {
            void setJob();
            onClose();
          }}
        >
          Done
        </Button>
      </>
    );
  } else if (receipt.status === "expired") {
    error = null;
    body = (
      <>
        <p role="status">
          <Status tone="muted">Expired</Status>
        </p>
        <p className="text-muted">
          This import expired. Ownkey deletes the file 24 hours after the import starts. Start a new
          import and upload the file again.
        </p>
      </>
    );
    buttons = newImportButton("primary");
  } else if (loop) {
    body = (
      <>
        <p className="text-muted" role="status">
          {receipt.phase === "history"
            ? "Importing payment history…"
            : "Importing licenses and sites…"}
        </p>
        <EddCounts counts={receipt.counts} />
        <p className="text-[13px] text-muted">
          Keep this panel open. Closing it pauses the import.
        </p>
      </>
    );
    buttons = (
      <Button busy={loop === "pausing"} busyLabel="Pausing…" onClick={pause}>
        Pause
      </Button>
    );
  } else {
    const continuation =
      attempted === job || receipt.phase === "history" || Object.keys(receipt.counts).length > 0;
    body = (
      <>
        {continuation && Object.values(receipt.counts).some((value) => value > 0) && (
          <Section title="Imported so far">
            <EddCounts counts={receipt.counts} />
          </Section>
        )}
        {plan.data ? (
          <EddPreflight plan={plan.data} />
        ) : !plan.error ? (
          <p className="text-muted" role="status">
            Checking the file…
          </p>
        ) : null}
      </>
    );
    if (plan.error) error ??= refusalMessage(plan.error);
    buttons =
      blocked === job || (plan.error && permanent(plan.error)) ? (
        newImportButton()
      ) : plan.isFetching ? null : plan.error ? (
        <>
          {newImportButton()}
          <Button variant="primary" onClick={() => void plan.refetch()}>
            Try again
          </Button>
        </>
      ) : plan.data ? (
        <>
          {newImportButton()}
          <WriteButton variant="primary" disabled={action.busy} onClick={() => void runImport()}>
            {continuation ? "Continue import" : "Run import"}
          </WriteButton>
        </>
      ) : null;
  }

  return (
    <Drawer
      title="Import from EDD"
      rest={`${brand}, ${slug}`}
      onClose={() => {
        stop();
        onClose();
      }}
      footer={
        (error || buttons) && (
          <>
            {error && (
              <p className="ok-error min-w-0 flex-1 basis-[200px] wrap-anywhere" role="alert">
                {error}
              </p>
            )}
            {buttons && <div className="ml-auto flex flex-wrap justify-end gap-2">{buttons}</div>}
          </>
        )
      }
    >
      <div className="grid min-w-0 gap-6 [&>.ok-section]:mt-0">
        <section
          ref={details}
          tabIndex={-1}
          aria-label="Import details"
          className="grid gap-4 [&>.ok-section]:mt-0"
        >
          {body}
          {receipt && (receipt.status === "uploading" || receipt.status === "ready") && (
            <EddTimeLeft key={receipt.id} expiresAt={receipt.expiresAt} refresh={refresh} />
          )}
        </section>
        <EddHistory
          source={source}
          selected={job}
          busy={action.busy}
          onOpen={canWrite ? selectJob : undefined}
        />
      </div>
    </Drawer>
  );
}

function UploadProgress({ loaded, total }: { loaded: number; total: number }) {
  const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
  return (
    <div className="grid gap-1.5">
      <div
        role="progressbar"
        aria-label="Upload progress"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-1 rounded-full bg-border"
      >
        <div className="h-1 rounded-full bg-fg" style={{ width: `${percent}%` }} />
      </div>
      <p className="text-[13px] text-muted tabular-nums">
        {formatBytes(loaded)} of {formatBytes(total)}
      </p>
    </div>
  );
}
