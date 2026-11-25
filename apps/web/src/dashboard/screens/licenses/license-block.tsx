import type { ReactNode } from "react";
import { formatDate, formatMoney } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import { CopyButton, Facts, Mono } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import type { Connections, Payment } from "../customers/customer-tabs.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { LicenseActions } from "./license-actions.tsx";
import { PeriodsTable, SitesList, SubscriptionsList } from "./license-tables.tsx";
import { LicenseStatus } from "./status.tsx";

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

  return (
    <LicenseBlock license={license} activeSites={active} {...records}>
      <header className="ok-drawer-header grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1">
        <div className="min-w-0 flex-1 wrap-anywhere">
          <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[16px]">
            <span>{product?.name ?? "Unknown product"}</span>
            {plan?.name ? <span className="font-normal text-muted">{plan.name}</span> : null}
            <LicenseStatus state={license.state} />
          </h3>
        </div>
        <LicenseActions
          license={license}
          plan={plan}
          activeSites={active}
          priceWarning={priceWarning}
          inline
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
}: Records & {
  license: License;
  activeSites: number;
  children?: ReactNode;
}) {
  return (
    <article className="grid min-w-0 gap-4 border-border [&+&]:mt-5 [&+&]:border-t [&+&]:pt-5">
      {children}
      <div className="flex items-center justify-between gap-3 rounded-input bg-well py-1.5 pr-1.5 pl-3">
        <div className="min-w-0 wrap-anywhere">
          <Mono>{license.key}</Mono>
        </div>
        <CopyButton value={license.key} label="Copy key" icon />
      </div>
      <Facts
        items={[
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

      <div className="grid gap-2">
        <DetailSection title="Sites">
          <SitesList sites={license.activations} siteExemption={license.site_exemption} />
        </DetailSection>
        <DetailSection
          title="Periods"
          aside={license.periods.length.toLocaleString("en")}
          collapsible
        >
          <PeriodsTable periods={license.periods} payments={payments} connections={connections} />
        </DetailSection>
        <DetailSection
          title="Subscriptions"
          aside={license.subscriptions.length.toLocaleString("en")}
          collapsible
        >
          <SubscriptionsList subscriptions={license.subscriptions} connections={connections} />
        </DetailSection>
        <DetailSection title="Details" collapsible>
          <LicenseDetails license={license} />
        </DetailSection>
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
