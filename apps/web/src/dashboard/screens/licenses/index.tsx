import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Avatar } from "../../../shared/Avatar.tsx";
import { errorText } from "../../../shared/errors.ts";
import { formatDate, formatMaskedKey } from "../../../shared/format.ts";
import { type DashboardInput, type Output, op } from "../../api.ts";
import { Button, Empty, Mono, Page, Select, Stats, Table, Truncate } from "../../kit/index.ts";
import { dateSortOptions, ListFilters } from "../../kit/list-filters.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { LicenseDrawer } from "./license-drawer.tsx";
import { LicenseStatus, licenseStates, parseLicenseState } from "./status.tsx";

type List = Output<"licenses.list">;
type StatsKey = keyof List["counts"];

const pageSize = 50;
const statusOptions = [
  { value: "all", label: "All" },
  ...Object.entries(licenseStates).map(([value, { label }]) => ({ value, label })),
];

export function Licenses() {
  const { id, product, status, sort } = useSearch({ from: "/licenses" });
  const { filter: brand, filterReady } = useBrandSelection();
  const navigate = useNavigate({ from: "/licenses" });
  const filters: DashboardInput<"licenses.listForDashboard"> = {
    ...(brand && { brand }),
    ...(product && { product }),
    ...(status && { status }),
    ...(sort && { sort }),
  };
  const products = useOp("products.list", brand === undefined ? {} : { brand }, {
    enabled: filterReady,
  });
  const list = useInfiniteQuery({
    queryKey: ["licenses.list", "pages", filters],
    enabled: filterReady,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      op("licenses.listForDashboard", {
        ...filters,
        limit: pageSize + 1,
        ...(pageParam === undefined ? {} : { before: pageParam }),
      }),
    getNextPageParam: ({ licenses }) =>
      licenses.length > pageSize ? licenses[pageSize - 1]?.id : undefined,
  });
  const catalog = products.data?.products ?? [];
  const rows = list.data?.pages.flatMap(({ licenses }) => licenses.slice(0, pageSize));
  const counts = list.data?.pages[0]?.counts;

  function stat(value: StatsKey, label: string = licenseStates[value].label) {
    const amount = counts?.[value].toLocaleString("en");
    return {
      label,
      value: (
        <Link
          from="/licenses"
          to="/licenses"
          search={(previous) => ({ ...previous, status: value, id: undefined })}
          aria-label={`${label} (${amount})`}
          className="rounded-sm hover:text-muted"
        >
          {amount}
        </Link>
      ),
    };
  }

  return (
    <Page title="Licenses">
      {counts ? (
        <Stats
          items={[
            stat("valid"),
            stat("expiring", "Expiring in 30 days"),
            stat("past_due"),
            stat("disabled"),
          ]}
        />
      ) : null}
      <ListFilters
        sort={
          <Select
            label="Sort"
            value={sort ?? "newest"}
            options={[...dateSortOptions, { value: "expires", label: "Expires first" }]}
            onChange={(value) =>
              void navigate({
                search: (previous) => ({
                  ...previous,
                  sort: value === "oldest" || value === "expires" ? value : undefined,
                  id: undefined,
                }),
              })
            }
          />
        }
      >
        <Select
          label="Status"
          options={statusOptions}
          value={status ?? "all"}
          onChange={(value) => {
            const next = parseLicenseState(value);
            void navigate({
              search: (previous) => ({ ...previous, status: next, id: undefined }),
            });
          }}
        />
        {product || catalog.length >= 2 ? (
          <Select
            label="Product"
            value={product ?? "all"}
            options={[
              { value: "all", label: "All" },
              ...catalog.map(({ id, name }) => ({ value: id, label: name })),
              ...(product && !catalog.some(({ id }) => id === product)
                ? [{ value: product, label: "Unknown product" }]
                : []),
            ]}
            onChange={(value) =>
              void navigate({
                search: (previous) => ({
                  ...previous,
                  product: value === "all" ? undefined : value,
                  id: undefined,
                }),
              })
            }
          />
        ) : null}
      </ListFilters>
      {products.error && !products.data ? (
        <LoadFailure error={products.error} retry={() => void products.refetch()} />
      ) : null}
      {!rows ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <Skeleton label="Loading licenses…" />
        )
      ) : rows.length === 0 ? (
        status || product || brand ? (
          <Empty title="No licenses match" text="Pick another status, product or brand." />
        ) : (
          <Empty
            title="No licenses yet"
            text="Licenses appear with the first paid order or an import."
            action={<Link to="/settings/connections">Connections</Link>}
          />
        )
      ) : (
        <>
          <LicensesTable
            licenses={rows}
            onOpen={(id) => void navigate({ search: (previous) => ({ ...previous, id }) })}
          />
          {list.hasNextPage ? (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button
                busy={list.isFetchingNextPage}
                busyLabel="Loading…"
                onClick={() => void list.fetchNextPage({ cancelRefetch: false })}
              >
                Load more
              </Button>
              {list.isFetchNextPageError ? (
                <p className="ok-error wrap-anywhere" role="alert">
                  {errorText(list.error)}
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {id ? (
        <LicenseDrawer
          key={id}
          id={id}
          onClose={() => void navigate({ search: (previous) => ({ ...previous, id: undefined }) })}
        />
      ) : null}
    </Page>
  );
}

function LicensesTable({
  licenses,
  onOpen,
}: {
  licenses: List["licenses"];
  onOpen: (id: string) => void;
}) {
  return (
    <Table
      quiet
      chevron
      head={[
        {
          key: "customer",
          label: "Customer",
          wide: true,
          className: "max-[760px]:w-full max-[760px]:max-w-0",
        },
        { key: "key", label: "Key", className: "max-[760px]:hidden" },
        {
          key: "paid-until",
          label: "Paid until",
          className: "tabular-nums text-muted max-[480px]:hidden",
        },
        {
          key: "status",
          label: <span className="sr-only">Status</span>,
          className: "w-[1%] max-[480px]:hidden",
        },
      ]}
      rows={licenses.map((license) => ({
        key: license.id,
        onOpen: () => onOpen(license.id),
        cells: [
          <span key="customer" className="flex items-start gap-2.5">
            <Avatar name={license.customer_name} email={license.customer_email} size={22} />
            <span className="min-w-0">
              <Truncate>{license.customer_name || license.customer_email}</Truncate>
              <span className="mt-0.5 block text-[13px] font-normal text-muted">
                <Truncate>{`${license.product_name} · ${license.plan_name}`}</Truncate>
              </span>
              <span className="mt-1 hidden flex-wrap items-center gap-1.5 text-[13px] font-normal text-muted max-[480px]:flex">
                {license.paid_until === null
                  ? "Lifetime"
                  : `Paid until ${formatDate(license.paid_until)}`}
                <LicenseStatus state={license.state} />
              </span>
            </span>
          </span>,
          <Mono key="key">{formatMaskedKey(license.key)}</Mono>,
          license.paid_until === null ? "Lifetime" : formatDate(license.paid_until),
          <LicenseStatus key="status" state={license.state} />,
        ],
      }))}
    />
  );
}
