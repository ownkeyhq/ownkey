import type { ReactNode } from "react";
import {
  formatDate,
  formatDateTime,
  formatMoney,
  paymentGraceNotice,
} from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import { CopyButton, Facts, Mono } from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { type Connections, ExternalId, type Payment } from "../customers/customer-tabs.tsx";
import { LicenseDevices } from "./license-devices.tsx";
import { PeriodsTable, SitesList, SubscriptionsList } from "./license-tables.tsx";

type License = Output<"licenses.get">;
type LicenseSummary = Pick<
  License,
  | "key"
  | "key_visible"
  | "source"
  | "paid_until"
  | "support_until"
  | "activation_limit"
  | "locked_renewal_amount"
  | "locked_renewal_currency"
  | "payment_grace_until"
>;

export function activeSiteCount(license: License) {
  return license.activations.filter(
    (site) =>
      site.deactivated_at === null && (site.kind === "production" || !license.site_exemption),
  ).length;
}

export function LicenseBlock({
  license,
  activeSites,
  children,
}: {
  license: LicenseSummary;
  activeSites: number | undefined;
  children: ReactNode;
}) {
  return (
    <article className="grid min-w-0 gap-4">
      <div className="flex items-center justify-between gap-3 rounded-input bg-subtle py-1.5 pr-1.5 pl-3">
        <div className="min-w-0 wrap-anywhere">
          <Mono>{license.key}</Mono>
          <p className="text-[13px] text-muted">
            {license.key_visible !== false ? "Key shown to buyers" : "Key hidden from buyers"}
          </p>
        </div>
        <CopyButton value={license.key} label="Copy key" icon />
      </div>
      {license.payment_grace_until && (
        <p className="text-[13px] text-warn">{paymentGraceNotice(license.payment_grace_until)}</p>
      )}
      <Facts
        items={[
          license.source === "trial" && license.paid_until !== null
            ? ["Trial ends", formatDateTime(license.paid_until)]
            : [
                "Paid until",
                license.paid_until === null ? "Lifetime" : formatDate(license.paid_until),
              ],
          [
            "Sites",
            `${activeSites?.toLocaleString("en") ?? "—"} of ${license.activation_limit?.toLocaleString("en") ?? "unlimited"}`,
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

      {children}
    </article>
  );
}

export function LicenseSections({
  license,
  connections,
  payments,
}: {
  license: License;
  connections: Connections | undefined;
  payments: ReadonlyMap<string, Payment> | undefined;
}) {
  const loading = <Skeleton label="Loading payments…" />;
  return (
    <div className="grid gap-2">
      <DetailSection title="Sites">
        <SitesList sites={license.activations} siteExemption={license.site_exemption} />
      </DetailSection>
      <LicenseDevices key={license.id} license={license} />
      <DetailSection
        title="Periods"
        aside={license.periods.length.toLocaleString("en")}
        collapsible
      >
        {payments ? <PeriodsTable periods={license.periods} payments={payments} /> : loading}
      </DetailSection>
      <DetailSection
        title="Subscriptions"
        aside={license.subscriptions.length.toLocaleString("en")}
        collapsible
      >
        {connections && payments ? (
          <SubscriptionsList
            subscriptions={license.subscriptions}
            connections={connections}
            payments={payments}
          />
        ) : (
          loading
        )}
      </DetailSection>
      <DetailSection title="Details" collapsible>
        {connections ? <LicenseDetails license={license} connections={connections} /> : loading}
      </DetailSection>
    </div>
  );
}

function LicenseDetails({ license, connections }: { license: License; connections: Connections }) {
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
              <ExternalId
                key="subscription"
                id={subscription.external_subscription_id}
                url={subscription.dashboard_url}
                provider={connections.get(subscription.connection_id)?.provider}
              />,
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
