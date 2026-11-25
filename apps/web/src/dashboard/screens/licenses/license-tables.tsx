import { Unplug } from "lucide-react";
import { useState } from "react";
import { formatDate, formatMoney } from "../../../shared/format.ts";
import { SiteFavicon } from "../../../shared/SiteFavicon.tsx";
import { SiteRow } from "../../../shared/SiteRow.tsx";
import type { Output } from "../../api.ts";
import {
  Confirm,
  Empty,
  Facts,
  ShowMore,
  Status,
  Table,
  type Tone,
  Truncate,
  WriteButton,
} from "../../kit/index.ts";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { useOpMutation } from "../../query.ts";
import { ConnectionLabel, type Connections, type Payment } from "../customers/customer-tabs.tsx";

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
          <ul className="divide-y divide-border">
            {visible.map((site) => (
              <SiteRow
                key={site.id}
                className="ok-site-row py-2"
                site={site.site_url}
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
                    <WriteButton
                      size="sm"
                      className="max-[640px]:size-8 max-[640px]:rounded-input max-[640px]:px-0"
                      onClick={() => setSelected(site)}
                    >
                      <Unplug size={16} className="hidden max-[640px]:block" aria-hidden="true" />
                      <span className="max-[640px]:sr-only">Deactivate</span>
                    </WriteButton>
                  ) : (
                    <span className="text-[13px] text-muted">
                      <Status tone="muted">Deactivated</Status>
                      <span className="block">{formatDate(site.deactivated_at)}</span>
                    </span>
                  )
                }
              />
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
  connections,
}: {
  periods: License["periods"];
  payments: ReadonlyMap<string, Payment>;
  connections: Connections;
}) {
  if (periods.length === 0) return <Empty title="No periods" />;

  return (
    <Table
      head={[
        { key: "period", label: "Period", className: "tabular-nums" },
        { key: "paid", label: "Paid through", wide: true },
      ]}
      rows={periods.toReversed().map((period) => {
        const payment = period.payment_id ? payments.get(period.payment_id) : undefined;
        const count = period.interval_count ?? 1;
        return {
          key: period.id,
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
            payment ? (
              <>
                <ConnectionLabel connection={connections.get(payment.connection_id)} />
                <span className="block text-[13px] text-muted">
                  {formatMoney(payment.amount, payment.currency)}
                </span>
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
}: {
  subscriptions: License["subscriptions"];
  connections: Connections;
}) {
  if (subscriptions.length === 0) return <Empty title="No subscriptions" />;
  return (
    <ul className="divide-y divide-border">
      {subscriptions.map((subscription) => {
        const state = subscriptionStates[subscription.status];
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
              ]}
            />
          </li>
        );
      })}
    </ul>
  );
}
