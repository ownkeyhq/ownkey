import { formatDate, formatDateTime } from "../../../../shared/format.ts";
import type { Output } from "../../../api.ts";
import {
  count,
  Facts,
  Mono,
  Rows,
  Section,
  ShowMore,
  Status,
  Table,
  Truncate,
} from "../../../kit/index.ts";
import {
  countsSummary,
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
type FilePlan = {
  files: number;
  pending: number;
  variant_without_plan: number;
  bundle_variant: number;
};
type FileIssue = { ls_file_id: string; name: string } & ({ error: string } | { reason: string });
type FileReport = {
  failed?: FileIssue[];
  unplaced?: FileIssue[];
};

function muted(text: string) {
  return <span className="text-muted">{text}</span>;
}

function RunStatus({
  run,
  importing = false,
}: {
  run: ImportRun | undefined;
  importing?: boolean;
}) {
  if (importing) return <Status tone="info">Importing</Status>;
  if (run?.status === "failed") return <Status tone="danger">Failed</Status>;
  if (run?.status === "running") return <Status tone="warn">Paused</Status>;
  return run?.status === "done" ? muted("Done") : null;
}

function FileIssues({ items }: { items: FileIssue[] | undefined }) {
  if (!items?.length) return null;
  return (
    <ShowMore items={items} limit={5}>
      {(visible) => (
        <ul className="mt-1 text-[13px] text-muted wrap-anywhere">
          {visible.map((item) => (
            <li key={item.ls_file_id}>
              {item.name}: {"error" in item ? item.error : item.reason}
            </li>
          ))}
        </ul>
      )}
    </ShowMore>
  );
}

export function ProgressRows({
  progress,
  looping,
}: {
  progress: ReturnType<typeof importProgress>;
  looping: boolean;
}) {
  const { rows, done, next } = progress;
  return (
    <div className="mt-4">
      <div
        role="progressbar"
        aria-label="Import progress"
        aria-valuenow={done}
        aria-valuemin={0}
        aria-valuemax={rows.length}
        className="mb-2 h-1 rounded-full bg-border"
      >
        <div
          className="h-1 rounded-full bg-fg"
          style={{ width: `${(done / rows.length) * 100}%` }}
        />
      </div>
      <Rows
        items={rows.map((row) => {
          const { label, key, run } = row;
          const files =
            key === "files" ? (run?.report as FileReport | null | undefined) : undefined;
          return {
            label,
            value: (
              <>
                {run ? countsSummary(run) || muted("Nothing yet") : muted("Not started")}
                {run?.error && (
                  <p className="ok-error mt-1 text-[13px] wrap-anywhere">{run.error}</p>
                )}
                <FileIssues items={files?.failed} />
                <FileIssues items={files?.unplaced} />
              </>
            ),
            action: <RunStatus run={run} importing={looping && next?.key === key} />,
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
            Products that match several Ownkey products are skipped too. Change the names or slugs
            so only one matches, then run the dry run again.
          </p>
        )}
        {files && files.variant_without_plan > 0 && (
          <p>
            {number(files.variant_without_plan)} files belong to variants without a plan yet. They
            are imported once Products and plans creates the plan, unless their product has no
            match.
          </p>
        )}
        {files && files.bundle_variant > 0 && (
          <p>{number(files.bundle_variant)} files belong to bundle variants and are skipped.</p>
        )}
      </div>
    </Section>
  );
}

export function History({ runs }: { runs: readonly ImportRun[] }) {
  return (
    <Section title="History">
      <ShowMore items={orderRuns(runs)} limit={10}>
        {(visible) => (
          <Table
            head={[
              { key: "started", label: "Started", className: "max-[760px]:pr-2" },
              { key: "part", label: "Part", className: "max-[760px]:pr-2" },
              { key: "result", label: "Result", wide: true, className: "w-full" },
            ]}
            rows={visible.map((run) => {
              const result = run.error ?? countsSummary(run);
              const status =
                run.status === "failed" ? (
                  <Status key="failed" tone="danger">
                    Failed
                  </Status>
                ) : run.status === "running" ? (
                  <Status key="paused" tone="warn">
                    Paused
                  </Status>
                ) : null;
              return {
                key: run.id,
                cells: [
                  <span key="started" title={formatDateTime(run.started_at)}>
                    {formatDate(run.started_at)}
                  </span>,
                  partLabel(run.part),
                  <span key="result" className="flex min-w-0 items-baseline gap-2">
                    {status}
                    {result ? <Truncate>{result}</Truncate> : muted("Nothing yet")}
                  </span>,
                ],
              };
            })}
          />
        )}
      </ShowMore>
    </Section>
  );
}
