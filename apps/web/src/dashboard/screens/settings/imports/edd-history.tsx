import { useInfiniteQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { errorText } from "../../../../shared/errors.ts";
import { formatDateTime } from "../../../../shared/format.ts";
import { type Output, op } from "../../../api.ts";
import { Button, Empty, Section, Status, Table } from "../../../kit/index.ts";
import { Skeleton } from "../../../kit/skeleton.tsx";
import { LoadFailure } from "../../customers/load-failure.tsx";
import { eddCountsSummary } from "./edd-report.tsx";

type Job = Output<"imports.edd.listJobs">["jobs"][number];
const pageSize = 50;

export function eddHistoryKey(source: string) {
  return ["imports.edd.listJobs", source] as const;
}

const statuses = {
  uploading: <Status tone="muted">Uploading</Status>,
  ready: <Status tone="muted">Ready</Status>,
  done: <span className="text-muted">Done</span>,
  expired: <span className="text-muted">Expired</span>,
} satisfies Record<Job["status"], ReactNode>;

export function EddHistory({
  source,
  selected,
  busy,
  onOpen,
}: {
  source: string;
  selected: string | undefined;
  busy: boolean;
  onOpen: ((job: string) => void) | undefined;
}) {
  const history = useInfiniteQuery({
    queryKey: eddHistoryKey(source),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      op("imports.edd.listJobs", { source, before: pageParam, limit: pageSize + 1 }),
    getNextPageParam: ({ jobs }) => (jobs.length > pageSize ? jobs[pageSize - 1]?.id : undefined),
  });
  const jobs = history.data?.pages.flatMap((page) => page.jobs.slice(0, pageSize));

  function started(job: Job) {
    const label = formatDateTime(job.startedAt);
    const time = <time dateTime={job.startedAt}>{label}</time>;
    return onOpen ? (
      <button
        type="button"
        aria-label={`Open import started ${label} (${job.status})`}
        aria-current={selected === job.id ? "true" : undefined}
        className="text-left underline decoration-border underline-offset-4 enabled:cursor-pointer enabled:hover:decoration-current disabled:opacity-50"
        disabled={busy}
        onClick={() => onOpen(job.id)}
      >
        {time}
      </button>
    ) : (
      time
    );
  }

  return (
    <Section title="Server jobs">
      {!jobs ? (
        history.error ? (
          <LoadFailure error={history.error} retry={() => void history.refetch()} />
        ) : (
          <Skeleton label="Loading server jobs…" />
        )
      ) : jobs.length === 0 ? (
        <Empty
          title="No server jobs yet."
          text="Jobs appear here when your EDD site runs an import."
        />
      ) : (
        <>
          <div className="max-[519px]:hidden">
            <Table
              head={[
                {
                  key: "started",
                  label: "Started",
                  className: "min-w-28 align-top pr-3 whitespace-normal",
                },
                { key: "status", label: "Status", className: "align-top pr-3" },
                {
                  key: "summary",
                  label: "Summary",
                  wide: true,
                  className: "w-full align-top pr-3 wrap-anywhere",
                },
                {
                  key: "finished",
                  label: "Finished",
                  className: "min-w-25 align-top whitespace-normal",
                },
              ]}
              rows={jobs.map((job) => ({
                key: job.id,
                cells: [
                  started(job),
                  statuses[job.status],
                  eddCountsSummary(job.counts) || "—",
                  job.finishedAt ? (
                    <time key="finished" dateTime={job.finishedAt}>
                      {formatDateTime(job.finishedAt)}
                    </time>
                  ) : (
                    <span key="unfinished" className="text-muted">
                      <span aria-hidden="true">—</span>
                      <span className="sr-only">Not finished</span>
                    </span>
                  ),
                ],
              }))}
            />
          </div>
          <ul className="border-t border-border min-[520px]:hidden" aria-label="Server jobs">
            {jobs.map((job) => (
              <li key={job.id} className="grid gap-1 border-b border-border py-(--row-pad)">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  {started(job)}
                  <span className="text-muted" aria-hidden="true">
                    ·
                  </span>
                  {statuses[job.status]}
                </div>
                <p className="wrap-anywhere">{eddCountsSummary(job.counts) || "—"}</p>
                {job.finishedAt && (
                  <p className="text-muted">
                    Finished <time dateTime={job.finishedAt}>{formatDateTime(job.finishedAt)}</time>
                  </p>
                )}
              </li>
            ))}
          </ul>
          {history.isRefetchError && (
            <LoadFailure error={history.error} retry={() => void history.refetch()} />
          )}
          {history.hasNextPage && (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button
                busy={history.isFetchingNextPage}
                busyLabel="Loading…"
                onClick={() => void history.fetchNextPage({ cancelRefetch: false })}
              >
                Load more
              </Button>
              {history.isFetchNextPageError && (
                <p className="ok-error" role="alert">
                  {errorText(history.error)}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </Section>
  );
}
