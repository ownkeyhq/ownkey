import { useState } from "react";
import { formatDate, formatMoney } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import {
  Confirm,
  Empty,
  ShowMore,
  Status,
  Table,
  type Tone,
  Truncate,
  WriteButton,
} from "../../kit/index.ts";
import { useOpMutation } from "../../query.ts";
import { ConnectionLabel, type Connections, type Payment } from "../customers/customer-tabs.tsx";

type License = Output<"licenses.get">;
type Site = License["activations"][number];

export function SitesTable({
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
      <Empty title="No sites yet" text="Sites appear here once the key is activated on them." />
    );
  }
  return (
    <>
      <ShowMore
        items={sites.toSorted((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))}
        limit={5}
      >
        {(visible) => (
          <Table
            head={[
              { key: "site", label: "Site", wide: true },
              { key: "seen", label: "Last seen", className: "max-[480px]:hidden tabular-nums" },
              {
                key: "action",
                label: <span className="sr-only">Actions</span>,
                className: "text-right",
              },
            ]}
            rows={visible.map((site) => ({
              key: site.id,
              cells: [
                <>
                  <Truncate title={site.site_url}>
                    {site.site_url.replace(/^https?:\/\//, "")}
                  </Truncate>
                  {siteExemption && site.kind !== "production" ? (
                    <span className="block text-[13px] text-muted">
                      {site.kind === "staging" ? "Staging" : "Local"}, does not count
                    </span>
                  ) : null}
                  <span className="hidden text-[13px] text-muted max-[480px]:block">
                    Last seen {formatDate(site.last_seen_at)}
                  </span>
                </>,
                <span key="seen" className="text-muted">
                  {formatDate(site.last_seen_at)}
                </span>,
                site.deactivated_at === null ? (
                  <WriteButton key="deactivate" size="sm" onClick={() => setSelected(site)}>
                    Deactivate
                  </WriteButton>
                ) : (
                  <span key="deactivated" className="text-[13px] text-muted">
                    <Status tone="muted">Deactivated</Status>
                    <span className="block">{formatDate(site.deactivated_at)}</span>
                  </span>
                ),
              ],
            }))}
          />
        )}
      </ShowMore>
      {selected ? (
        <Confirm
          title="Deactivate this site?"
          text={
            <p>
              <strong>{selected.site_url.replace(/^https?:\/\//, "")}</strong>. It stops getting
              updates until the key is activated there again.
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
                  {formatMoney(payment.amount, payment.currency, "code")}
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

export function SubscriptionsTable({
  subscriptions,
  connections,
}: {
  subscriptions: License["subscriptions"];
  connections: Connections;
}) {
  if (subscriptions.length === 0) return <Empty title="No subscriptions" />;
  return (
    <Table
      head={[
        { key: "provider", label: "Provider", wide: true },
        { key: "status", label: "Status" },
        { key: "amount", label: "Amount", className: "text-right tabular-nums" },
        { key: "end", label: "Period ends", className: "text-right tabular-nums" },
      ]}
      rows={subscriptions.map((subscription) => {
        const state = subscriptionStates[subscription.status];
        return {
          key: subscription.id,
          cells: [
            <>
              <ConnectionLabel connection={connections.get(subscription.connection_id)} />
              {subscription.payment_method === "paypal" ? (
                <span className="block text-[13px] text-muted">PayPal</span>
              ) : null}
            </>,
            <>
              <Status tone={state.tone}>{state.label}</Status>
              {subscription.cancel_at_period_end ? (
                <span className="block text-[13px] text-muted">Cancels at period end</span>
              ) : null}
            </>,
            subscription.amount === null || subscription.currency === null
              ? "—"
              : formatMoney(subscription.amount, subscription.currency),
            subscription.current_period_end ? formatDate(subscription.current_period_end) : "—",
          ],
        };
      })}
    />
  );
}
