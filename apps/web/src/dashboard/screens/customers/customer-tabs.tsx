import {
  formatDate,
  formatDateTime,
  formatMaskedKey,
  formatMoney,
} from "../../../shared/format.ts";
import type { DashboardOutput, Output } from "../../api.ts";
import { Country } from "../../kit/country.tsx";
import { DetailSection } from "../../kit/detail-section.tsx";
import { Empty, Facts, Mono, ProviderLabel, Status, Table, type Tone } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { PaymentRefundStatus, RefundList } from "../payments/refund-list.tsx";
import { LoadFailure } from "./load-failure.tsx";

export type Payment = DashboardOutput<"payments.listByCustomerWithMoney">["payments"][number];
type Customer = Output<"customers.get">;
type License = Output<"licenses.listByCustomer">["licenses"][number];
type Connection = { provider: string };
export type Connections = ReadonlyMap<string, Connection>;

export function ConnectionLabel({ connection }: { connection: Connection | undefined }) {
  if (!connection) return "Unknown provider";
  return <ProviderLabel provider={connection.provider} />;
}

export function Profile({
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
    <>
      <div className="mb-5 grid gap-4">
        <dl className="grid grid-cols-[64px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2">
          <dt className="text-muted">Email</dt>
          <dd className="wrap-anywhere">{customer.email}</dd>
          {customer.country ? (
            <>
              <dt className="text-muted">Country</dt>
              <dd>
                <Country code={customer.country} />
              </dd>
            </>
          ) : null}
          <dt className="text-muted">Provider</dt>
          <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {customer.accounts.length ? (
              customer.accounts.map((account) => (
                <ConnectionLabel
                  key={`${account.connection_id}:${account.external_customer_id}`}
                  connection={connections.get(account.connection_id)}
                />
              ))
            ) : (
              <span className="text-muted">No provider accounts</span>
            )}
          </dd>
        </dl>
      </div>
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
                    <Mono key="external-id">{account.external_customer_id}</Mono>,
                  ],
                ]}
              />
            ))}
          </div>
        ) : null}
      </DetailSection>
    </>
  );
}

export const paymentKind = { new: "New purchase", renewal: "Renewal", upgrade: "Upgrade" };
export const paymentBreakdown = [
  { key: "tax_amount", label: "Tax" },
  { key: "fee_amount", label: "Fee" },
  { key: "net_amount", label: "Net" },
] as const;

function money(amount: number | null, currency: string) {
  return amount === null ? (
    <span className="text-muted">Unavailable</span>
  ) : (
    formatMoney(amount, currency, "code")
  );
}

export function Payments({
  payments,
  connections,
  licenses,
}: {
  payments: readonly Payment[];
  connections: Connections;
  licenses: readonly License[];
}) {
  if (payments.length === 0) {
    return (
      <Empty title="No payments" text="Payments appear when the provider reports a paid order." />
    );
  }
  const keys = new Map(licenses.map((license) => [license.id, license.key]));
  return (
    <ul className="grid gap-1">
      {payments.map((payment) => {
        const key = payment.license_id === null ? undefined : keys.get(payment.license_id);
        return (
          <li key={payment.id} className="min-w-0">
            <DetailSection
              title={
                <span className="grid gap-0.5">
                  <span>{paymentKind[payment.kind]}</span>
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[13px] font-normal text-muted">
                    <span>{formatDate(payment.paid_at)}</span>
                    <ConnectionLabel connection={connections.get(payment.connection_id)} />
                  </span>
                </span>
              }
              aside={
                <span className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-right">
                  <PaymentRefundStatus payment={payment} />
                  <span className="whitespace-nowrap text-fg tabular-nums">
                    {money(payment.amount, payment.currency)}
                  </span>
                </span>
              }
              collapsible
            >
              <div className="grid gap-3">
                <Facts
                  items={[
                    ["Before tax", money(payment.amount, payment.currency)],
                    ...paymentBreakdown.map(
                      ({ key, label }) => [label, money(payment[key], payment.currency)] as const,
                    ),
                    ...(key
                      ? ([
                          ["License key", <Mono key="license-key">{formatMaskedKey(key)}</Mono>],
                        ] as const)
                      : []),
                  ]}
                />
                {payment.refunds.length > 0 ? <RefundList refunds={payment.refunds} /> : null}
                <DetailSection title="Details" collapsible>
                  <Facts
                    items={[
                      ...[
                        ["Payment ID", payment.id],
                        ["External payment ID", payment.external_payment_id],
                        ["External order ID", payment.external_order_id],
                        ["External subscription ID", payment.external_subscription_id],
                        ["License ID", payment.license_id],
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
                    ]}
                  />
                </DetailSection>
              </div>
            </DetailSection>
          </li>
        );
      })}
    </ul>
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

export function Emails({ customer }: { customer: string }) {
  const query = useOp("emails.list", { customer });
  if (!query.data) {
    return query.error ? (
      <LoadFailure error={query.error} retry={() => void query.refetch()} />
    ) : (
      <p role="status" className="text-muted">
        Loading emails…
      </p>
    );
  }
  if (query.data.emails.length === 0) return <Empty title="No emails sent" />;

  return (
    <Table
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
          </>,
          email.status === "sent" ? null : (
            <Status key="status" tone={emailTones.get(email.status) ?? "muted"}>
              <span className="capitalize">{email.status}</span>
            </Status>
          ),
          <span key="sent" className="inline-block max-w-28 whitespace-normal">
            {formatDateTime(email.sent_at ?? email.created_at)}
          </span>,
        ],
      }))}
    />
  );
}
