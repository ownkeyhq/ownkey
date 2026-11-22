import { useNavigate, useSearch } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { formatDate } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import {
  Drawer,
  Empty,
  Facts,
  Mono,
  Page,
  providerName,
  Section,
  Status,
  Table,
  useBusyAction,
  WriteButton,
} from "../../kit/index.ts";
import { useOp, useOpMutation } from "../../query.ts";
import { ConnectionName, distinguishConnections } from "../activity/connections.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { PriceWarning } from "../price-warning.tsx";

type Connection = Output<"connections.list">["connections"][number];

export function Connections() {
  const { brand, id } = useSearch({ from: "/settings/connections" });
  const navigate = useNavigate({ from: "/settings/connections" });
  const brands = useOp("brands.list", {});
  const connections = useOp("connections.list", {});
  const named = connections.data ? distinguishConnections(connections.data.connections) : undefined;
  const selected = named?.find((item) => item.id === id);
  const selectedBrand = brands.data?.brands.find((item) => item.id === selected?.brand_id);
  const groups = brands.data?.brands
    .filter((item) => !brand || item.id === brand || item.slug === brand)
    .map((item) => ({
      brand: item,
      connections: named?.filter(({ brand_id }) => brand_id === item.id) ?? [],
    }))
    .filter((group) => group.connections.length);
  const error = (!brands.data && brands.error) || (!connections.data && connections.error);

  function open(next: string | undefined) {
    void navigate({ search: (previous) => ({ ...previous, id: next }) });
  }

  const loading = error ? (
    <LoadFailure
      error={error}
      retry={() => {
        if (brands.error) void brands.refetch();
        if (connections.error) void connections.refetch();
      }}
    />
  ) : (
    <p className="text-muted" role="status">
      Loading connections…
    </p>
  );

  return (
    <Page title="Connections">
      {!connections.data || !brands.data ? (
        loading
      ) : groups?.length ? (
        <div className="[&>.ok-section:first-child]:mt-0 [&_h2]:min-w-0 [&_h2]:wrap-anywhere">
          {groups.map(({ brand, connections }) => (
            <Section key={brand.id} title={brand.name}>
              <Table
                chevron
                head={[
                  { key: "connection", label: "Connection", wide: true, className: "w-full" },
                  { key: "status", label: "Status" },
                ]}
                rows={connections.map((connection) => ({
                  key: connection.id,
                  onOpen: () => open(connection.id),
                  cells: [
                    <ConnectionName key="name" connection={connection} />,
                    <ConnectionStatus key="status" connection={connection} />,
                  ],
                }))}
              />
            </Section>
          ))}
        </div>
      ) : (
        <Empty title="No connections yet" text="Add a connection with the API, the CLI or MCP." />
      )}
      {id ? (
        <Drawer
          key={id}
          title={selected?.label ?? "Connection"}
          onClose={() => open(undefined)}
          footer={selected ? <TestConnection connection={selected} /> : null}
        >
          {!connections.data || !brands.data ? (
            loading
          ) : selected ? (
            <ConnectionDetails connection={selected} brand={selectedBrand?.name} />
          ) : (
            <Empty title="This connection was not found" />
          )}
        </Drawer>
      ) : null}
    </Page>
  );
}

function ConnectionStatus({ connection }: { connection: Connection }) {
  if (connection.state === "closed") return <Status tone="muted">Closed</Status>;
  if (connection.state !== "legacy") return null;
  return (
    <Status tone="warn">
      {connection.closes_at ? `Legacy, closes ${formatDate(connection.closes_at)}` : "Legacy"}
    </Status>
  );
}

function TestConnection({ connection }: { connection: Connection }) {
  const { busy, error, run } = useBusyAction();
  const [result, setResult] = useState<Output<"connections.test">>();
  const test = useOpMutation("connections.test", { invalidates: ["connections"] });
  const failure =
    error ?? (result?.ok === false ? (result.error ?? "Could not verify the connection.") : null);

  async function runTest() {
    setResult(undefined);
    const response = await run(() => test.mutateAsync({ connection: connection.id }));
    if (response.ok) setResult(response.value);
  }

  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
      {failure ? (
        <p className="ok-error text-[13px] wrap-anywhere" role="alert">
          {failure}
        </p>
      ) : null}
      {result?.ok ? (
        <p className="text-[13px] wrap-anywhere" role="status">
          <Status tone="ok">Connection works.</Status>
          {result.store ? ` ${result.store.name}` : null}
        </p>
      ) : null}
      <WriteButton busy={busy} busyLabel="Testing…" onClick={() => void runTest()}>
        Test connection
      </WriteButton>
    </div>
  );
}

function ConnectionDetails({
  connection,
  brand,
}: {
  connection: Connection;
  brand?: string | undefined;
}) {
  const warnings = useOp("connections.listPriceWarnings", {});

  return (
    <>
      <div className="[&>dl>div:first-child]:col-span-full">
        <Facts
          items={[
            ["Brand", brand ?? "—"],
            ["Provider", providerName(connection.provider)],
            ["Mode", connection.mode === "sandbox" ? "Test" : "Live"],
            [
              "State",
              connection.state === "active"
                ? "Active"
                : connection.state === "legacy"
                  ? "Legacy"
                  : "Closed",
            ],
            ...(connection.closes_at
              ? [["Closes at", formatDate(connection.closes_at)] as [string, ReactNode]]
              : []),
            [
              "Webhook secret",
              connection.has_webhook_secret ? (
                "Set"
              ) : (
                <Status key="secret" tone="warn">
                  Missing
                </Status>
              ),
            ],
            ["Created", formatDate(connection.created_at)],
          ]}
        />
      </div>
      {warnings.data?.connection_ids.includes(connection.id) ? (
        <PriceWarning className="mt-3" />
      ) : null}
      {warnings.error && !warnings.data ? (
        <div className="mt-3">
          <LoadFailure error={warnings.error} retry={() => void warnings.refetch()} />
        </div>
      ) : null}
      <Section title="Details">
        <Facts
          items={[
            ["Connection ID", <Mono key="id">{connection.id}</Mono>],
            [
              "Store ID",
              connection.external_store_id ? (
                <Mono key="store">{connection.external_store_id}</Mono>
              ) : (
                "—"
              ),
            ],
          ]}
        />
      </Section>
    </>
  );
}
