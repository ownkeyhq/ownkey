import { sparklineBucket } from "@ownkey/core/report-buckets";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { formatMoney } from "../../../shared/format.ts";
import type { DashboardOutput, Output } from "../../api.ts";
import { BrandLabel, BrandLogoTile } from "../../kit/brand-logo.tsx";
import {
  count,
  Empty,
  Page,
  PeriodFilter,
  Select,
  Table,
  Truncate,
  WriteButton,
} from "../../kit/index.ts";
import { dateSortOptions, ListFilters } from "../../kit/list-filters.tsx";
import { dayOf, formatDay } from "../../kit/period.ts";
import { useSearchChoice } from "../../kit/search-choice.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { Sparkline } from "../../kit/sparkline.tsx";
import { trailingAverage } from "../../kit/sparkline-math.ts";
import type { TableRow } from "../../kit/table.tsx";
import { Updating } from "../../kit/updating.tsx";
import { cn } from "../../lib/utils.ts";
import { preloadProduct } from "../../preload.ts";
import { useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { useChartColor } from "../overview/chart-color.ts";
import { ProductDrawer } from "./product-drawer.tsx";
import { ProductForm } from "./product-form.tsx";
import { ReadinessBadge, useCheckoutReadiness } from "./readiness.tsx";
import { productSorts, productStatsInput } from "./search.ts";

type ProductStats = DashboardOutput<"products.statsForDashboard">;

const signedCount = new Intl.NumberFormat("en", { signDisplay: "exceptZero" });

export function Products() {
  const { id } = useParams({ strict: false });
  const { tab, sort, currency, period, from, to } = useSearch({ from: "/products" });
  const { filter: brand, filterReady, selected } = useBrandSelection();
  const navigate = useNavigate({ from: "/products" });
  const choice = useSearchChoice();
  const [creating, setCreating] = useState(false);
  const brands = useOp("brands.list", {});
  const allBrands = brands.data?.brands;
  const defaultBrand = selected?.id ?? allBrands?.[0]?.id;
  const list = useOp("products.list", brand === undefined ? {} : { brand }, {
    enabled: filterReady,
  });
  const hasProducts = Boolean(list.data?.products.length);
  const plans = useOp("plans.list", {}, { enabled: hasProducts });
  const readiness = useCheckoutReadiness(hasProducts);
  const stats = useOp(
    "products.statsForDashboard",
    productStatsInput(brand, { period, from, to, currency }),
    {
      enabled: filterReady && hasProducts,
      placeholderData: (previous, previousQuery) =>
        previousQuery?.queryKey[1].brand === brand ? previous : undefined,
    },
  );
  const productStats = stats.data;
  // A past period counts the licenses that were valid on its last day.
  const pastDay = productStats && productStats.to < dayOf(Date.now()) ? productStats.to : undefined;
  const statsById = new Map(productStats?.products.map((row) => [row.id, row]));
  const color = useChartColor(selected?.colors?.primary);

  const planCounts = new Map<string, number>();
  for (const { product_id } of plans.data?.plans ?? []) {
    planCounts.set(product_id, (planCounts.get(product_id) ?? 0) + 1);
  }
  function productRow(product: Output<"products.list">["products"][number]): TableRow {
    return {
      key: product.id,
      onIntent: () => preloadProduct(product.id),
      onOpen: () =>
        void navigate({
          to: "/products/$id",
          params: { id: product.id },
          search: (previous) => ({ ...previous, tab: undefined }),
        }),
      cells: [
        <span key="product" className="flex min-w-0 items-start gap-2">
          {product.logo_url ? (
            <BrandLogoTile brand={product} />
          ) : (
            <span className="size-5 shrink-0" />
          )}
          <span className="flex min-w-0 flex-wrap items-center gap-x-2">
            <Truncate>{product.name}</Truncate>
            <ReadinessBadge readiness={readiness(product)} />
          </span>
        </span>,
        ...productStatCells(productStats, statsById.get(product.id), color, product.sales_only),
        plans.data ? (planCounts.get(product.id) ?? 0) : "—",
      ],
    };
  }

  const rowsByBrand = new Map<string, TableRow[]>();
  const productRows = (list.data?.products ?? [])
    .toSorted((a, b) => {
      const left = statsById.get(a.id);
      const right = statsById.get(b.id);
      const most =
        sort === "revenue"
          ? (right?.revenue ?? 0) - (left?.revenue ?? 0)
          : sort === "valid"
            ? (right?.valid_licenses ?? 0) - (left?.valid_licenses ?? 0)
            : 0;
      if (most) return most;
      if (sort === "newest")
        return b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id);
      if (sort === "oldest")
        return a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
      return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    })
    .map((product) => {
      const row = productRow(product);
      const rows = rowsByBrand.get(product.brand_id);
      if (rows) rows.push(row);
      else rowsByBrand.set(product.brand_id, [row]);
      return row;
    });
  const tableRows =
    !selected &&
    allBrands &&
    allBrands.length > 1 &&
    [...rowsByBrand.keys()].every((id) => allBrands.some((brand) => brand.id === id))
      ? {
          groups: allBrands
            .toSorted((left, right) => left.name.localeCompare(right.name))
            .flatMap((brand) => {
              const rows = rowsByBrand.get(brand.id);
              if (!rows) return [];
              return [
                {
                  key: brand.id,
                  rows,
                  label: (
                    <span className="flex items-center gap-2">
                      <BrandLabel brand={brand} />
                      <span className="shrink-0 text-[13px] font-normal text-muted">
                        {count(rows.length, "product")}
                      </span>
                    </span>
                  ),
                },
              ];
            }),
        }
      : { rows: productRows };
  return (
    <Page
      title="Products"
      actions={
        <WriteButton
          variant="primary"
          disabled={!defaultBrand}
          title={allBrands?.length === 0 ? "Add a brand first." : undefined}
          onClick={() => setCreating(true)}
        >
          Create product
        </WriteButton>
      }
    >
      {list.data?.products.length ? (
        <ListFilters
          sort={
            <Select
              label="Sort"
              options={[
                { value: "name", label: "Name A–Z" },
                { value: "revenue", label: "Most revenue" },
                { value: "valid", label: "Most valid licenses" },
                ...dateSortOptions,
              ]}
              value={sort ?? "name"}
              onChange={(value) =>
                void navigate({
                  search: (previous) => ({
                    ...previous,
                    sort: productSorts.find((option) => option === value),
                  }),
                })
              }
            />
          }
        >
          <PeriodFilter report period={period} from={from} to={to} />
          {stats.data?.currency && stats.data.currencies.length > 1 ? (
            <Select
              label="Currency"
              value={
                stats.isPlaceholderData && currency && stats.data.currencies.includes(currency)
                  ? currency
                  : stats.data.currency
              }
              {...choice((value: string) => ({ currency: value }))}
              options={stats.data.currencies.map((code) => ({ value: code, label: code }))}
            />
          ) : null}
        </ListFilters>
      ) : null}
      {!list.data ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <Skeleton label="Loading products…" />
        )
      ) : list.data.products.length === 0 ? (
        allBrands ? (
          <Empty
            title="No products yet"
            text={
              defaultBrand
                ? "Create a product, then add its plans and its first release."
                : "A product belongs to a brand. Add a brand first."
            }
            action={
              defaultBrand ? (
                <WriteButton onClick={() => setCreating(true)}>Create product</WriteButton>
              ) : (
                <Link to="/settings/brands">Add a brand</Link>
              )
            }
          />
        ) : brands.error ? (
          <LoadFailure error={brands.error} retry={() => void brands.refetch()} />
        ) : (
          <Skeleton label="Loading brands…" />
        )
      ) : (
        <div>
          {plans.error && !plans.data ? (
            <div className="mb-4">
              <LoadFailure error={plans.error} retry={() => void plans.refetch()} />
            </div>
          ) : null}
          {stats.error && !stats.data ? (
            <div className="mb-4">
              <LoadFailure error={stats.error} retry={() => void stats.refetch()} />
            </div>
          ) : null}
          <Updating active={stats.isPlaceholderData}>
            <Table
              chevron
              head={[
                {
                  key: "name",
                  label: "Name",
                  wide: true,
                  className:
                    "max-[760px]:max-w-[176px] min-[760px]:max-[1045px]:max-w-[min(320px,calc(100vw_-_588px))]",
                },
                {
                  key: "trend",
                  label: <span className="sr-only">Revenue trend</span>,
                  className:
                    "w-[168px] pl-6 max-[1150px]:w-[88px] max-[1150px]:px-3 max-[480px]:w-12 max-[480px]:px-1",
                },
                {
                  key: "revenue",
                  label: "Revenue",
                  className: "w-[120px] text-right tabular-nums max-[480px]:pr-0",
                },
                {
                  key: "new",
                  label: "New",
                  className: "w-16 text-right tabular-nums max-[1045px]:hidden",
                },
                {
                  key: "valid",
                  label: pastDay ? `Valid on ${formatDay(pastDay)}` : "Valid licenses",
                  className:
                    "w-[120px] text-right tabular-nums max-[1100px]:w-auto max-[480px]:hidden",
                },
                {
                  key: "plans",
                  label: "Plans",
                  className: "w-14 text-right tabular-nums max-[1045px]:hidden",
                },
              ]}
              {...tableRows}
            />
          </Updating>
        </div>
      )}
      {creating && allBrands && defaultBrand ? (
        <ProductForm
          brands={allBrands}
          defaultBrand={defaultBrand}
          onClose={() => setCreating(false)}
          onCreated={(productId) => {
            setCreating(false);
            void navigate({
              to: "/products/$id",
              params: { id: productId },
              search: (previous) => ({ ...previous, tab: "plans" }),
            });
          }}
        />
      ) : id ? (
        <ProductDrawer
          key={id}
          id={id}
          tab={tab ?? "overview"}
          onClose={() =>
            void navigate({
              to: "/products",
              search: (previous) => ({ ...previous, tab: undefined }),
            })
          }
        />
      ) : null}
    </Page>
  );
}

