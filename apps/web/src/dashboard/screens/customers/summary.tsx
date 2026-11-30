import type { DashboardOutput } from "../../api.ts";
import { Status, type Tone } from "../../kit/index.ts";
import { formatRevenue, missingRevenue } from "../payments/net.ts";

export type CustomerSummary = DashboardOutput<"customers.listSummaries">["customers"][number];
type SubscriptionStatus = CustomerSummary["status"];

const statuses: Record<SubscriptionStatus, { label: string; tone: Tone }> = {
  active: { label: "Active", tone: "ok" },
  past_due: { label: "Past due", tone: "warn" },
  paused: { label: "Paused", tone: "muted" },
  canceled: { label: "Canceled", tone: "muted" },
  ended: { label: "Ended", tone: "muted" },
  none: { label: "No subscription", tone: "muted" },
};

export const subscriptionOptions = [
  { value: "all", label: "All" },
  ...Object.entries(statuses).map(([value, { label }]) => ({ value, label })),
];

export function parseSubscriptionStatus(value: unknown): SubscriptionStatus | undefined {
  if (typeof value === "string" && Object.hasOwn(statuses, value))
    return value as SubscriptionStatus;
}

export function CustomerStatus({ status }: { status: SubscriptionStatus }) {
  const { label, tone } = statuses[status];
  return <Status tone={tone}>{label}</Status>;
}

export function CustomerRevenue({ revenue }: { revenue: CustomerSummary["revenue"] }) {
  return revenue.length === 0 ? (
    <>
      <span aria-hidden="true" className="text-muted">
        —
      </span>
      <span className="sr-only">No recorded net revenue</span>
    </>
  ) : (
    <span className="block tabular-nums">
      {revenue.map(({ currency, amount, missing_count, known_count }) => (
        <span key={currency} className="block wrap-anywhere">
          {known_count === 0 && missing_count > 0 ? `${currency} · ` : null}
          {formatRevenue(amount, currency, known_count, missing_count)}
          {missing_count > 0 ? (
            <span className="block text-[12px] text-muted">{missingRevenue(missing_count)}</span>
          ) : null}
        </span>
      ))}
    </span>
  );
}

export function CustomerCounts({ payments, licenses }: { payments: number; licenses: number }) {
  return (
    <span className="flex flex-wrap gap-x-2 text-[13px] text-muted tabular-nums">
      <span className="whitespace-nowrap">
        {payments.toLocaleString("en")} {payments === 1 ? "payment" : "payments"}
      </span>
      <span className="whitespace-nowrap">
        {licenses.toLocaleString("en")} {licenses === 1 ? "license" : "licenses"}
      </span>
    </span>
  );
}
