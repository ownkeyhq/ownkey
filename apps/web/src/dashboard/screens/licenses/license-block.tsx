import type { ReactNode } from "react";
import { formatDate, formatMoney } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { CopyButton, Facts, Mono, Section, Status } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import type { Connections, Payment } from "../customers/customer-tabs.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { LicenseActions } from "./license-actions.tsx";
import { PeriodsTable, SitesTable, SubscriptionsTable } from "./license-tables.tsx";
import { type LicenseState, LicenseStatus } from "./status.tsx";

type License = Output<"licenses.get">;

type Records = {
  connections: Connections;
  payments: ReadonlyMap<string, Payment>;
};

export function activeSiteCount(license: License) {
  return license.activations.filter(
    (site) =>
      site.deactivated_at === null && (site.kind === "production" || !license.site_exemption),
  ).length;
}

export function CustomerLicenseBlock({
  id,
  product,
  plan,
  priceWarning,
  ...records
}: Records & {
  id: string;
  product: Output<"products.list">["products"][number] | undefined;
  plan: Output<"plans.list">["plans"][number] | undefined;
  priceWarning: boolean;
}) {
  const query = useOp("licenses.get", { license: id });
  const license = query.data;
  if (!license) {
    return query.error ? (
      <LoadFailure error={query.error} retry={() => void query.refetch()} />
    ) : (
      <p role="status" className="text-muted">
        Loading license…
      </p>
    );
  }
  const active = activeSiteCount(license);
  const disabled = license.disabled_at !== null;
  const expired = license.paid_until !== null && Date.parse(license.paid_until) < Date.now();

  return (
    <LicenseBlock license={license} activeSites={active} {...records}>
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0 flex-1 wrap-anywhere">
          <h3 className="text-[16px]">
            {product?.name ?? "Unknown product"}
            {plan?.name ? <span className="font-normal text-muted"> · {plan.name}</span> : null}
          </h3>
          {disabled ? (
            <Status tone="danger">Disabled</Status>
          ) : expired ? (
            <Status tone="warn">Expired</Status>
          ) : null}
        </div>
        <LicenseActions
          license={license}
          plan={plan}
          activeSites={active}
          priceWarning={priceWarning}
        />
      </header>
    </LicenseBlock>
  );
}

export function LicenseBlock({
  license,
  activeSites,
  connections,
  payments,
  children,
  state = "valid",
}: Records & {
  license: License;
  activeSites: number;
  children?: ReactNode;
  state?: LicenseState;
}) {
  return (
    <article className="min-w-0 border-border pb-6 [&+&]:border-t [&+&]:pt-7">
      {children}
      <div className="my-4 flex items-center justify-between gap-3 rounded-input border border-border bg-subtle px-3 py-2">
        <div className="min-w-0 wrap-anywhere">
          <Mono>{license.key}</Mono>
        </div>
        <CopyButton value={license.key} />
      </div>
      <Facts
        items={[
          ...(state === "valid"
            ? []
            : [["Status", <LicenseStatus key="status" state={state} />] as const]),
          ["Paid until", license.paid_until === null ? "Lifetime" : formatDate(license.paid_until)],
          [
            "Sites",
            `${activeSites.toLocaleString("en")} of ${license.activation_limit?.toLocaleString("en") ?? "unlimited"}`,
          ],
          [
            "Support until",
            license.support_until === null ? "—" : formatDate(license.support_until),
          ],
          ...(license.locked_renewal_amount !== null && license.locked_renewal_currency !== null
            ? [
                [
                  "Renews at",
                  formatMoney(license.locked_renewal_amount, license.locked_renewal_currency),
                ] as const,
              ]
            : []),
        ]}
      />

      <div className="[--gap-section:24px]">
        <Section title="Sites">
          <SitesTable sites={license.activations} siteExemption={license.site_exemption} />
        </Section>
        <Section title="Periods">
          <PeriodsTable periods={license.periods} payments={payments} connections={connections} />
        </Section>
        <Section title="Subscriptions">
          <SubscriptionsTable subscriptions={license.subscriptions} connections={connections} />
        </Section>
        <Section title="Details">
          <LicenseDetails license={license} />
        </Section>
      </div>
    </article>
  );
}

function LicenseDetails({ license }: { license: License }) {
  return (
    <Facts
      items={[
        ["License ID", <Mono key="id">{license.id}</Mono>],
        ["Product ID", <Mono key="product">{license.product_id}</Mono>],
        ["Plan ID", <Mono key="plan">{license.plan_id}</Mono>],
        ["Source", license.source],
        ...(license.external_license_id
          ? [
              [
                "External license ID",
                <Mono key="external-id">{license.external_license_id}</Mono>,
              ] as const,
            ]
          : []),
        ...(license.disabled_at ? [["Disabled on", formatDate(license.disabled_at)] as const] : []),
        ...(license.disabled_reason ? [["Disabled reason", license.disabled_reason] as const] : []),
        ...license.subscriptions.map(
          (subscription, index) =>
            [
              license.subscriptions.length === 1
                ? "External subscription ID"
                : `External subscription ID ${index + 1}`,
              <Mono key="subscription">{subscription.external_subscription_id}</Mono>,
            ] as const,
        ),
        ...license.periods
          .filter((period) => period.payment_id)
          .map(
            (period, index) =>
              [
                `Period payment ID ${index + 1}`,
                <Mono key="payment">{period.payment_id}</Mono>,
              ] as const,
          ),
      ]}
    />
  );
}
