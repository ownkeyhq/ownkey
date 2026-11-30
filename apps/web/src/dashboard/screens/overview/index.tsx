import { useNavigate, useSearch } from "@tanstack/react-router";
import type { DashboardInput, DashboardOutput, OverviewSummary, ReportBasis } from "../../api.ts";
import { useSession } from "../../auth/session-state.ts";
import { BrandLogoTile } from "../../kit/brand-logo.tsx";
import { Page, providerFilterOption, Section, Select, Table, Truncate } from "../../kit/index.ts";
import { Sparkline } from "../../kit/sparkline.tsx";
import { trailingAverage } from "../../kit/sparkline-math.ts";
import { useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { distinguishConnections, useActivityConnections } from "../activity/connections.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { paymentPeriods, paymentProviders } from "../payments/filters.ts";
import { formatRevenue, missingRevenue } from "../payments/net.ts";
import { ReportBasisSelect, reportLabels } from "../payments/report-basis.tsx";
import { Attention, attentionItems } from "./attention.tsx";
import { OverviewChart, useChartColor } from "./chart.tsx";
import { Setup } from "./setup.tsx";
import { OverviewStats } from "./stats.tsx";

export function Overview() {
  const { period, provider, by, currency, basis = "sales" } = useSearch({ from: "/overview" });
  const navigate = useNavigate({ from: "/overview" });
  const session = useSession();
  const seller = session.kind === "signedIn" ? session.user.seller_name : "";
  const { filter: brand, filterReady, selected, brands } = useBrandSelection();
  const chartColor = useChartColor(selected?.colors?.primary);

  const connections = useOp("connections.list", {});
  const activityConnections = useActivityConnections();
  const products = useOp("products.list", {});
  const eddSources = useOp("imports.edd.listSources", {});
  const scope = brand ? { brand } : {};
  const filters = {
    ...scope,
    period: period ?? "30d",
    basis,
    ...(provider && { provider }),
  } satisfies DashboardInput<"overview.chart">;
  const request = { ...filters, ...(currency && { currency }) };
  const options = {
    enabled: filterReady,
    placeholderData<T>(
      previous: T | undefined,
      previousQuery?: { queryKey: readonly [string, { currency?: string }] },
    ) {
      const { currency: _, ...previousFilters } = previousQuery?.queryKey[1] ?? {};
      return JSON.stringify(previousFilters) === JSON.stringify(filters) ? previous : undefined;
    },
  };
  const summary = useOp("overview.summaryForDashboard", request, options);
  const chart = useOp("overview.chart", request, options);
  const attention = useOp("overview.attention", scope, { enabled: filterReady });
  const labeledConnections =
    activityConnections.data ??
    (connections.data &&
      new Map(
        distinguishConnections(connections.data.connections).map((connection) => [
          connection.id,
          connection,
        ]),
      ));
  const items = attention.data
    ? attentionItems(attention.data, labeledConnections, selected?.id)
    : undefined;

  const connected = new Set(connections.data?.connections.map(({ provider }) => provider));
  if (eddSources.data?.sources.length) connected.add("edd");
  const providers = paymentProviders.filter((value) => connected.has(value) || value === provider);
  const setup = connections.data?.connections.length === 0 && products.data?.products.length === 0;

  return (
    <Page
      title={setup ? `Set up ${seller}` : (selected?.name ?? seller)}
      rest={setup ? `${brands?.length ? 1 : 0} of 4 steps done.` : undefined}
    >
      {setup ? null : (
        <div className="mb-4 flex flex-wrap gap-2">
          <Select
            label="Period"
            options={paymentPeriods}
            value={period ?? "30d"}
            onChange={(value) => {
              const next = paymentPeriods.find((option) => option.value === value)?.value;
              void navigate({
                search: (previous) => ({ ...previous, period: next === "30d" ? undefined : next }),
              });
            }}
          />
          <ReportBasisSelect
            basis={basis}
            onChange={(value) =>
              void navigate({
                search: (previous) => ({ ...previous, basis: value === "net" ? value : undefined }),
              })
            }
          />
          <Select
            label="Provider"
            options={[
              { value: "all", label: "All" },
              ...providers.map((value) => providerFilterOption(value)),
            ]}
            value={provider ?? "all"}
            onChange={(value) =>
              void navigate({
                search: (previous) => ({
                  ...previous,
                  provider: paymentProviders.find((option) => option === value),
                }),
              })
            }
          />
        </div>
      )}
      {setup ? (
        <Setup hasBrand={Boolean(brands?.length)} />
      ) : (
        <>
          {summary.isError && !summary.data ? (
            <LoadFailure error={summary.error} retry={() => void summary.refetch()} />
          ) : summary.data && !connections.isPending && !products.isPending ? (
            <>
              <OverviewStats
                summary={summary.data}
                basis={basis}
                brand={brand}
                hasProvider={provider !== undefined}
                color={chartColor}
              />
              {chart.isError && !chart.data ? (
                <LoadFailure error={chart.error} retry={() => void chart.refetch()} />
              ) : !chart.data ? (
                <div className="h-[377px]" aria-hidden="true" />
              ) : (
                <OverviewChart
                  key={JSON.stringify(filters)}
                  chart={chart.data}
                  basis={basis}
                  pendingCurrency={chart.isPlaceholderData ? currency : undefined}
                  breakdown={by ?? "kind"}
                  onBreakdown={(breakdown) =>
                    void navigate({
                      search: (previous) => ({
                        ...previous,
                        by: breakdown === "product" ? breakdown : undefined,
                      }),
                    })
                  }
                  onCurrency={(value) =>
                    void navigate({ search: (previous) => ({ ...previous, currency: value }) })
                  }
                />
              )}
            </>
          ) : (
            <div className="mb-(--gap-section) h-24 max-[760px]:h-40" aria-hidden="true" />
          )}
          {attention.isError && !attention.data ? (
            <Section title="Needs attention">
              <LoadFailure error={attention.error} retry={() => void attention.refetch()} />
            </Section>
          ) : items?.length ? (
            <Attention items={items} />
          ) : null}
          {summary.data?.top_products.length ? (
            <TopProducts
              products={summary.data.top_products}
              basis={basis}
              chart={chart.data}
              color={chartColor}
              logos={
                new Map(products.data?.products.map((product) => [product.id, product.logo_url]))
              }
            />
          ) : null}
        </>
      )}
    </Page>
  );
}

function TopProducts({
  products,
  basis,
  chart,
  color,
  logos,
}: {
  products: OverviewSummary["top_products"];
  basis: ReportBasis;
  chart: DashboardOutput<"overview.chart"> | undefined;
  color: string;
  logos: Map<string, string | null>;
}) {
  const navigate = useNavigate({ from: "/overview" });
  const currency = products[0]?.currency;
  const charted = chart && currency && chart.currency === currency ? chart : undefined;
  const trend = (productId: string) => {
    const index = charted?.products.findIndex(({ id }) => id === productId) ?? -1;
    if (!charted || index === -1) return null;
    const points = charted.buckets.map((bucket) => ({
      date: bucket.date,
      value: (bucket.products[index]?.amount ?? 0) + (bucket.product_refunds?.[index] ?? 0),
    }));
    const weekly = charted.bucket === "week";
    return (
      <Sparkline
        points={weekly ? points : trailingAverage(points)}
        from={charted.from}
        to={charted.to}
        stepDays={weekly ? 7 : 1}
        color={color}
        className="max-[760px]:hidden"
      />
    );
  };
  return (
    <Section
      title="Top products"
      aside={currency ? `${reportLabels[basis]} in ${currency}` : undefined}
    >
      <Table
        chevron
        head={[
          { key: "product", label: "Product", wide: true, className: "max-[480px]:pr-2" },
          {
            key: "revenue",
            label: reportLabels[basis],
            className: "whitespace-normal text-right tabular-nums max-[480px]:pr-2",
          },
          {
            key: "new",
            label: "New licenses",
            className: "text-right tabular-nums max-[480px]:whitespace-normal max-[480px]:pr-1",
          },
        ]}
        rows={products.map((product) => ({
          key: product.product_id,
          onOpen: () => void navigate({ to: "/products/$id", params: { id: product.product_id } }),
          cells: [
            <span key="name" className="flex min-w-0 items-start gap-2">
              <BrandLogoTile
                brand={{ name: product.name, logo_url: logos.get(product.product_id) ?? null }}
                className="mt-px"
              />
              <Truncate>{product.name}</Truncate>
            </span>,
            <span key="revenue" className="flex items-center justify-end gap-3">
              {trend(product.product_id)}
              <span>
                <span
                  className={
                    product.known_count === 0 && product.missing_count > 0
                      ? "whitespace-normal"
                      : "whitespace-nowrap"
                  }
                >
                  {product.currency
                    ? formatRevenue(
                        product.amount,
                        product.currency,
                        product.known_count,
                        product.missing_count,
                      )
                    : "0"}
                </span>
                {product.missing_count > 0 ? (
                  <span className="block text-[12px] text-muted">
                    {missingRevenue(product.missing_count)}
                  </span>
                ) : null}
              </span>
            </span>,
            product.new_licenses.toLocaleString("en"),
          ],
        }))}
      />
    </Section>
  );
}
