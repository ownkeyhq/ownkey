import { useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { formatDateTime } from "../../../shared/format.ts";
import {
  Confirm,
  Drawer,
  Empty,
  Facts,
  Mono,
  Page,
  providerName,
  Section,
  Select,
  ShowMore,
  Table,
  Truncate,
} from "../../kit/index.ts";
import { useOp, useOpMutation } from "../../query.ts";
import { ActivityTabs } from "../../shell/activity-tabs.tsx";
import { useBrandSelection } from "../../shell/brand.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { type ActivityConnection, ConnectionName, useActivityConnections } from "./connections.tsx";
import { FindLicense, type LinkTarget, MatchLicenseById } from "./match-licenses.tsx";

const matchStates = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
];

function reasonLabel(reason: string) {
  switch (reason) {
    case "no_match":
      return "No license found";
    case "several_matches":
      return "Several licenses match";
    default:
      return reason;
  }
}

export function MatchQueue() {
  const { id, resolved = false } = useSearch({ from: "/match-queue" });
  const navigate = useNavigate({ from: "/match-queue" });
  const { filter: brand, filterReady } = useBrandSelection();
  const list = useOp("matchQueue.list", { resolved }, { enabled: filterReady });
  const connections = useActivityConnections();
  const items =
    brand && connections.data
      ? list.data?.items.filter(
          ({ connection_id }) => connections.data?.get(connection_id)?.brand_id === brand,
        )
      : brand
        ? undefined
        : list.data?.items;

  return (
    <Page title="Activity">
      <ActivityTabs />
      <div className="mt-5 mb-4">
        <Select
          label="Status"
          options={matchStates}
          value={resolved ? "resolved" : "open"}
          onChange={(value) =>
            void navigate({
              search: (previous) => ({
                ...previous,
                resolved: value === "resolved",
                id: undefined,
              }),
            })
          }
        />
      </div>
      {connections.error ? (
        <LoadFailure error={connections.error} retry={connections.retry} />
      ) : null}
      {!items ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <p className="text-muted" role="status">
            Loading match queue…
          </p>
        )
      ) : items.length === 0 ? (
        resolved ? (
          <Empty
            title="No resolved matches"
            text="Choose Open to see subscriptions waiting for a match."
          />
        ) : (
          <Empty
            title="Nothing to match"
            text="Subscriptions appear here when Ownkey cannot tell which license they renew."
          />
        )
      ) : (
        <ShowMore items={items} limit={50}>
          {(items) => (
            <Table
              chevron
              openColumn="subscription"
              head={[
                {
                  key: "connection",
                  label: "Connection",
                  wide: true,
                  className: "max-[760px]:hidden",
                },
                { key: "subscription", label: "Subscription", wide: true },
                { key: "reason", label: "Reason", wide: true },
                {
                  key: "received",
                  label: "Received",
                  className: "tabular-nums text-muted max-[760px]:hidden",
                },
              ]}
              rows={items.map((item) => ({
                key: item.id,
                onOpen: () =>
                  void navigate({ search: (previous) => ({ ...previous, id: item.id }) }),
                cells: [
                  <ConnectionName
                    key="connection"
                    connection={connections.data?.get(item.connection_id)}
                  />,
                  <>
                    <Mono>
                      <Truncate>{item.external_subscription_id}</Truncate>
                    </Mono>
                    <span className="mt-0.5 block text-[13px] font-normal text-muted min-[761px]:hidden">
                      <ConnectionName connection={connections.data?.get(item.connection_id)} />
                    </span>
                  </>,
                  <Truncate key="reason">{reasonLabel(item.reason)}</Truncate>,
                  formatDateTime(item.created_at),
                ],
              }))}
            />
          )}
        </ShowMore>
      )}
      {id ? (
        <MatchDrawer
          key={id}
          id={id}
          resolved={resolved}
          connections={connections.data}
          onClose={() => void navigate({ search: (previous) => ({ ...previous, id: undefined }) })}
        />
      ) : null}
    </Page>
  );
}

