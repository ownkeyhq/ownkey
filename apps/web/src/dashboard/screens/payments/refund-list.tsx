import { formatDate, formatMoney } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { Status } from "../../kit/index.ts";

type Refund = Output<"payments.get">["refunds"][number];
type Payment = Pick<Output<"payments.get">, "refunds" | "amount">;

export function PaymentRefundStatus({ payment }: { payment: Payment }) {
  if (payment.refunds.length === 0) return null;
  if (payment.refunds.some(({ kind }) => kind === "chargeback"))
    return <Status tone="danger">Chargeback</Status>;
  const refunded = payment.refunds.reduce((sum, refund) => sum + refund.amount, 0);
  return (
    <Status tone="muted">{refunded >= payment.amount ? "Refunded" : "Partly refunded"}</Status>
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
          <span className="tabular-nums">
            −{formatMoney(refund.amount, refund.currency, "code")}
          </span>
        </li>
      ))}
    </ul>
  );
}
