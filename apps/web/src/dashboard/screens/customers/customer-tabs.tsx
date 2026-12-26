import { ArrowUpRight, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import {
  formatDate,
  formatDateTime,
  formatMaskedKey,
  formatMoney,
} from "../../../shared/format.ts";
import { providerName } from "../../../shared/provider-mark.tsx";
import type { DashboardOutput, Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import { Facts, Mono, ProviderLabel, Status, Table, type Tone, Truncate } from "../../kit/index.ts";
import { rowIntent } from "../../kit/intent.ts";
import { ProviderIcon } from "../../kit/provider-label.tsx";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { rowPress } from "../../kit/table.tsx";
import { Tooltip } from "../../kit/tooltip.tsx";
import { preloadLicense, preloadPayment } from "../../preload.ts";
import { useOp } from "../../query.ts";
import { PaymentProductNames } from "../payments/payment-summary.tsx";
import { PaymentAmount } from "../payments/refund-list.tsx";
import { LoadFailure } from "./load-failure.tsx";
import { CustomerStatus } from "./summary.tsx";

export type Payment = DashboardOutput<"payments.listByCustomerWithMoney">["payments"][number];
type Customer = Output<"customers.get">;
type License = Output<"licenses.listByCustomer">["licenses"][number];
type Connection = { provider: string };
export type Connections = ReadonlyMap<string, Connection>;

export function ConnectionLabel({ connection }: { connection: Connection | undefined }) {
  if (!connection) return "Unknown provider";
  return <ProviderLabel provider={connection.provider} />;
}

export function ExternalId({
  id,
  url,
  provider,
}: {
  id: string;
  url: string | null;
  provider: string | undefined;
}) {
  if (!url || !provider) return <Mono>{id}</Mono>;
  return (
    <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <Mono>{id}</Mono>
      <ProviderLink href={url} provider={provider} />
    </span>
  );
}

function ProviderLink({ href, provider }: { href: string; provider: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="underline decoration-border underline-offset-4 hover:decoration-current"
    >
      Open in {providerName(provider)}
      <ArrowUpRight
        size={14}
        strokeWidth={1.75}
        aria-hidden="true"
        className="ml-0.5 inline align-[-2px]"
      />
    </a>
  );
}

export function CustomerDetails({
  customer,
  connections,
  payments,
}: {
  customer: Customer;
  connections: Connections;
  payments: readonly Payment[];
}) {
  const firstPurchase = payments.findLast((payment) => payment.kind === "new");
  return (
    <DetailSection title="Details" collapsible>
      <Facts
        items={[
          ["Customer ID", <Mono key="id">{customer.id}</Mono>],
          ["Added to Ownkey", formatDate(customer.created_at)],
          ...(customer.edd_created_on
            ? [["EDD customer since", formatDate(customer.edd_created_on)] as const]
            : []),
          ...(firstPurchase
            ? [["First recorded purchase", formatDate(firstPurchase.paid_at)] as const]
            : []),
        ]}
      />
      {customer.accounts.length > 0 ? (
        <div className="mt-4 grid gap-4 border-t border-border pt-4">
          {customer.accounts.map((account) => (
            <Facts
              key={`${account.connection_id}:${account.external_customer_id}`}
              items={[
                [
                  "Provider",
                  <ConnectionLabel
                    key="provider"
                    connection={connections.get(account.connection_id)}
                  />,
                ],
                [
                  "External customer ID",
                  <ExternalId
                    key="external-id"
                    id={account.external_customer_id}
                    url={account.dashboard_url}
                    provider={connections.get(account.connection_id)?.provider}
                  />,
                ],
              ]}
            />
          ))}
        </div>
      ) : null}
    </DetailSection>
  );
}

export function CustomerLicenses({
  licenses,
  catalog,
  onPick,
}: {
  licenses: readonly License[];
  catalog: (license: License) => {
    product?: { name: string } | undefined;
    plan?: { name: string } | undefined;
  };
  onPick: (id: string) => void;
}) {
  if (licenses.length === 0) return <p className="text-muted">No licenses</p>;
  return (
    <ul className="ok-action-list">
      {licenses.toReversed().map((license) => {
        const { product, plan } = catalog(license);
        return (
          <RecordRow
            key={license.id}
            id={license.id}
            onIntent={preloadLicense}
            onPick={onPick}
            aside={
              license.disabled_at ? (
                <Status tone="danger">Disabled</Status>
              ) : (
                <span className="whitespace-nowrap text-[13px] text-muted">
                  {license.paid_until === null ? (
                    "Lifetime"
                  ) : (
                    <>
                      <span className="sr-only">Paid until </span>
                      {formatDate(license.paid_until)}
                    </>
                  )}
                </span>
              )
            }
          >
            <span className="block font-medium text-fg">
              <Truncate>{product?.name ?? "Unknown product"}</Truncate>
            </span>
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[13px] text-muted">
              {plan ? <Truncate>{plan.name}</Truncate> : null}
              <Mono>{formatMaskedKey(license.key)}</Mono>
            </span>
          </RecordRow>
        );
      })}
    </ul>
  );
}

export type SalesOnlySubscription = Output<"customers.listSubscriptions">["subscriptions"][number];

export function CustomerSubscriptions({
  subscriptions,
  catalog,
  connections,
}: {
  subscriptions: readonly SalesOnlySubscription[];
  catalog: (ids: Pick<License, "product_id" | "plan_id">) => {
    product?: { name: string } | undefined;
    plan?: { name: string } | undefined;
  };
  connections: Connections;
}) {
  return (
    <ul className="grid gap-4">
      {subscriptions.map((subscription) => {
        const { product, plan } = catalog(subscription);
        const provider = connections.get(subscription.connection_id)?.provider;
        return (
          <li
            key={subscription.id}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2"
          >
            <span className="min-w-0">
              <span className="block font-medium">
                <Truncate>{product?.name ?? "Unknown product"}</Truncate>
              </span>
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[13px] text-muted">
                {plan ? <Truncate>{plan.name}</Truncate> : null}
                {subscription.amount !== null && subscription.currency ? (
                  <span className="tabular-nums">
                    {formatMoney(subscription.amount, subscription.currency)}
                  </span>
                ) : null}
                {subscription.dashboard_url && provider ? (
                  <ProviderLink href={subscription.dashboard_url} provider={provider} />
                ) : null}
              </span>
            </span>
            {subscription.status === "active" && subscription.current_period_end ? (
              <span className="whitespace-nowrap text-[13px] text-muted">
                {subscription.cancel_at_period_end ? "Ends" : "Renews"}{" "}
                {formatDate(subscription.current_period_end)}
              </span>
            ) : (
              <CustomerStatus status={subscription.status} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function Payments({
  payments,
  onPick,
}: {
  payments: readonly Payment[];
  onPick: (id: string) => void;
}) {
  if (payments.length === 0) {
    return (
      <p className="text-muted">
        No payments. Payments appear when the provider reports a paid order.
      </p>
    );
  }
  return (
    <ul className="ok-action-list">
      {payments.map((payment) => (
        <RecordRow
          key={payment.id}
          id={payment.id}
          onIntent={preloadPayment}
          onPick={onPick}
          aside={<PaymentAmount payment={payment} focusable={false} />}
        >
          <span className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2">
            <ProviderIcon provider={payment.provider} />
            <span className="min-w-0 font-medium text-fg">
              <PaymentProductNames products={payment.products} />
            </span>
            <span className="col-start-2 flex flex-wrap items-baseline gap-x-2 text-[13px] text-muted">
              <span className="whitespace-nowrap">
                <RelativeDate value={payment.paid_at} focusable={false} />
              </span>
            </span>
          </span>
        </RecordRow>
      ))}
    </ul>
  );
}

function RecordRow({
  id,
  onIntent,
  onPick,
  aside,
  children,
}: {
  id: string;
  onIntent: (id: string) => void;
  onPick: (id: string) => void;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="ok-action-row" {...rowIntent(() => onIntent(id))}>
      <button
        type="button"
        className="group/payment ok-record-row grid cursor-pointer grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-2 rounded-(--radius-row) py-2.5 text-left"
        data-drawer-opener={id}
        aria-haspopup="dialog"
        onClick={() => onPick(id)}
        {...rowPress}
      >
        <span className="min-w-0">{children}</span>
        <span>{aside}</span>
        <ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" className="mt-1 text-muted" />
      </button>
    </li>
  );
}

const templates = new Map([
  ["license_issued", "License email"],
  ["login_link", "Sign-in link"],
  ["renew_reminder", "Renewal reminder"],
  ["license_expired", "License expired"],
]);

const emailTones = new Map<string, Tone>([
  ["queued", "muted"],
  ["sending", "info"],
  ["failed", "danger"],
]);

type DeliveryStatus = NonNullable<Output<"emails.list">["emails"][number]["delivery_status"]>;

const deliveryStates: Record<DeliveryStatus, { label: string; tone: Tone }> = {
  delivered: { label: "Delivered", tone: "ok" },
  deferred: { label: "Delayed", tone: "warn" },
  bounced: { label: "Bounced", tone: "danger" },
  failed: { label: "Not delivered", tone: "danger" },
  rejected: { label: "Rejected", tone: "danger" },
  complained: { label: "Marked as spam", tone: "warn" },
};

function EmailStatus({ email }: { email: Output<"emails.list">["emails"][number] }) {
  if (email.status !== "sent") {
    return (
      <Status tone={emailTones.get(email.status) ?? "muted"}>
        <span className="capitalize">{email.status}</span>
      </Status>
    );
  }
  if (email.delivery_status === null) return null;
  const { label, tone } = deliveryStates[email.delivery_status];
  if (email.delivered_at === null) {
    return <Status tone={tone}>{label}</Status>;
  }
  const accepted = `Accepted ${formatDateTime(email.delivered_at)}`;
  return (
    <Tooltip content={accepted}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens from the keyboard */}
      <span tabIndex={0}>
        <Status tone={tone}>{label}</Status>
        <span className="sr-only">{accepted}</span>
      </span>
    </Tooltip>
  );
}

function deliveryReason(email: Output<"emails.list">["emails"][number]) {
  const delivered = email.delivery_status === "delivered" || email.delivery_status === "complained";
  return email.status === "sent" && !delivered ? email.delivery_error : null;
}

export function Emails({ customer }: { customer: string }) {
  const query = useOp("emails.list", { customer });
  if (!query.data) {
    return query.error ? (
      <LoadFailure error={query.error} retry={() => void query.refetch()} />
    ) : (
      <Skeleton label="Loading emails…" />
    );
  }
  if (query.data.emails.length === 0) return <p className="text-muted">No emails sent</p>;

  return (
    <Table
      hideHead
      head={[
        { key: "template", label: "Email", wide: true },
        { key: "status", label: "Status" },
        { key: "sent", label: "Sent", className: "text-right tabular-nums" },
      ]}
      rows={query.data.emails.map((email) => ({
        key: email.id,
        cells: [
          <>
            <span>{templates.get(email.template) ?? email.template.replaceAll("_", " ")}</span>
            <span className="block text-[13px] wrap-anywhere text-muted">{email.to}</span>
            {email.error ? (
              <span className="ok-error block text-[13px] wrap-anywhere">{email.error}</span>
            ) : null}
            {deliveryReason(email) ? (
              <span className="block text-[13px] wrap-anywhere text-muted">
                {deliveryReason(email)}
              </span>
            ) : null}
          </>,
          <EmailStatus key="status" email={email} />,
          <span key="sent" className="inline-block max-w-28 whitespace-normal">
            <RelativeDate value={email.sent_at ?? email.created_at} />
          </span>,
        ],
      }))}
    />
  );
}
