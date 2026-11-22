import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { formatDate, formatDateTime } from "../../../shared/format.ts";
import {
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
import { useOp } from "../../query.ts";
import { ActivityTabs } from "../../shell/activity-tabs.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { type ActivityConnection, ConnectionName, useActivityConnections } from "./connections.tsx";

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
  const list = useOp("matchQueue.list", { resolved });
  const connections = useActivityConnections();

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
      {!list.data ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <p className="text-muted" role="status">
            Loading match queue…
          </p>
        )
      ) : list.data.items.length === 0 ? (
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
        <ShowMore items={list.data.items} limit={50}>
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
  const current = useOp("matchQueue.list", { resolved });
  const item = current.data?.items.find((item) => item.id === id);
  const other = useOp(
    "matchQueue.list",
    { resolved: !resolved },
    { enabled: Boolean(current.data) && !item },
  );
  const match = item ?? other.data?.items.find((item) => item.id === id);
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
      onClose={onClose}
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
          <Section title="Candidate licenses">
            {match.candidates.length === 0 ? (
              <Empty
                title="No candidate licenses"
                text="Find the buyer by email in Customers."
                action={<Link to="/customers">Customers</Link>}
              />
            ) : (
              <Candidates ids={match.candidates} />
            )}
          </Section>
          <Section title="Details">
            <Facts
              items={[
                ["Match ID", <Mono key="match-id">{match.id}</Mono>],
                ["Connection ID", <Mono key="connection-id">{match.connection_id}</Mono>],
                ...(match.resolved_license_id
                  ? [
                      [
                        "Matched license ID",
                        <Mono key="matched-license-id">{match.resolved_license_id}</Mono>,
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

function Candidates({ ids }: { ids: string[] }) {
  const products = useOp("products.list", {});
  const plans = useOp("plans.list", {});
  if (!products.data || !plans.data) {
    const error = products.error ?? plans.error;
    return error ? (
      <LoadFailure
        error={error}
        retry={() => {
          if (products.error) void products.refetch();
          if (plans.error) void plans.refetch();
        }}
      />
    ) : (
      <p className="text-muted" role="status">
        Loading candidate licenses…
      </p>
    );
  }

  const productNames = new Map(products.data.products.map(({ id, name }) => [id, name]));
  const planNames = new Map(plans.data.plans.map(({ id, name }) => [id, name]));
  return (
    <ShowMore items={ids} limit={10}>
      {(visible) => (
        <ul className="grid divide-y divide-border border-y border-border">
          {visible.map((id) => (
            <li key={id} className="py-3">
              <Candidate id={id} products={productNames} plans={planNames} />
            </li>
          ))}
        </ul>
      )}
    </ShowMore>
  );
}

function Candidate({
  id,
  products,
  plans,
}: {
  id: string;
  products: Map<string, string>;
  plans: Map<string, string>;
}) {
  const license = useOp("licenses.get", { license: id });
  const data = license.data;
  const customer = useOp(
    "customers.get",
    { customer: data?.customer_id ?? "" },
    { enabled: Boolean(data) },
  );

  if (!data) {
    return license.error ? (
      <LoadFailure error={license.error} retry={() => void license.refetch()} />
    ) : (
      <p className="text-muted" role="status">
        Loading license…
      </p>
    );
  }

  const maskedKey = data.key.length > 4 ? `•••• ${data.key.slice(-4)}` : "••••";
  return (
    <Facts
      items={[
        ["License key", <Mono key="license-key">{maskedKey}</Mono>],
        [
          "Customer",
          customer.data?.name ||
            customer.data?.email ||
            (customer.error ? (
              <LoadFailure error={customer.error} retry={() => void customer.refetch()} />
            ) : (
              "Loading…"
            )),
        ],
        ["Product", products.get(data.product_id) ?? "Unknown product"],
        ["Plan", plans.get(data.plan_id) ?? "Unknown plan"],
        ["Paid until", data.paid_until ? formatDate(data.paid_until) : "Lifetime"],
      ]}
    />
  );
}
