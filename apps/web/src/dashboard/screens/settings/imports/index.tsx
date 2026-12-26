import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useContext, useState } from "react";
import { formatDate } from "../../../../shared/format.ts";
import { read } from "../../../api.ts";
import {
  Drawer,
  Empty,
  Menu,
  Page,
  ProviderLabel,
  RoleContext,
  Status,
  Table,
  Truncate,
  writeItem,
} from "../../../kit/index.ts";
import { Skeleton } from "../../../kit/skeleton.tsx";
import { useOp } from "../../../query.ts";
import { useBrandSelection } from "../../../shell/brand.ts";
import { ConnectionName, distinguishConnections } from "../../activity/connections.tsx";
import { LoadFailure } from "../../customers/load-failure.tsx";
import { ConnectionStatus } from "../connections.tsx";
import { EddDrawers } from "./edd.tsx";
import { eddHistoryKey } from "./edd-history.tsx";
import { ConnectLemonSqueezy } from "./lemon-connection.tsx";
import { LemonSqueezyImport } from "./lemonsqueezy.tsx";
import { importProgress, useImportStatus } from "./progress.ts";

export function Imports() {
  const { id } = useParams({ strict: false });
  const navigate = useNavigate({ from: "/settings/imports" });
  const { selected: sidebarBrand } = useBrandSelection();
  const role = useContext(RoleContext);
  const [adding, setAdding] = useState<"lemonsqueezy" | "edd">();
  const [legacyFailure, setLegacyFailure] = useState<{ id: string; message: string }>();
  const brands = useOp("brands.list", {});
  const connections = useOp("connections.list", {});
  const edd = useOp("imports.edd.listSources", {});
  const allBrands = brands.data?.brands;
  const stores =
    connections.data &&
    distinguishConnections(
      connections.data.connections.filter(({ provider }) => provider === "lemonsqueezy"),
    );
  const selected = stores?.find((store) => store.id === id);
  const selectedBrand = allBrands?.find((brand) => brand.id === selected?.brand_id);
  const defaultBrand =
    sidebarBrand ??
    allBrands?.find((brand) => !stores?.some((store) => store.brand_id === brand.id)) ??
    allBrands?.[0];
  const error = (!brands.data && brands.error) || (!connections.data && connections.error);
  const loading = error ? (
    <LoadFailure
      error={error}
      retry={() => {
        if (brands.error) void brands.refetch();
        if (connections.error) void connections.refetch();
      }}
    />
  ) : (
    <Skeleton label="Loading imports…" />
  );

  function open(next: string | undefined) {
    const search = { source: undefined, job: undefined };
    void (next
      ? navigate({ to: "/settings/imports/$id", params: { id: next }, search })
      : navigate({ to: "/settings/imports", search }));
  }

  const rows = [
    ...(stores ?? []).map((store) => ({
      id: store.id,
      brand: store.brand_id,
      name: <ConnectionName connection={store} />,
      last: <LastImport connection={store.id} />,
      status: <ConnectionStatus connection={store} />,
      open: () => open(store.id),
    })),
    ...(edd.data?.sources ?? []).map((store) => ({
      id: store.id,
      brand: store.brand_id,
      name: <ProviderLabel provider="edd" suffix={` · ${store.slug}`} />,
      last: <EddLastImport source={store.id} />,
      status: null,
      open: () =>
        void navigate({ to: "/settings/imports", search: { source: store.id, job: undefined } }),
    })),
  ]
    .filter(({ brand }) => !sidebarBrand || brand === sidebarBrand.id)
    .map((row) => ({
      ...row,
      brandName: allBrands?.find(({ id }) => id === row.brand)?.name ?? "—",
    }))
    .toSorted((left, right) => left.brandName.localeCompare(right.brandName));

  return (
    <Page
      title="Imports"
      rest="Customers, keys, sites, payments and files from Lemon Squeezy or EDD."
      actions={
        defaultBrand ? (
          <Menu
            primary
            label="Add store"
            items={[
              writeItem(role, {
                label: "Lemon Squeezy",
                onSelect: () => setAdding("lemonsqueezy"),
              }),
              writeItem(role, {
                label: "Easy Digital Downloads",
                onSelect: () => setAdding("edd"),
              }),
            ]}
          />
        ) : null
      }
    >
      {!allBrands || !stores ? (
        loading
      ) : (
        <>
          {edd.error && !edd.data ? (
            <div className="mb-4">
              <LoadFailure error={edd.error} retry={() => void edd.refetch()} />
            </div>
          ) : null}
          {rows.length ? (
            <Table
              chevron
              head={[
                { key: "store", label: "Store", wide: true, className: "w-full max-w-0" },
                { key: "last", label: "Last import", className: "pr-8 max-[760px]:hidden" },
                {
                  key: "status",
                  label: "Status",
                  className: "min-w-[150px] max-[1000px]:hidden",
                },
              ]}
              rows={rows.map(({ id, name, brandName, last, status, open }) => ({
                key: id,
                onOpen: open,
                cells: [
                  <span key="store" className="block min-w-0">
                    {name}
                    <span className="mt-0.5 block pl-7 text-[13px] font-normal text-muted">
                      <Truncate>{brandName}</Truncate>
                      <span className="hidden whitespace-normal max-[760px]:block">{last}</span>
                      <span className="mt-0.5 hidden whitespace-normal max-[1000px]:block">
                        {status}
                      </span>
                    </span>
                  </span>,
                  last,
                  status,
                ],
              }))}
            />
          ) : edd.data ? (
            <Empty
              title="No stores yet"
              text={
                defaultBrand
                  ? "Add the store you are moving from to import its customers, keys, sites, payments and files."
                  : "Add a brand first, then add the store it sells from today."
              }
              action={defaultBrand ? null : <Link to="/settings/brands">Open brands</Link>}
            />
          ) : null}
          {edd.isPending ? (
            <div className="mt-4">
              <Skeleton label="Loading EDD stores…" />
            </div>
          ) : null}
        </>
      )}
      {allBrands ? (
        <EddDrawers
          brands={allBrands}
          sidebarBrand={sidebarBrand?.id}
          adding={adding === "edd"}
          onAddClose={() => setAdding(undefined)}
        />
      ) : null}
      {adding === "lemonsqueezy" && allBrands && defaultBrand ? (
        <ConnectLemonSqueezy
          brands={allBrands}
          defaultBrand={defaultBrand.id}
          onClose={() => setAdding(undefined)}
          onCreated={(connection, message) => {
            setLegacyFailure(message ? { id: connection, message } : undefined);
            setAdding(undefined);
            open(connection);
          }}
        />
      ) : selected && allBrands ? (
        <LemonSqueezyImport
          key={selected.id}
          connection={selected}
          brand={selectedBrand?.name ?? "—"}
          legacyError={legacyFailure?.id === selected.id ? legacyFailure.message : undefined}
          onClose={() => open(undefined)}
        />
      ) : id ? (
        <Drawer key={id} title="Import from Lemon Squeezy" onClose={() => open(undefined)}>
          {!allBrands || !stores ? loading : <Empty title="This connection was not found" />}
        </Drawer>
      ) : null}
    </Page>
  );
}

