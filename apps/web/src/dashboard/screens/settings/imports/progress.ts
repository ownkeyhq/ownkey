import type { Output } from "../../../api.ts";
import { count } from "../../../kit/index.ts";
import { useOp } from "../../../query.ts";

export type ImportRun = Output<"imports.status">["runs"][number];
export type ImportPhase = NonNullable<Output<"imports.status">["phases"]>[number];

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

function importStatusKey(connection: string) {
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

export function importProgress(phases: readonly ImportPhase[]) {
  const rows = phases.map((phase) => ({ ...phase, label: partLabel(phase.part) }));
  const included = rows.filter(({ status }) => status !== "skipped");
  const failed = included.find(({ status }) => status === "failed");
  const stalled = included.find(({ status }) => status === "stalled");
  const next = failed ?? stalled ?? included.find(({ status }) => status !== "done");
  return {
    rows,
    included,
    next,
    failed,
    stalled,
    finishedAt: !next
      ? included
          .flatMap(({ run }) => run?.finished_at ?? [])
          .sort()
          .at(-1)
      : undefined,
    done: included.filter(({ status }) => status === "done").length,
    filesSkipped: rows.find(({ part }) => part === "files")?.status === "skipped",
  };
}

export function skippedFiles(run: ImportRun) {
  return (
    (run.counts.files_unplaced ?? 0) +
    (run.counts.files_skipped_draft ?? 0) +
    (run.counts.files_skipped_bundle ?? 0)
  );
}

export function failureReason(phase: ImportPhase) {
  switch (phase.failure) {
    case "unauthorized":
      return "Lemon Squeezy rejected the API key. Update it in Connections, then continue.";
    case "provider":
      return "Lemon Squeezy couldn't be reached.";
    case "trial_limit":
      return "The free trial has no room for more licenses, so start a paid plan first. The account owner can do it in Plan and usage.";
    default:
      return `Something went wrong on our side. If it fails again, contact support with import ID ${phase.run?.id}.`;
  }
}

export function partLabel(part: string) {
  return parts.find(({ key }) => key === part)?.label ?? part;
}

export function countsSummary(run: ImportRun) {
  const counters: readonly (readonly [string, string, string?])[] =
    parts.find(({ key }) => key === run.part)?.counts ?? [];
  const values = counters.flatMap(([key, singular, plural]) => {
    const value = run.counts[key];
    return value ? count(value, singular, plural) : [];
  });
  const skipped = run.part === "files" ? skippedFiles(run) : 0;
  if (skipped) values.push(`${skipped.toLocaleString("en")} skipped`);
  return values.join(", ");
}