function productStatCells(
  stats: ProductStats | undefined,
  row: ProductStats["products"][number] | undefined,
  color: string,
  salesOnly: boolean,
) {
  if (!stats || !row) return [null, "—", "—", "—"];
  const change = row.valid_licenses - (row.daily[0]?.valid ?? row.valid_licenses);
  const points = row.daily.map(({ date, revenue }) => ({ date, value: revenue }));
  return [
    <Sparkline
      key="trend"
      points={sparklineBucket(stats.from, stats.to) === "day" ? trailingAverage(points) : points}
      color={color}
      className="min-w-10 max-[760px]:min-w-8"
    />,
    <span key="revenue" className="whitespace-nowrap">
      {stats.currency ? formatMoney(row.revenue, stats.currency) : "—"}
    </span>,
    ...(salesOnly
      ? [
          "—",
          <span key="valid" className="inline-flex gap-1.5">
            —<span className="min-w-[2.75em] text-[12px]" />
          </span>,
        ]
      : [
          row.new_licenses.toLocaleString("en"),
          <span key="valid" className="inline-flex items-baseline justify-end gap-1.5">
            {row.valid_licenses.toLocaleString("en")}
            <span
              className={cn(
                "min-w-[2.75em] text-right text-[12px]",
                change > 0 ? "text-ok" : change < 0 ? "text-danger" : "text-muted",
              )}
            >
              <span className="sr-only">Change in this period: </span>
              {signedCount.format(change).replace("-", "−")}
            </span>
          </span>,
        ]),
  ];
}
