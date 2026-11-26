import { useState } from "react";
import { Button, Section } from "../../../kit/index.ts";
import { Skeleton } from "../../../kit/skeleton.tsx";
import { useOp } from "../../../query.ts";
import { LoadFailure } from "../../customers/load-failure.tsx";

const resourceLabels = {
  "license-keys": "License key",
  subscriptions: "Subscription",
  "license-key-instances": "Activation",
} as const;

const fieldLabels: Record<string, string> = {
  present: "Present",
  disabled: "Disabled",
  activation_limit: "Activation limit",
  paid_until: "Paid until",
  active_instances: "Active instances",
  status: "Status",
  comparable: "Comparable record",
  listed: "Included in the scan",
  pricing_model: "Pricing model",
  cancel_at_period_end: "Cancels at period end",
  current_period_end: "Current period ends",
  amount: "Price in minor units",
  currency: "Price currency",
  active: "Active",
};

function display(value: string | number | boolean | null) {
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

export function LemonReconciliation({ connection }: { connection: string }) {
  const [cursor, setCursor] = useState<{ completed_on: string; offset: number }>();
  const query = useOp("lemonReconciliation.list", { connection, ...cursor });
  const report = query.data;
  const hasPrevious = Boolean(cursor && cursor.offset > 0);
  return (
    <Section title="Daily reconciliation">
      {report ? (
        <>
          <p className="text-muted">
            {report.completed_on
              ? `Last completed ${report.completed_on} UTC. ${report.clean_days} consecutive clean days.`
              : "No daily reconciliation has completed yet."}
          </p>
          {report.in_progress && <p className="text-muted">A reconciliation is in progress.</p>}
          {report.completed_on && report.mismatches.length === 0 && (
            <p className="text-muted">No differences in this report.</p>
          )}
          {report.mismatches.length > 0 && (
            <ul className="divide-y divide-border">
              {report.mismatches.map((row) => (
                <li
                  key={JSON.stringify([row.resource, row.external_id, row.field])}
                  className="py-2 wrap-anywhere"
                >
                  <div>
                    {resourceLabels[row.resource]}{" "}
                    <span className="font-mono">{row.external_id}</span>
                  </div>
                  <div className="text-muted">{fieldLabels[row.field] ?? row.field}</div>
                  <div className="text-muted">
                    Ownkey {display(row.ownkey)} · Lemon Squeezy {display(row.lemon_squeezy)}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {(hasPrevious || report.next_offset !== null) && (
            <div className="mt-2 flex flex-wrap gap-2">
              {cursor && hasPrevious && (
                <Button
                  variant="secondary"
                  onClick={() => setCursor({ ...cursor, offset: Math.max(0, cursor.offset - 50) })}
                >
                  Previous page
                </Button>
              )}
              {report.next_offset !== null && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    if (report.completed_on && report.next_offset !== null)
                      setCursor({ completed_on: report.completed_on, offset: report.next_offset });
                  }}
                >
                  Next page
                </Button>
              )}
            </div>
          )}
        </>
      ) : query.error ? (
        <LoadFailure error={query.error} retry={() => void query.refetch()} />
      ) : (
        <Skeleton label="Loading reconciliation…" />
      )}
    </Section>
  );
}
