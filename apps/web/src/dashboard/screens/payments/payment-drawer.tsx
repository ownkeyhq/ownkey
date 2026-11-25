import { Link } from "@tanstack/react-router";
import { Avatar } from "../../../shared/Avatar.tsx";
import { ApiError } from "../../../shared/errors.ts";
import {
  formatDate,
  formatDateTime,
  formatMaskedKey,
  formatMoney,
} from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import { DrawerPanel, DrawerSection } from "../../kit/drawer.tsx";
import { Drawer, Facts, Mono, Status } from "../../kit/index.ts";
import { ProviderIcon } from "../../kit/provider-label.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";
import { paymentBreakdown } from "../customers/customer-tabs.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { paymentKind } from "./payment-summary.tsx";
import { paymentStatus, RefundList } from "./refund-list.tsx";

type Payment = Output<"payments.get">;

export function PaymentDrawer({
  id,
  onClose,
  customerId,
}: { id: string } & (
  | { onClose: () => void; customerId?: never }
  | { onClose?: never; customerId: string }
)) {
  const query = useOp("payments.get", { payment: id }, { retry: false });
  const payment = query.data;
  const missing =
    (query.error instanceof ApiError && query.error.status === 404) ||
    (customerId !== undefined && payment && payment.customer_id !== customerId);
  const customer = payment?.customer_name || payment?.customer_email;
  const title = missing
    ? "Payment not found"
    : customerId && payment
      ? paymentKind[payment.kind]
      : customer
        ? `Payment from ${customer}`
        : "Payment";
  const content = {
    title,
    children: missing ? (
      <div className="ok-text-links grid gap-4 justify-items-start text-muted">
        <p>It may have been removed, or the link is from another account.</p>
        {onClose ? (
          <Link
            from="/payments"
            to="/payments"
            search={(previous) => ({ ...previous, id: undefined })}
            replace
          >
            Payments
          </Link>
        ) : null}
      </div>
    ) : payment ? (
      <PaymentDetails payment={payment} showCustomer={!!onClose} />
    ) : query.error ? (
      <LoadFailure error={query.error} retry={() => void query.refetch()} />
    ) : (
      <Skeleton label="Loading payment…" />
    ),
  };
  return onClose ? <Drawer {...content} onClose={onClose} /> : <DrawerPanel {...content} nested />;
}

function PaymentDetails({ payment, showCustomer }: { payment: Payment; showCustomer: boolean }) {
  const { label, tone } = paymentStatus(payment);
  return (
    <>
      <div className="mb-5 grid gap-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="grid gap-0.5 wrap-anywhere">
            <span className="text-[22px] leading-tight tracking-tight tabular-nums">
              {formatMoney(payment.amount, payment.currency)}
            </span>
            <span className="text-[13px] text-muted">Before tax</span>
          </p>
          <Status tone={tone}>{label}</Status>
        </div>
        <Facts
          items={[
            ...(showCustomer ? [["Payment type", paymentKind[payment.kind]] as const] : []),
            ["Provider", <ProviderIcon key="provider" provider={payment.provider} />],
            ["Paid", formatDateTime(payment.paid_at)],
          ]}
        />
      </div>
      <DrawerSection title="Amounts">
        <Facts
          items={paymentBreakdown.map(
            ({ key, label }) =>
              [
                label,
                payment[key] === null
                  ? "Not reported"
                  : formatMoney(payment[key], payment.currency),
              ] as const,
          )}
        />
      </DrawerSection>
      {payment.refunds.length ? (
        <DrawerSection>
          <DetailSection
            title="Refunds"
            aside={payment.refunds.length.toLocaleString("en")}
            collapsible
          >
            <RefundList refunds={payment.refunds} />
          </DetailSection>
        </DrawerSection>
      ) : null}
      {payment.license_id ? (
        <DrawerSection>
          <PaymentLicense id={payment.license_id} />
        </DrawerSection>
      ) : null}
      {showCustomer && payment.customer_id ? (
        <DrawerSection>
          <DetailSection
            title="Customer"
            aside={
              <Link to="/customers" search={{ id: payment.customer_id, tab: "payments" }}>
                Open customer
              </Link>
            }
          >
            <div className="flex min-w-0 items-start gap-2">
              {payment.customer_email ? (
                <Avatar name={payment.customer_name} email={payment.customer_email} size={22} />
              ) : null}
              <p className="min-w-0 wrap-anywhere">{payment.customer_email}</p>
            </div>
          </DetailSection>
        </DrawerSection>
      ) : null}
      <DrawerSection>
        <DetailSection title="Details" collapsible>
          <Facts
            items={[
              ...[
                ["Payment ID", payment.id],
                ["External payment ID", payment.external_payment_id],
                ["External order ID", payment.external_order_id],
                ["External subscription ID", payment.external_subscription_id],
                ["License ID", payment.license_id],
                ["Connection ID", payment.connection_id],
              ].flatMap(([label, value]) =>
                label && value ? [[label, <Mono key={label}>{value}</Mono>] as const] : [],
              ),
              ...payment.refunds.map(
                (refund, index) =>
                  [
                    payment.refunds.length === 1
                      ? "External refund ID"
                      : `External refund ID ${index + 1}`,
                    <Mono key={refund.id}>{refund.external_refund_id}</Mono>,
                  ] as const,
              ),
              ...(payment.imported_at
                ? ([["Imported on", formatDateTime(payment.imported_at)]] as const)
                : []),
            ]}
          />
        </DetailSection>
      </DrawerSection>
    </>
  );
}

function PaymentLicense({ id }: { id: string }) {
  const license = useOp("licenses.get", { license: id });
  const productId = license.data?.product_id;
  const product = useOp("products.get", { product: productId ?? "" }, { enabled: !!productId });
  const plans = useOp("plans.list", productId ? { product: productId } : {}, {
    enabled: !!productId,
  });
  const plan = plans.data?.plans.find(({ id }) => id === license.data?.plan_id);
  const failed = [license, product, plans].find((query) => query.error && !query.data);
  return (
    <DetailSection
      title="License"
      aside={
        <Link to="/licenses" search={{ id }}>
          Open license
        </Link>
      }
    >
      {failed?.error ? (
        <LoadFailure error={failed.error} retry={() => void failed.refetch()} />
      ) : license.data && product.data && plans.data ? (
        <>
          <p className="wrap-anywhere">
            {product.data.name}
            {plan ? ` · ${plan.name}` : null}
          </p>
          <p className="mt-1 text-muted">
            <Mono>{formatMaskedKey(license.data.key)}</Mono>
            {" · "}
            {license.data.paid_until ? formatDate(license.data.paid_until) : "Lifetime"}
          </p>
        </>
      ) : (
        <Skeleton label="Loading license…" />
      )}
    </DetailSection>
  );
}
