import { Link } from "@tanstack/react-router";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Avatar } from "../../../shared/Avatar.tsx";
import { ApiError } from "../../../shared/errors.ts";
import { formatDate, formatMoney } from "../../../shared/format.ts";
import { ProviderMark, providerName } from "../../../shared/provider-mark.tsx";
import type { Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import { DrawerPanel, DrawerSection } from "../../kit/drawer.tsx";
import { Drawer, Facts, Mono, Status } from "../../kit/index.ts";
import { ProviderIcon } from "../../kit/provider-label.tsx";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";
import { ExternalId } from "../customers/customer-tabs.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { failedOf } from "../licenses/license-records.ts";
import { loadedCustomerLicense, loadedLicense } from "../licenses/loaded.ts";
import { loadedPayment } from "./loaded.ts";
import { displayPayment } from "./net.ts";
import { paymentKind } from "./payment-summary.tsx";
import { paymentStatus, RefundList } from "./refund-list.tsx";

type Payment = Output<"payments.get">;

const paymentBreakdown = [
  { key: "amount", label: "Sale amount" },
  { key: "tax_amount", label: "Tax" },
  { key: "fee_amount", label: "Fee" },
  { key: "net_amount", label: "Net proceeds" },
] as const;

export function PaymentDrawer({
  id,
  onClose,
  customerId,
}: { id: string } & (
  | { onClose: () => void; customerId?: never }
  | { onClose?: never; customerId: string }
)) {
  const query = useOp(
    "payments.get",
    { payment: id },
    { retry: false, placeholderData: () => loadedPayment(id) },
  );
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
          <Link from="/payments" to="/payments" search={true} replace>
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

function ProviderOrderLink({ provider, href }: { provider: string; href: string }) {
  const name = providerName(provider);
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${name}, open the order`}
      className="inline-flex max-w-full items-center gap-1.5 underline decoration-border underline-offset-4 hover:decoration-current"
    >
      <ProviderMark provider={provider} />
      <span className="min-w-0 wrap-anywhere">{name}</span>
      <ArrowUpRight size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
    </a>
  );
}

function PaymentDetails({ payment, showCustomer }: { payment: Payment; showCustomer: boolean }) {
  const { label, tone } = paymentStatus(payment);
  const amount = displayPayment(payment);
  return (
    <>
      <div className="mb-5 grid gap-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="grid gap-0.5 wrap-anywhere">
            <span className="text-[22px] leading-tight tracking-tight tabular-nums">
              {amount.value}
            </span>
            <span className="text-[13px] text-muted">{amount.label}</span>
          </p>
          <Status tone={tone}>{label}</Status>
        </div>
        <Facts
          items={[
            ...(showCustomer ? [["Payment type", paymentKind[payment.kind]] as const] : []),
            [
              "Provider",
              payment.order_dashboard_url ? (
                <ProviderOrderLink
                  key="provider"
                  provider={payment.provider}
                  href={payment.order_dashboard_url}
                />
              ) : (
                <ProviderIcon key="provider" provider={payment.provider} />
              ),
            ],
            ["Paid", <RelativeDate key="paid" value={payment.paid_at} />],
          ]}
        />
      </div>
      <DrawerSection title="Amounts">
        <Facts
          items={paymentBreakdown
            .filter(({ key }) => key !== (payment.net_amount === null ? "amount" : "net_amount"))
            .map(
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
          <PaymentLicense id={payment.license_id} customer={payment.customer_id} />
        </DrawerSection>
      ) : null}
      {payment.plan_id ? (
        <DrawerSection>
          <PaymentProduct plan={payment.plan_id} />
        </DrawerSection>
      ) : null}
      {showCustomer && payment.customer_id ? (
        <DrawerSection>
          <DetailSection title="Customer">
            <RelatedRecord kind="customer" id={payment.customer_id}>
              <span className="flex min-w-0 items-center gap-2">
                {payment.customer_email ? (
                  <Avatar name={payment.customer_name} email={payment.customer_email} size={22} />
                ) : null}
                <span className="min-w-0 wrap-anywhere">
                  {payment.customer_email || payment.customer_name || "Customer"}
                </span>
              </span>
            </RelatedRecord>
          </DetailSection>
        </DrawerSection>
      ) : null}
      <DrawerSection>
        <DetailSection title="Details" collapsible>
          <Facts
            items={[
              ...(
                [
                  ["Payment ID", payment.id, null],
                  ["External payment ID", payment.external_payment_id, null],
                  ["External order ID", payment.dashboard_order_id, payment.order_dashboard_url],
                  [
                    "Imported order ID",
                    payment.import_provider ? payment.external_order_id : null,
                    null,
                  ],
                  [
                    "External subscription ID",
                    payment.external_subscription_id,
                    payment.subscription_dashboard_url,
                  ],
                  ["License ID", payment.license_id, null],
                  ["Connection ID", payment.connection_id, null],
                ] as const
              ).flatMap(([label, value, url]) =>
                value
                  ? [
                      [
                        label,
                        <ExternalId key={label} id={value} url={url} provider={payment.provider} />,
                      ] as const,
                    ]
                  : [],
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
              ...(payment.import_provider
                ? ([["Import source", providerName(payment.import_provider)]] as const)
                : []),
              ...(payment.imported_at
                ? ([
                    ["Imported on", <RelativeDate key="imported" value={payment.imported_at} />],
                  ] as const)
                : []),
            ]}
          />
        </DetailSection>
      </DrawerSection>
    </>
  );
}

const recordRoutes = {
  license: "/licenses/$id",
  customer: "/customers/$id",
  product: "/products/$id",
} as const;

function RelatedRecord({
  kind,
  id,
  children,
}: {
  kind: "license" | "customer" | "product";
  id: string;
  children: ReactNode;
}) {
  return (
    <ul className="ok-action-list" data-no-last-divider>
      <li className="ok-action-row">
        <Link
          to={recordRoutes[kind]}
          params={{ id }}
          search={kind === "customer" ? { tab: "payments" } : {}}
          className="ok-record-row grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-(--radius-row) py-2.5 text-left"
        >
          <span className="sr-only">Open {kind}</span>
          <span className="min-w-0">{children}</span>
          <ChevronRight
            size={14}
            strokeWidth={1.5}
            aria-hidden="true"
            className="mt-1 text-muted"
          />
        </Link>
      </li>
    </ul>
  );
}

function PaymentProduct({ plan: planId }: { plan: string }) {
  const products = useOp("products.list", {});
  const plans = useOp("plans.list", {});
  const plan = plans.data?.plans.find(({ id }) => id === planId);
  const product = products.data?.products.find(({ id }) => id === plan?.product_id);
  const failed = failedOf(products, plans);
  return (
    <DetailSection title="Product">
      {failed?.error ? (
        <LoadFailure error={failed.error} retry={() => void failed.refetch()} />
      ) : plan && product ? (
        <RelatedRecord kind="product" id={product.id}>
          <span className="block wrap-anywhere">
            {product.name} · {plan.name}
          </span>
        </RelatedRecord>
      ) : products.data && plans.data ? (
        <p className="text-muted">Unknown product</p>
      ) : (
        <Skeleton label="Loading product…" />
      )}
    </DetailSection>
  );
}

function PaymentLicense({ id, customer }: { id: string; customer: string | null }) {
  const record = useOp("licenses.get", { license: id });
  const [row] = useState(
    () => loadedLicense(id) ?? (customer ? loadedCustomerLicense(id, customer) : undefined),
  );
  const license = record.data ?? row;
  const products = useOp("products.list", {});
  const plans = useOp("plans.list", {});
  const product = products.data?.products.find(({ id }) => id === license?.product_id);
  const plan = plans.data?.plans.find(({ id }) => id === license?.plan_id);
  const failed = failedOf(record, products, plans);
  return (
    <DetailSection title="License">
      {failed?.error ? (
        <LoadFailure error={failed.error} retry={() => void failed.refetch()} />
      ) : license && products.data && plans.data ? (
        <RelatedRecord kind="license" id={id}>
          <span className="block wrap-anywhere">
            {product?.name ?? "Unknown product"}
            {plan ? ` · ${plan.name}` : null}
          </span>
          <span className="mt-0.5 block text-[13px] text-muted wrap-anywhere">
            <Mono>{license.key}</Mono> ·{" "}
            {license.paid_until ? formatDate(license.paid_until) : "Lifetime"}
          </span>
        </RelatedRecord>
      ) : (
        <Skeleton label="Loading license…" />
      )}
    </DetailSection>
  );
}
