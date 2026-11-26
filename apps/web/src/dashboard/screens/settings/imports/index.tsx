import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useState } from "react";
import { formatDate } from "../../../../shared/format.ts";
import {
  Drawer,
  Empty,
  Page,
  providerName,
  Section,
  Status,
  Table,
  Truncate,
  WriteButton,
} from "../../../kit/index.ts";
import { Skeleton } from "../../../kit/skeleton.tsx";
import { useOp } from "../../../query.ts";
import { useBrandSelection } from "../../../shell/brand.ts";
import { ConnectionName, distinguishConnections } from "../../activity/connections.tsx";
import { LoadFailure } from "../../customers/load-failure.tsx";
import { EddStores } from "./edd.tsx";
import { ConnectLemonSqueezy, LemonLegacyStatus, lemonLegacyDate } from "./lemon-connection.tsx";
import { LemonSqueezyImport } from "./lemonsqueezy.tsx";
import { importProgress, useImportStatus } from "./progress.ts";

export function Imports() {
  const { id } = useParams({ strict: false });
  const navigate = useNavigate({ from: "/settings/imports" });
  const { selected: sidebarBrand } = useBrandSelection();
  const [adding, setAdding] = useState(false);
  const [legacyFailure, setLegacyFailure] = useState<{ id: string; message: string }>();
  const brands = useOp("brands.list", {});
  const connections = useOp("connections.list", {});
  const allBrands = brands.data?.brands;
  const stores =
    connections.data &&
    distinguishConnections(
      connections.data.connections.filter(({ provider }) => provider === "lemonsqueezy"),
    );
  const visibleStores = stores?.filter(
    ({ brand_id }) => !sidebarBrand || brand_id === sidebarBrand.id,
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

  return (
    <Page
      title="Imports"
      rest="Customers, keys, sites, payments and files from Lemon Squeezy or EDD."
    >
      {!allBrands || !visibleStores ? (
        loading
      ) : (
        <div className="[&>.ok-section:first-child]:mt-0">
          <Section
            title={providerName("lemonsqueezy")}
            aside={
              defaultBrand && (
                <WriteButton size="sm" onClick={() => setAdding(true)}>
                  Connect Lemon Squeezy
                </WriteButton>
              )
            }
          >
            {visibleStores.length ? (
              <Table
                chevron
                head={[
                  {
                    key: "store",
                    label: "Store",
                    wide: true,
                    className: "w-full max-[760px]:max-w-[132px] max-[760px]:pr-2",
                  },
                  {
                    key: "last",
                    label: "Last import",
                    className: "max-[760px]:pr-2 max-[760px]:[&>span]:whitespace-normal",
                  },
                  {
                    key: "status",
                    label: "Status",
                    className: "max-[760px]:pr-2 max-[760px]:[&>span]:whitespace-normal",
                  },
                ]}
                rows={visibleStores.map((store) => ({
                  key: store.id,
                  onOpen: () => open(store.id),
                  cells: [
                    <div key="store">
                      <ConnectionName connection={store} />
                      {!sidebarBrand && (
                        <span className="block pl-[22px] text-[13px] font-normal text-muted">
                          <Truncate>
                            {allBrands.find(({ id }) => id === store.brand_id)?.name}
                          </Truncate>
                        </span>
                      )}
                    </div>,
                    <LastImport key="last" connection={store.id} />,
                    <span key="status" className="max-[760px]:[&>span]:whitespace-normal">
                      <LemonLegacyStatus state={store.state} />
                    </span>,
                  ],
                }))}
              />
            ) : (
              <Empty
                title="No Lemon Squeezy store connected"
                text={
                  defaultBrand
                    ? `Connect the store to import its customers, keys, sites, payments and files. Ownkey adds it as a legacy connection that closes on ${lemonLegacyDate}.`
                    : "Add a brand first, then connect its Lemon Squeezy store."
                }
                action={
                  defaultBrand ? (
                    <WriteButton onClick={() => setAdding(true)}>Connect Lemon Squeezy</WriteButton>
                  ) : (
                    <Link to="/settings/brands">Open brands</Link>
                  )
                }
              />
            )}
          </Section>
          <EddStores brands={allBrands} sidebarBrand={sidebarBrand?.id} />
        </div>
      )}
      {adding && allBrands && defaultBrand ? (
        <ConnectLemonSqueezy
          brands={allBrands}
          defaultBrand={defaultBrand.id}
          onClose={() => setAdding(false)}
          onCreated={(connection, message) => {
            setLegacyFailure(message ? { id: connection, message } : undefined);
            setAdding(false);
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

function LastImport({ connection }: { connection: string }) {
  const { data, error, refetch } = useImportStatus(connection);
  if (!data)
    return error ? (
      <LoadFailure error={error} retry={() => void refetch()} />
    ) : (
      <Skeleton label="Loading imports…" />
    );
  const { failed, finishedAt, next, stalled } = importProgress(data.phases ?? []);
  if (!data.runs.length) return <span className="text-muted">Not imported</span>;
  if (finishedAt) return <>Imported {formatDate(finishedAt)}</>;
  if (failed) return <Status tone="danger">Failed at {failed.label}</Status>;
  if (stalled) return <Status tone="warn">Stalled at {stalled.label}</Status>;
  return next ? <Status tone="warn">Paused at {next.label}</Status> : null;
}
