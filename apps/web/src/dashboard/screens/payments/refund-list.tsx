import { formatDate, formatMoney } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { Status, type Tone } from "../../kit/index.ts";

type Refund = Output<"payments.get">["refunds"][number];
type Payment = Pick<Output<"payments.get">, "refunds" | "amount" | "currency">;

export function paymentStatus(payment: Payment): { label: string; tone: Tone } {
  if (payment.refunds.length === 0) return { label: "Paid", tone: "ok" };
  if (payment.refunds.some(({ kind }) => kind === "chargeback"))
    return { label: "Chargeback", tone: "danger" };
  const refunded = payment.refunds.reduce((sum, refund) => sum + refund.amount, 0);
  return { label: refunded >= payment.amount ? "Refunded" : "Partly refunded", tone: "muted" };
}

export function PaymentAmount({ payment }: { payment: Payment }) {
  const { label, tone } = paymentStatus(payment);
  return (
    <span
      data-row-tooltip
      className="group/amount relative inline-flex whitespace-nowrap tabular-nums"
    >
      <Status tone={tone}>
        {formatMoney(payment.amount, payment.currency)}
        <span className="sr-only">, {label}</span>
      </Status>
      <span
        aria-hidden="true"
        className="invisible pointer-events-none absolute right-0 top-full z-10 mt-1 rounded-input bg-frame px-2 py-1 text-[13px] font-normal text-fg shadow-raised-md group-hover/amount:visible group-focus-visible/payment:visible [tr:has(.ok-row-link:focus-visible)_&]:visible"
      >
        {label}
      </span>
    </span>
  );
}

export function RefundStatus({ kind }: { kind: Refund["kind"] }) {
  return kind === "chargeback" ? (
    <Status tone="danger">Chargeback</Status>
  ) : (
    <Status tone="muted">Refund</Status>
  );
}

export function RefundList({ refunds }: { refunds: readonly Refund[] }) {
  return (
    <ul className="divide-y divide-border">
      {refunds.map((refund) => (
        <li
          key={refund.id}
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2"
        >
          <span className="flex flex-wrap items-baseline gap-x-2">
            <RefundStatus kind={refund.kind} />
            <span className="text-[13px] text-muted">{formatDate(refund.refunded_at)}</span>
          </span>
          <span className="tabular-nums">−{formatMoney(refund.amount, refund.currency)}</span>
        </li>
      ))}
    </ul>
  );
}