function ImportedOn({ date }: { date: string }) {
  return (
    <>
      <span className="hidden max-[760px]:inline">Imported </span>
      {formatDate(date)}
    </>
  );
}

function LastImport({ connection }: { connection: string }) {
  const { data, error } = useImportStatus(connection);
  if (!data) return <span className="text-muted">{error ? "Could not load" : "Loading…"}</span>;
  const { failed, finishedAt, next, stalled } = importProgress(data.phases ?? []);
  if (!data.runs.length) return <span className="text-muted">Not imported</span>;
  if (finishedAt) return <ImportedOn date={finishedAt} />;
  if (failed) return <Status tone="danger">Failed at {failed.label}</Status>;
  if (stalled) return <Status tone="warn">Stalled at {stalled.label}</Status>;
  return next ? <Status tone="warn">Paused at {next.label}</Status> : null;
}

function EddLastImport({ source }: { source: string }) {
  // Under the history's key, so an import that ends refreshes both.
  const { data, error } = useQuery({
    queryKey: [...eddHistoryKey(source), "last"],
    queryFn: () => read("imports.edd.listJobs", { source, limit: 200 }),
  });
  if (!data) return <span className="text-muted">{error ? "Could not load" : "Loading…"}</span>;
  const date = data.jobs
    .flatMap(({ status, finishedAt }) => (status === "done" && finishedAt ? [finishedAt] : []))
    .toSorted()
    .at(-1);
  return date ? <ImportedOn date={date} /> : <span className="text-muted">Not imported</span>;
}
