import { Link } from "@tanstack/react-router";
import { ApiError } from "../../../shared/errors.ts";
import {
  formatDate,
  formatDateTime,
  formatMaskedKey,
  formatMoney,
} from "../../../shared/format.ts";
import { Drawer, Facts, Mono, providerName, Section, Status } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { paymentBreakdown, paymentKind } from "../customers/customer-tabs.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";

export function PaymentDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const query = useOp("payments.get", { payment: id });
  const payment = query.data;
  const missing = query.error instanceof ApiError && query.error.status === 404;
  const customer = payment?.customer_name || payment?.customer_email;
  const amount = payment && formatMoney(payment.amount, payment.currency, "code");
  const title = customer ? `Payment from ${customer}` : "Payment";

  return (
    <Drawer
      title={missing ? "Payment not found" : title}
      rest={amount ? `${amount} before tax` : undefined}
      onClose={onClose}
    >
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
        <>
          <p className="mb-5 wrap-anywhere text-muted">
            {paymentKind[payment.kind]}, paid {formatDate(payment.paid_at)} through{" "}
            {providerName(payment.provider)}.
          </p>
          <Facts
            items={[
              ["Pre-tax amount", amount],
              ...paymentBreakdown.map(
                ({ key, label }) =>
                  [
                    label,
                    payment[key] === null
                      ? "Not reported"
                      : formatMoney(payment[key], payment.currency, "code"),
                  ] as const,
              ),
              ["Paid", formatDateTime(payment.paid_at)],
            ]}
          />
          {payment.refunds.length ? (
            <Section title="Refunds">
              <ul className="divide-y divide-border border-y border-border">
                {payment.refunds.map((refund) => (
                  <li
                    key={refund.id}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2"
                  >
                    <Status tone={refund.kind === "chargeback" ? "danger" : "muted"}>
                      {refund.kind === "chargeback" ? "Chargeback" : "Refund"} on{" "}
                      {formatDate(refund.refunded_at)}
                    </Status>
                    <span className="tabular-nums">
                      −{formatMoney(refund.amount, refund.currency, "code")}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
          {payment.license_id ? <PaymentLicense id={payment.license_id} /> : null}
          {payment.customer_id ? (
            <Section
              title="Customer"
              aside={
                <Link to="/customers" search={{ id: payment.customer_id, tab: "payments" }}>
                  Open customer
                </Link>
              }
            >
              <p className="wrap-anywhere">{payment.customer_email}</p>
            </Section>
          ) : null}
          <Section title="Details">
            <Facts
              items={[
                ["Payment ID", payment.id],
                ["External payment ID", payment.external_payment_id],
                ["External order ID", payment.external_order_id],
                ["External subscription ID", payment.external_subscription_id],
                ["Connection ID", payment.connection_id],
                ["Imported on", payment.imported_at ? formatDateTime(payment.imported_at) : null],
              ].flatMap(([label, value]) =>
                label && value ? [[label, <Mono key={label}>{value}</Mono>] as const] : [],
              )}
            />
          </Section>
        </>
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
    <Section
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
    </Section>
  );
}
