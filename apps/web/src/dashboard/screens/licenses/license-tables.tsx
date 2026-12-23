import { Link, useNavigate } from "@tanstack/react-router";
import { Unplug } from "lucide-react";
import { useContext, useId, useState } from "react";
import { errorText } from "../../../shared/errors.ts";
import { formatDate, formatMoney } from "../../../shared/format.ts";
import { HoldButton } from "../../../shared/HoldButton.tsx";
import { SiteFavicon } from "../../../shared/SiteFavicon.tsx";
import { SiteRow } from "../../../shared/SiteRow.tsx";
import type { Output } from "../../api.ts";
import {
  Confirm,
  Empty,
  Facts,
  RoleContext,
  ShowMore,
  Status,
  Table,
  type Tone,
  Truncate,
  WriteButton,
} from "../../kit/index.ts";
import { ProviderLabel } from "../../kit/provider-label.tsx";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { Tooltip } from "../../kit/tooltip.tsx";
import { useOpMutation } from "../../query.ts";
import { ConnectionLabel, type Connections, type Payment } from "../customers/customer-tabs.tsx";
import { displayPayment } from "../payments/net.ts";

type License = Output<"licenses.get">;
type Site = License["activations"][number];

export function SitesList({
  sites,
  siteExemption,
}: {
  sites: readonly Site[];
  siteExemption: boolean;
}) {
  const [selected, setSelected] = useState<Site>();
  const rowId = useId();
  const { canWrite, confirmed } = useContext(RoleContext);
  const deactivate = useOpMutation("activations.deactivate", {
    invalidates: ["activations", "licenses"],
  });

  if (sites.length === 0) {
    return (
      <p className="text-[13px] text-muted">No sites yet. They appear here after activation.</p>
    );
  }
  return (
    <>
      <ShowMore
        items={sites.toSorted((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))}
        limit={5}
      >
        {(visible) => (
          <ul className="ok-action-list" data-no-last-divider>
            {visible.map((site) => (
              <SiteRow
                key={site.id}
                className="ok-action-row py-2.5"
                site={site.site_url}
                labelId={`${rowId}-${site.id}`}
                label={
                  <Truncate title={site.site_url}>
                    {site.site_url.replace(/^https?:\/\//, "")}
                  </Truncate>
                }
                detail={
                  <>
                    <RelativeDate
                      value={site.first_seen_at}
                      prefix="Activated"
                      lastSeen={site.last_seen_at}
                    />
                    {siteExemption && site.kind !== "production"
                      ? ` · ${site.kind === "staging" ? "Staging" : "Local"}, does not count`
                      : null}
                  </>
                }
                trailing={
                  site.deactivated_at === null ? (
                    canWrite ? (
                      <>
                        <div className="ok-hold-pointer">
                          <HoldButton
                            disabled={!confirmed || deactivate.isPending}
                            description={`${rowId}-${site.id}`}
                            onAssistiveConfirm={() => setSelected(site)}
                            onConfirm={async () => {
                              try {
                                await deactivate.mutateAsync({ activation: site.id });
                                return true;
                              } catch {
                                return false;
                              }
                            }}
                          />
                        </div>
                        <WriteButton
                          size="sm"
                          disabled={deactivate.isPending}
                          className="ok-confirm-touch size-8 rounded-input px-0"
                          aria-label="Deactivate"
                          aria-describedby={`${rowId}-${site.id}`}
                          onClick={() => setSelected(site)}
                        >
                          <Unplug size={16} aria-hidden="true" />
                        </WriteButton>
                      </>
                    ) : (
                      <WriteButton size="sm">Deactivate</WriteButton>
                    )
                  ) : (
                    <span className="text-[13px] text-muted">
                      <Status tone="muted">Deactivated</Status>
                      <span className="block">{formatDate(site.deactivated_at)}</span>
                    </span>
                  )
                }
              >
                {deactivate.error && deactivate.variables?.activation === site.id && !selected ? (
                  <p role="alert" className="ok-error mt-1 text-[13px] wrap-anywhere">
                    {errorText(deactivate.error)}
                  </p>
                ) : null}
              </SiteRow>
            ))}
          </ul>
        )}
      </ShowMore>
      {selected ? (
        <Confirm
          title="Deactivate this site?"
          text={
            <p>
              <strong className="inline-flex max-w-full items-center gap-2 align-middle">
                <SiteFavicon site={selected.site_url} />
                {selected.site_url.replace(/^https?:\/\//, "")}
              </strong>
              . It stops getting updates until the key is activated there again.
            </p>
          }
          confirm="Deactivate site"
          busyLabel="Deactivating…"
          open
          onOpenChange={(open) => {
            if (!open) setSelected(undefined);
          }}
          onConfirm={() => deactivate.mutateAsync({ activation: selected.id })}
        />
      ) : null}
    </>
  );
}

const periodOrigins: Record<License["periods"][number]["origin"], string> = {
  payment: "Recorded payment",
  manual: "Added by hand",
  edd_import: "Imported from EDD",
  lemonsqueezy_import: "Imported from Lemon Squeezy",
};

export function PeriodsTable({
  periods,
  payments,
}: {
  periods: License["periods"];
  payments: ReadonlyMap<string, Payment>;
}) {
  const navigate = useNavigate();
  if (periods.length === 0) return <Empty title="No periods" />;

  return (
    <Table
      chevron
      head={[
        { key: "period", label: "Period", className: "tabular-nums" },
        { key: "paid", label: "Paid through", wide: true },
      ]}
      rows={periods.toReversed().map((period) => {
        const paymentId = period.payment_id;
        const payment = paymentId ? payments.get(paymentId) : undefined;
        const paidThrough = payment && { provider: payment.provider, ...displayPayment(payment) };
        const count = period.interval_count ?? 1;
        return {
          key: period.id,
          ...(paymentId
            ? { onOpen: () => void navigate({ to: "/payments/$id", params: { id: paymentId } }) }
            : {}),
          cells: [
            <div key="period" className="whitespace-normal">
              {formatDate(period.starts_at)} to{" "}
              {period.ends_at === null ? "lifetime" : formatDate(period.ends_at)}
              {period.interval !== null || period.ends_at === null ? (
                <span className="block text-[13px] text-muted">
                  {period.interval === null
                    ? "Lifetime"
                    : `${count} ${period.interval}${count === 1 ? "" : "s"}`}
                </span>
              ) : null}
              {period.voided_at ? (
                <Status tone="danger">Voided {formatDate(period.voided_at)}</Status>
              ) : null}
            </div>,
            paidThrough ? (
              <>
                <ProviderLabel provider={paidThrough.provider} />
                <Tooltip content={paidThrough.label}>
                  {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard focus reveals the amount basis. */}
                  <span className="block text-[13px] text-muted" tabIndex={0}>
                    {paidThrough.value}
                    <span className="sr-only">, {paidThrough.label}</span>
                  </span>
                </Tooltip>
              </>
            ) : (
              periodOrigins[period.origin]
            ),
          ],
        };
      })}
    />
  );
}

const subscriptionStates: Record<
  License["subscriptions"][number]["status"],
  { tone: Tone; label: string }
> = {
  active: { tone: "ok", label: "Active" },
  past_due: { tone: "warn", label: "Past due" },
  canceled: { tone: "muted", label: "Canceled" },
  ended: { tone: "muted", label: "Ended" },
  paused: { tone: "warn", label: "Paused" },
};

export function SubscriptionsList({
  subscriptions,
  connections,
  payments,
}: {
  subscriptions: License["subscriptions"];
  connections: Connections;
  payments: ReadonlyMap<string, Payment>;
}) {
  if (subscriptions.length === 0) return <Empty title="No subscriptions" />;
  return (
    <ul className="divide-y divide-border">
      {subscriptions.map((subscription) => {
        const state = subscriptionStates[subscription.status];
        const latestPayment = [...payments.values()].find(
          (payment) =>
            payment.connection_id === subscription.connection_id &&
            payment.external_subscription_id === subscription.external_subscription_id,
        );
        return (
          <li key={subscription.id} className="grid gap-2 py-3 first:pt-0">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                <ConnectionLabel connection={connections.get(subscription.connection_id)} />
                {subscription.payment_method === "paypal" ? (
                  <span className="text-[13px] text-muted">PayPal</span>
                ) : null}
              </div>
              <Status tone={state.tone}>{state.label}</Status>
            </div>
            {subscription.cancel_at_period_end ? (
              <p className="text-[13px] text-muted">Cancels at period end</p>
            ) : null}
            <Facts
              items={[
                [
                  "Amount",
                  subscription.amount === null || subscription.currency === null
                    ? "—"
                    : formatMoney(subscription.amount, subscription.currency),
                ],
                [
                  "Period ends",
                  subscription.current_period_end
                    ? formatDate(subscription.current_period_end)
                    : "—",
                ],
                ...(latestPayment
                  ? ([
                      [
                        "Payment",
                        <Link
                          key="payment"
                          className="underline decoration-border underline-offset-4 hover:decoration-current"
                          to="/payments/$id"
                          params={{ id: latestPayment.id }}
                        >
                          Open latest payment
                        </Link>,
                      ],
                    ] as const)
                  : []),
              ]}
            />
          </li>
        );
      })}
    </ul>
  );
}
