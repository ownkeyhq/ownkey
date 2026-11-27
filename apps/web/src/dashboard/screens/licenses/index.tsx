import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useRouter, useSearch } from "@tanstack/react-router";
import { useCallback } from "react";
import { Avatar } from "../../../shared/Avatar.tsx";
import { errorText } from "../../../shared/errors.ts";
import { formatDate, formatMaskedKey } from "../../../shared/format.ts";
import { type DashboardInput, type DashboardOutput, op } from "../../api.ts";
import { BrandLogoTile, productFilterOptions, rowLogo } from "../../kit/brand-logo.tsx";
import { FilterMenu } from "../../kit/filter-menu.tsx";
import { joinList, parseList } from "../../kit/filter-values.ts";
import {
  Button,
  Empty,
  Mono,
  Page,
  SearchField,
  Select,
  Stats,
  Table,
  Truncate,
} from "../../kit/index.ts";
import { dateSortOptions, ListFilters, wrapSearch } from "../../kit/list-filters.tsx";
import { useListSearch, usePublishedSearch } from "../../kit/list-search.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { LinkedSparkline, SparklineGroup } from "../../kit/sparkline.tsx";
import { Tooltip } from "../../kit/tooltip.tsx";
import { useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { useChartColor } from "../overview/chart.tsx";
import { LicenseDrawer } from "./license-drawer.tsx";
import { LicenseStatus, licenseStates, parseLicenseState } from "./status.tsx";

type List = DashboardOutput<"licenses.listForDashboard">;
type StatsKey = keyof List["counts"];
type HistoryKey = Exclude<StatsKey, "past_due">;

const pageSize = 50;
const statusOptions = Object.entries(licenseStates).map(([value, { label }]) => ({
  value,
  label,
}));

export function Licenses() {
  const { id } = useParams({ strict: false });
  const { q, product, status, sort } = useSearch({ from: "/licenses" });
  const { filter: brand, filterReady, selected } = useBrandSelection();
  const navigate = useNavigate({ from: "/licenses" });
  const router = useRouter();
  const writeQuery = useCallback(
    (next: string | undefined) =>
      void router.navigate({
        to: ".",
        search: (previous) => ({ ...previous, q: next }),
        replace: true,
      }),
    [router],
  );
  const search = useListSearch(q);
  const query = search.active;
  const productIds = parseList(product, (item) => item);
  const statuses = parseList(status, parseLicenseState);
  const filters: DashboardInput<"licenses.listForDashboard"> = {
    ...(brand && { brand }),
    ...(query && { q: query }),
    ...(productIds.length && { products: productIds }),
    ...(statuses.length && { statuses }),
    ...(sort && { sort }),
  };
  const products = useOp("products.list", brand === undefined ? {} : { brand }, {
    enabled: filterReady,
  });
  const list = useInfiniteQuery({
    queryKey: ["licenses.list", "pages", filters],
    enabled: filterReady,
    initialPageParam: undefined as { before: string; before_sites: number } | undefined,
    queryFn: ({ pageParam }) =>
      op("licenses.listForDashboard", { ...filters, limit: pageSize + 1, ...pageParam }),
    getNextPageParam: ({ licenses }) => {
      const last = licenses.length > pageSize ? licenses[pageSize - 1] : undefined;
      return last && { before: last.id, before_sites: last.sites.production };
    },
  });
  usePublishedSearch(
    q,
    search,
    list.data ? !list.data.pages[0]?.query_has_key_match : undefined,
    writeQuery,
  );
  const history = useOp(
    "licenses.statusHistory",
    { ...(brand && { brand }), ...(productIds.length && { products: productIds }) },
    { enabled: filterReady },
  );
  const color = useChartColor(selected?.colors?.primary);
  const daily = history.data?.daily.some((day) => day.valid || day.expiring || day.disabled)
    ? history.data
    : undefined;
  const catalog = products.data?.products ?? [];
  const rows = list.data?.pages.flatMap(({ licenses }) => licenses.slice(0, pageSize));
  const counts = list.data?.pages[0]?.counts;

  function trend(value: HistoryKey) {
    if (!daily) return undefined;
    return (
      <LinkedSparkline
        label={`Daily ${value} license counts`}
        points={daily.daily.map((day) => ({ date: day.date, value: day[value] }))}
        from={daily.from}
        to={daily.to}
        color={color}
        format={(amount) => `${amount.toLocaleString("en")} ${value}`}
      />
    );
  }

  function stat(value: StatsKey, label: string = licenseStates[value].label) {
    const amount = counts?.[value].toLocaleString("en");
    return {
      label,
      trend: value === "past_due" ? undefined : trend(value),
      value: (
        <Link
          from="/licenses"
          to="/licenses"
          search={(previous) => ({ ...previous, status: value })}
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
        <SparklineGroup>
          <Stats
            items={[
              stat("valid"),
              stat("expiring", "Expiring in 30 days"),
              stat("past_due"),
              stat("disabled"),
            ]}
          />
        </SparklineGroup>
      ) : null}
      <ListFilters
        className={search.hint ? `mb-2 ${wrapSearch}` : wrapSearch}
        sort={
          <Select
            label="Sort"
            value={sort ?? "newest"}
            options={[
              ...dateSortOptions,
              { value: "expires", label: "Expires first" },
              { value: "sites", label: "Most active sites" },
            ]}
            onChange={(value) =>
              void navigate({
                search: (previous) => ({
                  ...previous,
                  sort:
                    value === "oldest" || value === "expires" || value === "sites"
                      ? value
                      : undefined,
                }),
              })
            }
          />
        }
      >
        <SearchField placeholder="Search licenses" value={search.value} onChange={search.change} />
        <FilterMenu
          label="Status"
          options={statusOptions}
          values={statuses}
          onValuesChange={(next) =>
            void navigate({ search: (previous) => ({ ...previous, status: joinList(next) }) })
          }
        />
        {productIds.length || catalog.length >= 2 ? (
          <FilterMenu
            label="Product"
            options={productFilterOptions(catalog, productIds)}
            values={productIds}
            onValuesChange={(next) =>
              void navigate({ search: (previous) => ({ ...previous, product: joinList(next) }) })
            }
          />
        ) : null}
      </ListFilters>
      {search.hint ? <p className="mb-4 text-[13px] text-muted">{search.hint}</p> : null}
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
        query || statuses.length || productIds.length || brand ? (
          <Empty title="No licenses match" text="Change the search or remove a filter." />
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
            onOpen={(id) => void navigate({ to: "/licenses/$id", params: { id }, search: true })}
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
          onClose={() => void navigate({ to: "/licenses", search: true })}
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
        { key: "sites", label: "Sites", className: "w-[1%] text-right tabular-nums" },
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
              <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[13px] font-normal text-muted">
                <BrandLogoTile
                  brand={{ name: license.product_name, logo_url: license.product_logo_url }}
                  className={rowLogo}
                />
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
          <SitesCount key="sites" sites={license.sites} />,
          license.paid_until === null ? "Lifetime" : formatDate(license.paid_until),
          <LicenseStatus key="status" state={license.state} />,
        ],
      }))}
    />
  );
}

function SitesCount({ sites }: { sites: List["licenses"][number]["sites"] }) {
  const breakdown = `${sites.production} production · ${sites.staging} staging · ${sites.local} local`;
  return (
    <>
      <Tooltip content={breakdown}>
        <span aria-hidden="true" className={sites.production ? undefined : "text-muted"}>
          {sites.production}
        </span>
      </Tooltip>
      <span className="sr-only">{breakdown}</span>
    </>
  );
}
