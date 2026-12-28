import type { Output } from "../../../api.ts";
import { count, Facts, Mono, Rows, Section, ShowMore, Status, Table } from "../../../kit/index.ts";
import { RelativeDate } from "../../../kit/relative-date.tsx";
import {
  countsSummary,
  failureReason,
  type ImportPhase,
  type ImportRun,
  type importProgress,
  orderRuns,
  partLabel,
} from "./progress.ts";

type CatalogReport = {
  products: {
    ls_product_id: string;
    name: string;
    product: string | null;
    candidates: string[];
    plans: { plan_id: string | null }[];
  }[];
};
type VersionGap = { product: string; version: string; plans: string[] };
type FilePlan = {
  files: number;
  pending: number;
  variant_without_plan: number;
  bundle_variant: number;
  versions_without_file: VersionGap[];
};
type FileIssue = { ls_file_id: string; name: string } & ({ error: string } | { reason: string });
type FileReport = {
  failed?: FileIssue[];
  unplaced?: FileIssue[];
  versions_without_file?: VersionGap[];
};

function muted(text: string) {
  return <span className="text-muted">{text}</span>;
}

function PhaseStatus({ status, importing }: { status: ImportPhase["status"]; importing: boolean }) {
  switch (status) {
    case "failed":
      return <Status tone="danger">Failed</Status>;
    case "stalled":
      return <Status tone="warn">Stalled</Status>;
    case "paused":
      return importing ? muted("Running") : <Status tone="warn">Paused</Status>;
    case "not_started":
      return muted(importing ? "Running" : "Not started");
    case "not_selected":
      return muted("Not selected");
    case "skipped":
      return muted("Skipped");
    case "done":
      return muted("Done");
  }
}

function FileIssues({ items }: { items: FileIssue[] | undefined }) {
  if (!items?.length) return null;
  return (
    <ShowMore items={items} limit={5}>
      {(visible) => (
        <ul className="mt-1 text-[13px] text-muted wrap-anywhere">
          {visible.map((item) => (
            <li key={item.ls_file_id}>
              {"error" in item
                ? `${item.name}: ${item.error}`
                : `Skipped ${item.name}. ${item.reason === "no version and no stored file with its sha256" ? "It has no version, and no stored file matches its checksum." : item.reason}`}
            </li>
          ))}
        </ul>
      )}
    </ShowMore>
  );
}

function VersionGaps({
  items,
  className = "",
}: {
  items: VersionGap[] | undefined;
  className?: string;
}) {
  if (!items?.length) return null;
  return (
    <div className={`text-[13px] text-muted wrap-anywhere ${className}`}>
      <p>
        These plans have no published file for a version in Lemon Squeezy. When the other plans
        share one file, buyers of these plans get it too. When the files differ, they get none.
      </p>
      <ShowMore items={items} limit={5}>
        {(visible) => (
          <ul>
            {visible.map(({ product, version, plans }) => (
              <li key={`${product} ${version}`}>
                {product} {version}: {plans.join(", ")}
              </li>
            ))}
          </ul>
        )}
      </ShowMore>
    </div>
  );
}

export function ProgressRows({
  progress,
  looping,
}: {
  progress: ReturnType<typeof importProgress>;
  looping: boolean;
}) {
  const { rows, done, next, included } = progress;
  const total = included.length;
  const noResult = (
    <span className="text-muted">
      <span aria-hidden="true">—</span>
      <span className="sr-only">No result</span>
    </span>
  );
  return (
    <div className="mt-4">
      <div
        role="progressbar"
        aria-label="Import progress"
        aria-valuenow={done}
        aria-valuemin={0}
        aria-valuemax={total}
        className="mb-2 h-1 rounded-full bg-border"
      >
        <div
          className="h-1 rounded-full bg-fg"
          style={{ width: `${total ? (done / total) * 100 : 0}%` }}
        />
      </div>
      <Rows
        items={rows.map((row) => {
          const { label, part, run, status } = row;
          const files =
            part === "files" ? (run?.report as FileReport | null | undefined) : undefined;
          return {
            label,
            value: (
              <>
                {status === "failed" ? (
                  <p className="text-[13px] wrap-anywhere">{failureReason(row)}</p>
                ) : (
                  (run && countsSummary(run)) || noResult
                )}
                <FileIssues items={files?.failed} />
                <FileIssues items={files?.unplaced} />
                <VersionGaps items={files?.versions_without_file} className="mt-1" />
              </>
            ),
            action: <PhaseStatus status={status} importing={looping && next?.part === part} />,
          };
        })}
      />
    </div>
  );
}

function planSummary(total: number, added: number) {
  if (total === 0) return "No plans";
  return added
    ? `${count(total, "plan")}, ${added.toLocaleString("en")} new`
    : count(total, "plan");
}

