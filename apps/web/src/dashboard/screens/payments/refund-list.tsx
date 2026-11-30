import { formatMoney } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { Status, type Tone } from "../../kit/index.ts";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { Tooltip } from "../../kit/tooltip.tsx";
import { formatNetAmount } from "./net.ts";
import { paymentKind } from "./payment-summary.tsx";

type Refund = Output<"payments.get">["refunds"][number];
type Payment = Pick<Output<"payments.get">, "refunds" | "amount" | "currency">;

export function paymentStatus(payment: Payment): { label: string; tone: Tone } {
  if (payment.refunds.length === 0) return { label: "Paid", tone: "ok" };
  if (payment.refunds.some(({ kind }) => kind === "chargeback"))
    return { label: "Chargeback", tone: "danger" };
  const refunded = payment.refunds.reduce((sum, refund) => sum + refund.amount, 0);
  return { label: refunded >= payment.amount ? "Refunded" : "Partly refunded", tone: "danger" };
}

export function PaymentAmount({
  payment,
  focusable = true,
}: {
  payment: Payment & Pick<Output<"payments.get">, "kind" | "net_amount">;
  focusable?: boolean;
}) {
  const { label, tone } = paymentStatus(payment);
  const hasRefund = payment.refunds.length > 0;
  const description = hasRefund ? label : paymentKind[payment.kind];
  return (
    <Tooltip content={description}>
      <span
        data-payment-kind={payment.kind}
        tabIndex={focusable ? 0 : undefined}
        className="inline-flex rounded-full whitespace-nowrap tabular-nums"
      >
        <Status tone={!hasRefund && payment.kind === "renewal" ? "renewal" : tone} dot={false}>
          {payment.net_amount === null ? (
            <>
              <span className="max-[400px]:hidden">Not reported</span>
              <span className="hidden max-[400px]:inline">Unknown</span>
            </>
          ) : (
            formatNetAmount(payment.net_amount, payment.currency)
          )}
          <span className="sr-only">, {description}</span>
        </Status>
      </span>
    </Tooltip>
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
            <span className="text-[13px] text-muted">
              <RelativeDate value={refund.refunded_at} />
            </span>
          </span>
          <span className="tabular-nums">−{formatMoney(refund.amount, refund.currency)}</span>
        </li>
      ))}
    </ul>
  );
}