function MatchDrawer({
  id,
  resolved,
  connections,
  onClose,
}: {
  id: string;
  resolved: boolean;
  connections: Map<string, ActivityConnection> | undefined;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<LinkTarget | null>(null);
  const resolve = useOpMutation("matchQueue.resolve", { invalidates: ["matchQueue", "licenses"] });
  const current = useOp("matchQueue.list", { resolved });
  const item = current.data?.items.find((item) => item.id === id);
  const other = useOp(
    "matchQueue.list",
    { resolved: !resolved },
    { enabled: Boolean(current.data) && !item },
  );
  const match = resolve.data ?? item ?? other.data?.items.find((item) => item.id === id);
  const connection = match && connections?.get(match.connection_id);

  return (
    <Drawer
      title={
        match
          ? match.resolved_at
            ? "Matched subscription"
            : "Unmatched subscription"
          : "Subscription"
      }
      onClose={() => {
        if (target) setTarget(null);
        else onClose();
      }}
    >
      {match ? (
        <>
          <div className="[&>dl>div:first-child]:col-span-full">
            <Facts
              items={[
                ["Connection", connection?.label ?? "Unknown connection"],
                ["Reason", reasonLabel(match.reason)],
                ["Received", formatDateTime(match.created_at)],
              ]}
            />
          </div>
          <Section title="Subscription">
            <SubscriptionSummary
              payload={match.payload}
              subscriptionId={match.external_subscription_id}
            />
          </Section>
          {match.resolved_license_id ? (
            <Section title="Linked license">
              <MatchLicenseById id={match.resolved_license_id} />
            </Section>
          ) : (
            <>
              <Section title="Candidate licenses">
                {match.candidates.length === 0 ? (
                  <Empty
                    title="No candidate licenses"
                    text="No license matched the previous subscription. Find it by key or the buyer's email below."
                  />
                ) : (
                  <ShowMore items={match.candidates} limit={10}>
                    {(visible) => (
                      <ul className="divide-y divide-border border-y border-border">
                        {visible.map((id) => (
                          <li key={id}>
                            <MatchLicenseById
                              id={id}
                              onLink={setTarget}
                              linking={resolve.isPending}
                            />
                          </li>
                        ))}
                      </ul>
                    )}
                  </ShowMore>
                )}
              </Section>
              <FindLicense onLink={setTarget} linking={resolve.isPending} />
            </>
          )}
          <Section title="Details">
            <Facts
              items={[
                ["Match ID", <Mono key="match-id">{match.id}</Mono>],
                ["Connection ID", <Mono key="connection-id">{match.connection_id}</Mono>],
                ...(match.resolved_license_id
                  ? [
                      [
                        "Linked license ID",
                        <Mono key="linked-license-id">{match.resolved_license_id}</Mono>,
                      ] as const,
                    ]
                  : []),
                ...(match.resolved_at
                  ? [["Resolved", formatDateTime(match.resolved_at)] as const]
                  : []),
              ]}
            />
          </Section>
        </>
      ) : !current.data && current.error ? (
        <LoadFailure error={current.error} retry={() => void current.refetch()} />
      ) : other.error ? (
        <LoadFailure error={other.error} retry={() => void other.refetch()} />
      ) : current.data && other.data ? (
        <Empty title="Match item not found" />
      ) : (
        <p className="text-muted" role="status">
          Loading match…
        </p>
      )}
      <Confirm
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
        title="Link this subscription?"
        text={
          target &&
          match && (
            <p className="wrap-anywhere">
              {connection ? `${providerName(connection.provider)} subscription` : "Subscription"}{" "}
              <Mono>{match.external_subscription_id}</Mono> will renew{" "}
              <strong>{target.title}</strong> (key <Mono>{target.maskedKey}</Mono>) for{" "}
              {target.customer}. Its payments will extend this license from now on.
            </p>
          )
        }
        confirm="Link to license"
        busyLabel="Linking…"
        onConfirm={async () => {
          if (target) await resolve.mutateAsync({ item: id, license: target.id });
        }}
      />
    </Drawer>
  );
}

function SubscriptionSummary({
  payload,
  subscriptionId,
}: {
  payload: unknown;
  subscriptionId: string;
}) {
  const fields = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const provider =
    typeof fields.provider === "string" ? fields.provider.toLowerCase().replace(/[^a-z]/g, "") : "";
  const previousId =
    typeof fields.provider_subscription_id === "string" ? fields.provider_subscription_id : "";
  return (
    <Facts
      items={[
        ["Previous provider", provider ? providerName(provider) : "—"],
        ["Previous subscription ID", <Mono key="previous-id">{previousId || "—"}</Mono>],
        ["New subscription ID", <Mono key="new-id">{subscriptionId}</Mono>],
      ]}
    />
  );
}
