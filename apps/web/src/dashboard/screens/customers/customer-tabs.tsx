import { formatDate, formatDateTime, formatMoney } from "../../../shared/format.ts";
import type { DashboardOutput, Output } from "../../api.ts";
import {
  Empty,
  Facts,
  Mono,
  ProviderMark,
  providerName,
  Section,
  Status,
  Table,
  type Tone,
} from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { LoadFailure } from "./load-failure.tsx";

export type Payment = DashboardOutput<"payments.listByCustomerWithMoney">["payments"][number];
type Customer = Output<"customers.get">;
type License = Output<"licenses.listByCustomer">["licenses"][number];
type Connection = Output<"connections.list">["connections"][number];
export type Connections = ReadonlyMap<string, Connection>;

export function ConnectionLabel({ connection }: { connection: Connection | undefined }) {
  if (!connection) return "Unknown provider";
  return (
    <span className="inline-flex items-center gap-2">
      <ProviderMark provider={connection.provider} />
      {providerName(connection.provider)}
    </span>
  );
}

const regions = new Intl.DisplayNames(["en"], { type: "region", fallback: "code" });

function countryName(country: string | null) {
  if (!country) return "Unknown";
  try {
    return regions.of(country);
  } catch {
    return country;
  }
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
      <div className="max-[760px]:[&>dl>div:first-child]:col-span-2">
        <Facts
          items={[
            ["Email", customer.email],
            ["Name", customer.name || "—"],
            ["Country", countryName(customer.country)],
            ["Added to Ownkey", formatDate(customer.created_at)],
            ...(customer.edd_created_on
              ? [["EDD customer since", formatDate(customer.edd_created_on)] as const]
              : []),
            ...(firstPurchase
              ? [["First recorded purchase", formatDate(firstPurchase.paid_at)] as const]
              : []),
          ]}
        />
      </div>
      <Section title="Provider accounts">
        {customer.accounts.length === 0 ? (
          <Empty
            title="No provider accounts"
            text="An account is linked when this customer pays through a provider."
          />
        ) : (
          <ul className="grid gap-2">
            {customer.accounts.map((account) => (
              <li key={`${account.connection_id}:${account.external_customer_id}`}>
                <ConnectionLabel connection={connections.get(account.connection_id)} />
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Details">
        <Facts items={[["Customer ID", <Mono key="id">{customer.id}</Mono>]]} />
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
      </Section>
    </>
  );
}

const paymentKind = { new: "New purchase", renewal: "Renewal", upgrade: "Upgrade" };
const paymentBreakdown = [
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
    <>
      <Table
        head={[
          { key: "date", label: "Date", className: "pr-2 tabular-nums max-[480px]:align-top" },
          {
            key: "provider",
            label: "Provider",
            className: "pr-2 max-[480px]:align-top",
            wide: true,
          },
          {
            key: "amount",
            label: "Pre-tax amount",
            className: "pr-2 text-right tabular-nums max-[480px]:pr-0",
          },
          ...paymentBreakdown.map(({ key, label }) => ({
            key,
            label,
            className: "pr-2 text-right tabular-nums max-[480px]:hidden",
          })),
        ]}
        rows={payments.flatMap((payment) => {
          const key = payment.license_id === null ? undefined : keys.get(payment.license_id);
          return [
            {
              key: payment.id,
              cells: [
                <>
                  {formatDate(payment.paid_at)}
                  <span className="block text-[13px] text-muted">{paymentKind[payment.kind]}</span>
                </>,
                <>
                  <ConnectionLabel connection={connections.get(payment.connection_id)} />
                  {key ? (
                    <span className="block text-[13px] text-muted">
                      <Mono>{key.length > 4 ? `•••• ${key.slice(-4)}` : "••••"}</Mono>
                    </span>
                  ) : null}
                </>,
                <>
                  {money(payment.amount, payment.currency)}
                  <dl className="hidden gap-y-0.5 pt-1 text-[13px] max-[480px]:grid">
                    {paymentBreakdown.map(({ key, label }) => (
                      <div key={key} className="flex justify-end gap-2">
                        <dt className="text-muted">{label}</dt>
                        <dd>{money(payment[key], payment.currency)}</dd>
                      </div>
                    ))}
                  </dl>
                </>,
                ...paymentBreakdown.map(({ key }) => money(payment[key], payment.currency)),
              ],
            },
            ...payment.refunds.map((refund) => ({
              key: refund.id,
              cells: [
                <span key="date" className="pl-3 text-muted">
                  {formatDate(refund.refunded_at)}
                </span>,
                <Status key="refund-kind" tone={refund.kind === "chargeback" ? "danger" : "muted"}>
                  {refund.kind === "chargeback" ? "Chargeback" : "Refund"}
                </Status>,
                `−${formatMoney(refund.amount, refund.currency, "code")}`,
              ],
            })),
          ];
        })}
      />
      <Section title="Details">
        <div className="divide-y divide-border border-y border-border">
          {payments.map((payment) => (
            <div key={payment.id} className="grid gap-4 py-4">
              <p className="text-muted">
                {formatDate(payment.paid_at)} ·{" "}
                {formatMoney(payment.amount, payment.currency, "code")}
              </p>
              <Facts
                items={[
                  ["Payment ID", <Mono key="id">{payment.id}</Mono>],
                  [
                    "External payment ID",
                    <Mono key="external-id">{payment.external_payment_id}</Mono>,
                  ],
                  ...(payment.external_order_id
                    ? [
                        [
                          "External order ID",
                          <Mono key="order">{payment.external_order_id}</Mono>,
                        ] as const,
                      ]
                    : []),
                  ...(payment.external_subscription_id
                    ? [
                        [
                          "External subscription ID",
                          <Mono key="subscription">{payment.external_subscription_id}</Mono>,
                        ] as const,
                      ]
                    : []),
                  ...(payment.license_id
                    ? [["License ID", <Mono key="license">{payment.license_id}</Mono>] as const]
                    : []),
                  ...payment.refunds.map(
                    (refund, index) =>
                      [
                        payment.refunds.length === 1
                          ? "External refund ID"
                          : `External refund ID ${index + 1}`,
                        <Mono key="refund">{refund.external_refund_id}</Mono>,
                      ] as const,
                  ),
                ]}
              />
            </div>
          ))}
        </div>
      </Section>
    </>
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
