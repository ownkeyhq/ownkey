import { useCallback, useState } from "react";
import { CopyButton } from "../../shared/CopyButton.tsx";
import { formatDate, formatDateTime, formatMoney, fractionDigits } from "../../shared/format.ts";
import { type DashboardOutput, type Output, op } from "../api.ts";
import { InclusivePriceWarning } from "../InclusivePriceWarning.tsx";
import { Action, Empty, LoadError, Loading, Table, useLoad } from "../ui.tsx";

type Detail = Output<"licenses.get">;
type Brand = Output<"brands.list">["brands"][number];

interface Card {
  customer: Output<"customers.get">;
  licenses: Detail[];
  payments: DashboardOutput<"payments.listByCustomerWithMoney">["payments"];
  emails: Output<"emails.list">["emails"];
  products: Map<string, string>;
  plans: Map<string, string>;
  brands: Brand[];
  priceWarningProducts: Set<string>;
}

async function loadCard(id: string): Promise<Card> {
  const [
    customer,
    { licenses },
    { payments },
    { emails },
    { products },
    { plans },
    { brands },
    { connection_ids },
  ] = await Promise.all([
    op("customers.get", { customer: id }),
    op("licenses.listByCustomer", { customer: id }),
    op("payments.listByCustomerWithMoney", { customer: id }),
    op("emails.list", { customer: id }),
    op("products.list", {}),
    op("plans.list", {}),
    op("brands.list", {}),
    op("connections.listPriceWarnings", {}),
  ]);
  const warnedConnections = new Set(connection_ids);
  const warnedBrands = new Set(
    brands
      .filter(
        (b) => b.checkout_connection_id !== null && warnedConnections.has(b.checkout_connection_id),
      )
      .map((b) => b.id),
  );
  const details = await Promise.all(licenses.map((l) => op("licenses.get", { license: l.id })));
  return {
    customer,
    licenses: details,
    payments,
    emails,
    products: new Map(products.map((p) => [p.id, p.name])),
    plans: new Map(plans.map((p) => [p.id, p.name])),
    brands,
    priceWarningProducts: new Set(
      products.filter((p) => warnedBrands.has(p.brand_id)).map((p) => p.id),
    ),
  };
}

export function licenseStatus(license: {
  disabled_at: string | null;
  paid_until: string | null;
}): [string, string] {
  if (license.disabled_at !== null) return ["Disabled", "status-danger"];
  if (license.paid_until !== null && Date.parse(license.paid_until) < Date.now()) {
    return ["Expired", "status-warn"];
  }
  return ["Valid", "status-ok"];
}

function length(interval: "month" | "year" | null, count: number | null): string {
  if (interval === null) return "Lifetime";
  const n = count ?? 1;
  return `${n} ${interval}${n === 1 ? "" : "s"}`;
}

export function CustomerCard({ id, canWrite }: { id: string; canWrite: boolean }) {
  const load = useCallback(() => loadCard(id), [id]);
  const [state, reload] = useLoad(load);

  return (
    <div className="stack page">
      <p>
        <a href="#/customers" className="small muted">
          ← Customers
        </a>
      </p>
      {state.kind === "loading" && <Loading what="the customer" />}
      {state.kind === "error" && (
        <LoadError what="The customer" message={state.message} retry={() => reload()} />
      )}
      {state.kind === "ok" && (
        <CardView card={state.data} canWrite={canWrite} refresh={() => reload(true)} />
      )}
    </div>
  );
}

