import { Link } from "@tanstack/react-router";
import { Avatar } from "../../../shared/Avatar.tsx";
import { ApiError } from "../../../shared/errors.ts";
import {
  formatDate,
  formatDateTime,
  formatMaskedKey,
  formatMoney,
} from "../../../shared/format.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import { Drawer, Facts, Mono, ProviderLabel, Status } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { paymentBreakdown, paymentKind } from "../customers/customer-tabs.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { PaymentRefundStatus, RefundList } from "./refund-list.tsx";

export function PaymentDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const query = useOp("payments.get", { payment: id });
  const payment = query.data;
  const missing = query.error instanceof ApiError && query.error.status === 404;
  const customer = payment?.customer_name || payment?.customer_email;
  const amount = payment && formatMoney(payment.amount, payment.currency, "code");
  const title = customer ? `Payment from ${customer}` : "Payment";

  return (
    <Drawer title={missing ? "Payment not found" : title} onClose={onClose}>
      {missing ? (
        <div className="ok-text-links grid gap-4 justify-items-start text-muted">
          <p>It may have been removed, or the link is from another account.</p>
          <Link
            from="/payments"
            to="/payments"
            search={(previous) => ({ ...previous, id: undefined })}
            replace
          >
            Payments
          </Link>
        </div>
      ) : payment ? (
        <div className="grid gap-2">
          <div className="mb-3 grid gap-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <p className="grid gap-0.5 wrap-anywhere">
                <span className="text-[22px] leading-tight tracking-tight tabular-nums">
                  {amount}
                </span>
                <span className="text-[13px] text-muted">Before tax</span>
              </p>
              {payment.refunds.length ? (
                <PaymentRefundStatus payment={payment} />
              ) : (
                <Status tone="ok">Paid</Status>
              )}
            </div>
            <Facts
              items={[
                ["Payment type", paymentKind[payment.kind]],
                ["Provider", <ProviderLabel key="provider" provider={payment.provider} />],
                ["Paid", formatDateTime(payment.paid_at)],
                ...paymentBreakdown.map(
                  ({ key, label }) =>
                    [
                      label,
                      payment[key] === null
                        ? "Not reported"
                        : formatMoney(payment[key], payment.currency, "code"),
                    ] as const,
                ),
              ]}
            />
          </div>
          {payment.refunds.length ? (
            <DetailSection
              title="Refunds"
              aside={payment.refunds.length.toLocaleString("en")}
              collapsible
            >
              <RefundList refunds={payment.refunds} />
            </DetailSection>
          ) : null}
          {payment.license_id ? <PaymentLicense id={payment.license_id} /> : null}
          {payment.customer_id ? (
            <DetailSection
              title="Customer"
              aside={
                <Link to="/customers" search={{ id: payment.customer_id, tab: "payments" }}>
                  Open customer
                </Link>
              }
            >
              <div className="flex min-w-0 items-center gap-2">
                {payment.customer_email ? (
                  <Avatar name={payment.customer_name} email={payment.customer_email} size={28} />
                ) : null}
                <p className="min-w-0 wrap-anywhere">{payment.customer_email}</p>
              </div>
            </DetailSection>
          ) : null}
          <DetailSection title="Details" collapsible>
            <Facts
              items={[
                ...[
                  ["Payment ID", payment.id],
                  ["External payment ID", payment.external_payment_id],
                  ["External order ID", payment.external_order_id],
                  ["External subscription ID", payment.external_subscription_id],
                  ["Connection ID", payment.connection_id],
                ].flatMap(([label, value]) =>
                  label && value ? [[label, <Mono key={label}>{value}</Mono>] as const] : [],
                ),
                ...(payment.imported_at
                  ? ([["Imported on", formatDateTime(payment.imported_at)]] as const)
                  : []),
              ]}
            />
          </DetailSection>
        </div>
      ) : query.error ? (
        <LoadFailure error={query.error} retry={() => void query.refetch()} />
      ) : (
        <p className="text-muted" role="status">
          Loading payment…
        </p>
      )}
    </Drawer>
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
        <p className="text-muted" role="status">
          Loading license…
        </p>
      )}
    </DetailSection>
  );
}
