import { useEffect, useState } from "react";
import { formatDateTime } from "../../../../shared/format.ts";
import type { Output } from "../../../api.ts";
import { Facts, Mono, Rows, Section } from "../../../kit/index.ts";
import { Tooltip } from "../../../kit/tooltip.tsx";

const minute = 60_000;
const number = (value: number) => value.toLocaleString("en");

export function EddTimeLeft({ expiresAt, refresh }: { expiresAt: string; refresh: () => void }) {
  const expires = Date.parse(expiresAt);
  const [minutes, setMinutes] = useState(() =>
    Math.max(0, Math.ceil((expires - Date.now()) / minute)),
  );

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function update() {
      const remaining = expires - Date.now();
      setMinutes(Math.max(0, Math.ceil(remaining / minute)));
      if (remaining <= 0) refresh();
      else timer = setTimeout(update, remaining % minute || minute);
    }
    update();
    return () => clearTimeout(timer);
  }, [expires, refresh]);

  const hours = Math.floor(minutes / 60);
  return (
    <Rows
      items={[
        {
          label: "Time left",
          value: (
            <Tooltip content={formatDateTime(expiresAt)}>
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard focus reveals the exact expiration. */}
              <time dateTime={expiresAt} tabIndex={0}>
                {hours > 0 && `${hours} h `}
                {minutes % 60} min
              </time>
            </Tooltip>
          ),
        },
      ]}
    />
  );
}

export function EddPreflight({ plan }: { plan: Output<"imports.edd.plan"> }) {
  const lists = [
    { title: "Skipped licenses and sites", issues: Object.entries(plan.issues) },
    { title: "Billing to check", issues: Object.entries(plan.billingIssues) },
    { title: "Orders not imported", issues: Object.entries(plan.historySkipped) },
  ].filter(({ issues }) => issues.length > 0);
  return (
    <Section title="Preflight">
      <Facts
        items={[
          ["Licenses", number(plan.counts.licenses)],
          ["Sites", number(plan.counts.activations)],
          ["Past orders", number(plan.counts.historicalSales)],
        ]}
      />
      {lists.length > 0 && (
        <div className="mt-4 grid gap-4">
          {lists.map(({ title, issues }) => (
            <div key={title}>
              <h3 className="text-[13px] text-muted">{title}</h3>
              <dl>
                {issues.map(([code, count]) => (
                  <div
                    key={code}
                    className="flex justify-between gap-4 border-b border-border py-2 tabular-nums"
                  >
                    <dt className="min-w-0 wrap-anywhere">
                      <Mono>{code}</Mono>
                    </dt>
                    <dd>{number(count)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
          {Object.keys(plan.issues).length + Object.keys(plan.historySkipped).length > 0 && (
            <p className="text-[13px] text-muted">
              Licenses, sites and orders listed above are skipped. Everything else is imported. To
              include them, fix the mappings and start a new import.
            </p>
          )}
          {Object.keys(plan.billingIssues).length > 0 && (
            <p className="text-[13px] text-muted">
              A billing note alone skips nothing. Licenses imported with one keep their renewals on
              hold until their billing is verified.
            </p>
          )}
        </div>
      )}
    </Section>
  );
}

function humanize(value: string) {
  const words = value.replaceAll(/[_:]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function countLabel(key: string, value?: number) {
  const buyers = value === 1 ? "Buyer" : "Buyers";
  const licenses = value === 1 ? "License" : "Licenses";
  const orders = value === 1 ? "Order" : "Orders";
  switch (key) {
    case "buyers":
      return `${buyers} processed`;
    case "entitlements":
      return licenses;
    case "history":
      return `Past ${orders.toLowerCase()}`;
    default:
      if (key.startsWith("entitlements:skipped:"))
        return `${licenses} skipped: ${humanize(key.slice("entitlements:skipped:".length))}`;
      if (key.startsWith("history:skipped:"))
        return `${orders} skipped: ${humanize(key.slice("history:skipped:".length))}`;
      if (key.startsWith("buyers:skipped:"))
        return `${buyers} skipped: ${humanize(key.slice("buyers:skipped:".length))}`;
      if (key.startsWith("activation:"))
        return `Site ${value === 1 ? "issue" : "issues"}: ${humanize(key.slice("activation:".length))}`;
      return humanize(key);
  }
}

export function EddCounts({ counts }: { counts: Output<"imports.edd.status">["counts"] }) {
  const items = Object.entries(counts).flatMap(([key, value]) =>
    value > 0 ? [[countLabel(key), number(value)] as const] : [],
  );
  return items.length > 0 ? <Facts items={items} /> : null;
}

export function eddCountsSummary(counts: Output<"imports.edd.listJobs">["jobs"][number]["counts"]) {
  return Object.entries(counts)
    .map(([key, value]) => `${number(value)} ${countLabel(key, value).toLowerCase()}`)
    .join(", ");
}