function CardView({
  card,
  canWrite,
  refresh,
}: {
  card: Card;
  canWrite: boolean;
  refresh: () => void;
}) {
  const { customer } = card;
  const [brand, setBrand] = useState(card.brands[0]?.id ?? "");
  const keyOf = new Map(card.licenses.map((l) => [l.id, l.key]));
  const firstPurchase = card.payments.findLast((payment) => payment.kind === "new");

  return (
    <>
      <header className="spread page-head">
        <div>
          <h1 className="wrap">{customer.email}</h1>
          <p className="muted">
            {[
              customer.name,
              customer.country,
              customer.edd_created_on
                ? `EDD customer since ${formatDate(customer.edd_created_on)}`
                : null,
              `Added to Ownkey ${formatDate(customer.created_at)}`,
              firstPurchase === undefined
                ? null
                : `First recorded purchase ${formatDate(firstPurchase.paid_at)}`,
            ]
              .filter((part) => part !== null && part !== "")
              .join(" · ")}
          </p>
        </div>
        {canWrite && card.brands.length > 0 && (
          <Action
            label="Send sign-in link"
            confirmLabel="Send link"
            onConfirm={() => op("emails.sendSignInLink", { customer: customer.id, brand })}
          >
            <label className="field">
              <span>Brand</span>
              <select className="input" value={brand} onChange={(e) => setBrand(e.target.value)}>
                {card.brands.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          </Action>
        )}
      </header>

      <section className="stack">
        <h2>Licenses</h2>
        {card.licenses.length === 0 ? (
          <Empty>No licenses for this customer.</Empty>
        ) : (
          card.licenses.map((license) => (
            <LicensePanel
              key={license.id}
              license={license}
              product={card.products.get(license.product_id) ?? license.product_id}
              plan={card.plans.get(license.plan_id) ?? license.plan_id}
              priceWarning={card.priceWarningProducts.has(license.product_id)}
              open={card.licenses.length <= 3}
              canWrite={canWrite}
              refresh={refresh}
            />
          ))
        )}
      </section>

      <section className="stack">
        <h2>Payments</h2>
        {card.payments.length === 0 ? (
          <Empty>No payments for this customer.</Empty>
        ) : (
          <Table label="Payments">
            <thead>
              <tr>
                <th>Paid</th>
                <th>Kind</th>
                <th className="num">Pre-tax amount</th>
                <th className="num">Tax</th>
                <th className="num">Fee</th>
                <th className="num">Net</th>
                <th>Refunds</th>
                <th>License</th>
                <th>Provider id</th>
              </tr>
            </thead>
            <tbody>
              {card.payments.map((payment) => (
                <tr key={payment.id}>
                  <td className="nowrap">{formatDate(payment.paid_at)}</td>
                  <td className="capitalize">{payment.kind}</td>
                  <td className="num nowrap">
                    {formatMoney(payment.amount, payment.currency, "code")}
                  </td>
                  {(["tax_amount", "fee_amount", "net_amount"] as const).map((field) => (
                    <td key={field} className="num nowrap">
                      {payment[field] === null ? (
                        <span className="muted">Unavailable</span>
                      ) : (
                        formatMoney(payment[field], payment.currency, "code")
                      )}
                    </td>
                  ))}
                  <td>
                    {payment.refunds.length === 0 ? (
                      <span className="muted">—</span>
                    ) : (
                      payment.refunds.map((refund) => (
                        <span key={refund.id} className="status status-danger">
                          {refund.kind === "chargeback" ? "Chargeback" : "Refund"}{" "}
                          {formatMoney(refund.amount, refund.currency)},{" "}
                          {formatDate(refund.refunded_at)}
                        </span>
                      ))
                    )}
                  </td>
                  <td className="mono truncate cell-id" title={payment.license_id ?? undefined}>
                    {payment.license_id === null
                      ? "—"
                      : (keyOf.get(payment.license_id) ?? payment.license_id)}
                  </td>
                  <td className="mono truncate cell-id" title={payment.external_payment_id}>
                    {payment.external_payment_id}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>

      <section className="stack">
        <h2>Emails</h2>
        {card.emails.length === 0 ? (
          <Empty>No emails sent to this customer.</Empty>
        ) : (
          <Table label="Emails">
            <thead>
              <tr>
                <th>Created</th>
                <th>Template</th>
                <th>To</th>
                <th>Status</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {card.emails.map((email) => (
                <tr key={email.id}>
                  <td className="nowrap">{formatDateTime(email.created_at)}</td>
                  <td className="mono">{email.template}</td>
                  <td className="truncate" title={email.to}>
                    {email.to}
                  </td>
                  <td className="nowrap">{email.status}</td>
                  <td className="truncate error" title={email.error ?? undefined}>
                    {email.error}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>
    </>
  );
}

function LicensePanel({
  license,
  product,
  plan,
  priceWarning,
  open,
  canWrite,
  refresh,
}: {
  license: Detail;
  product: string;
  plan: string;
  priceWarning: boolean;
  open: boolean;
  canWrite: boolean;
  refresh: () => void;
}) {
  const [status, statusClass] = licenseStatus(license);
  const [interval, setPeriodInterval] = useState<"year" | "month">("year");
  const [count, setCount] = useState("1");
  const [limit, setLimit] = useState(license.activation_limit?.toString() ?? "");
  const [currency, setCurrency] = useState(license.locked_renewal_currency ?? "USD");
  const [amount, setAmount] = useState(
    license.locked_renewal_amount === null || license.locked_renewal_currency === null
      ? ""
      : (
          license.locked_renewal_amount /
          10 ** fractionDigits(license.locked_renewal_currency)
        ).toString(),
  );
  const active = license.activations.filter((a) => a.deactivated_at === null);

  return (
    <details className="panel license-panel" open={open}>
      <summary>
        <span className="license-title">
          <span className="wrap">
            <strong>{product}</strong> <span className="muted">· {plan}</span>
          </span>
          <span className="summary-key mono muted truncate">{license.key}</span>
        </span>
        <span className={`status ${statusClass}`}>{status}</span>
      </summary>
      <div className="license-body stack">
        <div className="keybox">
          <span className="mono">{license.key}</span>
          <CopyButton value={license.key} />
        </div>
        <dl className="facts">
          <div>
            <dt>Paid until</dt>
            <dd>{license.paid_until === null ? "Lifetime" : formatDate(license.paid_until)}</dd>
          </div>
          <div>
            <dt>Support until</dt>
            <dd>{license.support_until === null ? "—" : formatDate(license.support_until)}</dd>
          </div>
          <div>
            <dt>Site limit</dt>
            <dd>
              {license.activation_limit === null
                ? "No limit"
                : `${active.filter((a) => a.kind === "production").length} of ${license.activation_limit}`}
            </dd>
          </div>
          <div>
            <dt>Locked price</dt>
            <dd>
              {license.locked_renewal_amount === null || license.locked_renewal_currency === null
                ? "—"
                : formatMoney(license.locked_renewal_amount, license.locked_renewal_currency)}
            </dd>
          </div>
          <div>
            <dt>Source</dt>
            <dd className="wrap">{license.source}</dd>
          </div>
          {license.disabled_at !== null && (
            <div>
              <dt>Disabled</dt>
              <dd>
                {formatDate(license.disabled_at)}
                {license.disabled_reason === null ? "" : `, ${license.disabled_reason}`}
              </dd>
            </div>
          )}
        </dl>

        {canWrite && (
          <div className="row actions">
            <Action
              label="Add period"
              confirmLabel="Add period"
              onConfirm={() =>
                op("licenses.addPeriod", {
                  license: license.id,
                  interval,
                  interval_count: Number(count),
                })
              }
              onDone={refresh}
            >
              <div className="row">
                <label className="field narrow">
                  <span>Count</span>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={100}
                    required
                    value={count}
                    onChange={(e) => setCount(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Interval</span>
                  <select
                    className="input"
                    value={interval}
                    onChange={(e) =>
                      setPeriodInterval(e.target.value === "month" ? "month" : "year")
                    }
                  >
                    <option value="year">Years</option>
                    <option value="month">Months</option>
                  </select>
                </label>
              </div>
            </Action>
            <Action
              label="Set limit"
              confirmLabel="Save limit"
              onConfirm={() =>
                op("licenses.setLimit", {
                  license: license.id,
                  activation_limit: limit.trim() === "" ? null : Number(limit),
                })
              }
              onDone={refresh}
            >
              <label className="field narrow">
                <span>Production sites (empty for no limit)</span>
                <input
                  className="input"
                  type="number"
                  min={0}
                  value={limit}
                  onChange={(e) => setLimit(e.target.value)}
                />
              </label>
            </Action>
            <Action
              label="Set locked price"
              confirmLabel="Save price"
              onConfirm={() =>
                op("licenses.setLockedPrice", {
                  license: license.id,
                  amount: Math.round(Number(amount) * 10 ** fractionDigits(currency)),
                  currency,
                })
              }
              onDone={refresh}
            >
              {priceWarning && <InclusivePriceWarning />}
              <div className="row">
                <label className="field narrow">
                  <span>Amount</span>
                  <input
                    className="input"
                    inputMode="decimal"
                    required
                    pattern="[0-9]+([.][0-9]{1,3})?"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                </label>
                <label className="field narrow">
                  <span>Currency</span>
                  <input
                    className="input"
                    required
                    pattern="[A-Za-z]{3}"
                    maxLength={3}
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                  />
                </label>
              </div>
            </Action>
            <Action
              label="Resend email"
              confirmLabel="Resend license email"
              onConfirm={() => op("emails.resendLicense", { license: license.id })}
              onDone={refresh}
            />
            {license.disabled_at === null ? (
              <Action
                label="Disable"
                confirmLabel="Disable license"
                danger
                onConfirm={() => op("licenses.disable", { license: license.id })}
                onDone={refresh}
              />
            ) : (
              <Action
                label="Enable"
                confirmLabel="Enable license"
                onConfirm={() => op("licenses.enable", { license: license.id })}
                onDone={refresh}
              />
            )}
          </div>
        )}

        <h3>Periods</h3>
        {license.periods.length === 0 ? (
          <Empty>No periods.</Empty>
        ) : (
          <Table label="Periods">
            <thead>
              <tr>
                <th>Starts</th>
                <th>Ends</th>
                <th>Length</th>
                <th>Payment</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {license.periods.map((period) => (
                <tr key={period.id} className={period.voided_at === null ? "" : "voided"}>
                  <td className="nowrap">{formatDate(period.starts_at)}</td>
                  <td className="nowrap">
                    {period.ends_at === null ? "Lifetime" : formatDate(period.ends_at)}
                  </td>
                  <td className="nowrap">{length(period.interval, period.interval_count)}</td>
                  <td className="mono truncate cell-id" title={period.payment_id ?? undefined}>
                    {period.payment_id ?? <span className="muted">Manual</span>}
                  </td>
                  <td>
                    {period.voided_at === null ? (
                      <span className="status status-ok">Counted</span>
                    ) : (
                      <span className="status status-danger">
                        Voided {formatDate(period.voided_at)}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}

        <h3>Sites</h3>
        {license.activations.length === 0 ? (
          <Empty>No sites yet.</Empty>
        ) : (
          <Table label="Sites">
            <thead>
              <tr>
                <th>Site</th>
                <th>Kind</th>
                <th>Last seen</th>
                <th>State</th>
                {canWrite && <th aria-label="Actions" />}
              </tr>
            </thead>
            <tbody>
              {license.activations.map((site) => (
                <tr key={site.id}>
                  <td className="truncate cell-url" title={site.site_url}>
                    {site.site_url}
                  </td>
                  <td className="capitalize">{site.kind}</td>
                  <td className="nowrap">{formatDate(site.last_seen_at)}</td>
                  <td className="nowrap">
                    {site.deactivated_at === null ? (
                      <span className="status status-ok">Active</span>
                    ) : (
                      <span className="status status-muted">
                        Deactivated {formatDate(site.deactivated_at)}
                      </span>
                    )}
                  </td>
                  {canWrite && (
                    <td className="cell-action">
                      {site.deactivated_at === null && (
                        <Action
                          label="Deactivate"
                          confirmLabel="Deactivate site"
                          danger
                          onConfirm={() => op("activations.deactivate", { activation: site.id })}
                          onDone={refresh}
                        />
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        )}

        {license.subscriptions.length > 0 && (
          <>
            <h3>Subscriptions</h3>
            <Table label="Subscriptions">
              <thead>
                <tr>
                  <th>Status</th>
                  <th className="num">Amount</th>
                  <th>Period ends</th>
                  <th>Provider id</th>
                </tr>
              </thead>
              <tbody>
                {license.subscriptions.map((sub) => (
                  <tr key={sub.id}>
                    <td className="nowrap">
                      <span
                        className={`status ${sub.status === "active" ? "status-ok" : sub.status === "past_due" ? "status-warn" : "status-muted"}`}
                      >
                        {sub.status === "past_due"
                          ? "Past due"
                          : sub.status[0]?.toUpperCase() + sub.status.slice(1)}
                      </span>
                      {sub.cancel_at_period_end && (
                        <span className="muted small"> · cancels at period end</span>
                      )}
                    </td>
                    <td className="num nowrap">
                      {sub.amount === null || sub.currency === null
                        ? "—"
                        : formatMoney(sub.amount, sub.currency)}
                    </td>
                    <td className="nowrap">
                      {sub.current_period_end === null ? "—" : formatDate(sub.current_period_end)}
                    </td>
                    <td className="mono truncate cell-id" title={sub.external_subscription_id}>
                      {sub.external_subscription_id}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </>
        )}
      </div>
    </details>
  );
}