export function DryRun({ report }: { report: Output<"imports.lemonsqueezy.plan"> }) {
  const products = (report.catalog as CatalogReport | null)?.products ?? [];
  const files = report.files as FilePlan | null;
  const records = report.records ?? {};
  const number = (value: number | undefined) => (value ?? 0).toLocaleString("en");
  return (
    <Section title="Dry run">
      <Facts
        items={[
          ["Customers", number(records.customers)],
          ["Orders", number(records.orders)],
          ["Subscription payments", number(records["subscription-invoices"])],
          ["Subscriptions", number(records.subscriptions)],
          ["License keys", number(records["license-keys"])],
          [
            "Files",
            <span key="files">
              {number(files?.files)}
              {files && files.pending !== files.files && (
                <span className="block text-[13px] text-muted">
                  {number(files.pending)} to import
                </span>
              )}
            </span>,
          ],
        ]}
      />
      {products.length > 0 && (
        <div className="mt-5">
          <Table
            head={[
              { key: "product", label: "Lemon Squeezy product", wide: true },
              { key: "match", label: "Ownkey product", wide: true },
              { key: "plans", label: "Plans" },
            ]}
            rows={products.map(({ ls_product_id, name, product, candidates, plans }) => ({
              key: ls_product_id,
              cells: [
                <span key="name" className="wrap-anywhere">
                  {name}
                </span>,
                product ? (
                  <span key="match" className="wrap-anywhere">
                    <Mono>{product}</Mono>
                  </span>
                ) : candidates.length > 1 ? (
                  <span key="match" className="wrap-anywhere">
                    Several match: {candidates.join(", ")}
                  </span>
                ) : (
                  <Status key="match" tone="warn">
                    No match
                  </Status>
                ),
                planSummary(plans.length, plans.filter(({ plan_id }) => plan_id === null).length),
              ],
            }))}
          />
        </div>
      )}
      <div className="mt-3 grid gap-2 text-[13px] text-muted empty:hidden">
        {products.some(({ product, candidates }) => product === null && candidates.length < 2) && (
          <p>
            Products without a match are skipped with their plans, files and keys. Give the Ownkey
            product the same name or slug as in Lemon Squeezy, then run the dry run again.
          </p>
        )}
        {products.some(({ product, candidates }) => product === null && candidates.length > 1) && (
          <p>
            Products that match several Ownkey products are skipped. Change the names or slugs so
            only one matches, then run the dry run again.
          </p>
        )}
        {files && files.variant_without_plan > 0 && (
          <p>
            {number(files.variant_without_plan)} files belong to variants without a plan. They are
            skipped unless Products and plans creates a plan for their variant first.
          </p>
        )}
        {files && files.bundle_variant > 0 && (
          <p>{number(files.bundle_variant)} files belong to bundle variants and are skipped.</p>
        )}
        <VersionGaps items={files?.versions_without_file} />
      </div>
    </Section>
  );
}

export function History({ runs }: { runs: readonly ImportRun[] }) {
  return (
    <Section title="History">
      <ShowMore items={orderRuns(runs)} limit={10}>
        {(visible) => (
          <>
            <div className="max-[760px]:hidden">
              <Table
                head={[
                  { key: "started", label: "Started" },
                  { key: "part", label: "Part" },
                  { key: "result", label: "Result", wide: true, className: "w-full" },
                ]}
                rows={visible.map((run) => ({
                  key: run.id,
                  cells: [
                    <RelativeDate key="started" value={run.started_at} />,
                    partLabel(run.part),
                    <HistoryResult key="result" run={run} />,
                  ],
                }))}
              />
            </div>
            <ul className="divide-y divide-border min-[761px]:hidden">
              {visible.map((run) => (
                <li className="py-(--row-pad)" key={run.id}>
                  <p>
                    <RelativeDate value={run.started_at} />
                    {" · "}
                    {partLabel(run.part)}
                  </p>
                  <HistoryResult run={run} />
                </li>
              ))}
            </ul>
          </>
        )}
      </ShowMore>
    </Section>
  );
}

function HistoryResult({ run }: { run: ImportRun }) {
  const report = run.report as { stalled?: true; pending?: true } | null;
  const status =
    run.status === "failed" || (run.status === "done" && (run.counts.files_failed ?? 0) > 0) ? (
      <Status tone="danger">Failed</Status>
    ) : report?.stalled ? (
      <Status tone="warn">Stalled</Status>
    ) : report?.pending ? (
      muted("Not started")
    ) : run.status === "running" ? (
      <Status tone="warn">Paused</Status>
    ) : null;
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
      {status}
      <span className="min-w-0 wrap-anywhere">{run.error ?? (countsSummary(run) || "—")}</span>
    </span>
  );
}
