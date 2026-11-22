import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { formatDate } from "../../../../shared/format.ts";
import {
  count,
  Drawer,
  Empty,
  Page,
  Section,
  Status,
  Table,
  Truncate,
  WriteButton,
} from "../../../kit/index.ts";
import { useOp } from "../../../query.ts";
import { useBrandSelection } from "../../../shell/brand.ts";
import { ConnectionName, distinguishConnections } from "../../activity/connections.tsx";
import { LoadFailure } from "../../customers/load-failure.tsx";
import { EddStores } from "./edd.tsx";
import { ConnectLemonSqueezy } from "./lemon-connection.tsx";
import { LemonSqueezyImport } from "./lemonsqueezy.tsx";
import { importProgress, useImportStatus } from "./progress.ts";

export function Imports() {
  const { id } = useSearch({ from: "/settings/imports" });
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
    <p className="text-muted" role="status">
      Loading imports…
    </p>
  );

  function open(next: string | undefined) {
    void navigate({
      search: (previous) => ({ ...previous, id: next, source: undefined, job: undefined }),
    });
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
            title="Lemon Squeezy"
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
                        <span className="block pl-6 text-[13px] font-normal text-muted">
                          <Truncate>
                            {allBrands.find(({ id }) => id === store.brand_id)?.name}
                          </Truncate>
                        </span>
                      )}
                    </div>,
                    <LastImport key="last" connection={store.id} />,
                    store.state === "active" ? (
                      <Status key="status" tone="warn">
                        Not set legacy
                      </Status>
                    ) : null,
                  ],
                }))}
              />
            ) : (
              <Empty
                title="No Lemon Squeezy store connected"
                text={
                  defaultBrand
                    ? "Connect the store to import its customers, keys, sites, payments and files. Ownkey adds it as a legacy connection that closes on 31 March 2027."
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
      <span className="text-muted" role="status">
        Loading imports…
      </span>
    );
  const { failed, finishedAt, next, filesFailed } = importProgress(data.runs);
  if (!data.runs.length) return <span className="text-muted">Not imported</span>;
  if (finishedAt && filesFailed)
    return (
      <Status tone="warn">
        Imported {formatDate(finishedAt)}, {count(filesFailed, "file")} failed
      </Status>
    );
  if (finishedAt) return <>Imported {formatDate(finishedAt)}</>;
  if (failed) return <Status tone="danger">Failed at {failed.label}</Status>;
  return next ? <Status tone="warn">Paused at {next.label}</Status> : null;
}
