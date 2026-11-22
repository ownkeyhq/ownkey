import type { Output } from "../../../api.ts";
import { count } from "../../../kit/index.ts";
import { useOp } from "../../../query.ts";

export type ImportRun = Output<"imports.status">["runs"][number];

const parts = [
  {
    key: "catalog",
    label: "Products and plans",
    counts: [
      ["products_mapped", "product"],
      ["plans_created", "new plan"],
      ["products_unmapped", "without a match", "without a match"],
    ],
  },
  {
    key: "files",
    label: "Files",
    counts: [
      ["files_imported", "file"],
      ["files_failed", "failed", "failed"],
      ["files_unplaced", "not placed", "not placed"],
      ["files_skipped_draft", "draft skipped", "drafts skipped"],
    ],
  },
  { key: "customers", label: "Customers", counts: [["customers_seen", "customer"]] },
  {
    key: "payments",
    label: "Payments",
    counts: [
      ["orders_seen", "order"],
      ["invoices_seen", "subscription payment"],
    ],
  },
  {
    key: "subscriptions",
    label: "Subscriptions",
    counts: [["subscriptions_seen", "subscription"]],
  },
  {
    key: "licenses",
    label: "Keys and sites",
    counts: [
      ["licenses_seen", "key"],
      ["activations_seen", "site"],
      ["licenses_unmapped", "key without a product", "keys without a product"],
    ],
  },
] as const;

export function importStatusKey(connection: string) {
  return ["imports.status", { connection }] as const;
}

export function useImportStatus(connection: string) {
  return useOp(...importStatusKey(connection));
}

export function orderRuns(runs: readonly ImportRun[]) {
  return [...runs].sort(
    (a, b) => b.started_at.localeCompare(a.started_at) || b.id.localeCompare(a.id),
  );
}

export function importProgress(runs: readonly ImportRun[]) {
  const ordered = orderRuns(runs);
  const rows = parts.map((part) => ({
    ...part,
    run: ordered.find((run) => run.part === part.key),
  }));
  const next = rows.find(({ run }) => run?.status !== "done");
  const finishedAt = !next
    ? rows
        .flatMap(({ run }) => run?.finished_at ?? [])
        .sort()
        .at(-1)
    : undefined;
  return {
    rows,
    next,
    failed: rows.find(({ run }) => run?.status === "failed"),
    finishedAt,
    done: rows.filter(({ run }) => run?.status === "done").length,
    filesFailed: rows.find(({ key }) => key === "files")?.run?.counts.files_failed ?? 0,
  };
}

export function partLabel(part: string) {
  return parts.find(({ key }) => key === part)?.label ?? part;
}

export function countsSummary(run: ImportRun) {
  const counters: readonly (readonly [string, string, string?])[] =
    parts.find(({ key }) => key === run.part)?.counts ?? [];
  return counters
    .flatMap(([key, singular, plural]) => {
      const value = run.counts[key];
      return value ? count(value, singular, plural) : [];
    })
    .join(", ");
}
