import { reportBuckets } from "@ownkey/core/report-buckets";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { formatMoney } from "../../../shared/format.ts";
import type { DashboardOutput, Output, OverviewSummary } from "../../api.ts";
import { useSession } from "../../auth/session-state.ts";
import { BrandLogoTile } from "../../kit/brand-logo.tsx";
import {
  Page,
  PeriodFilter,
  providerFilterOption,
  Section,
  Select,
  Table,
  Truncate,
} from "../../kit/index.ts";
import { useSearchChoice } from "../../kit/search-choice.ts";
import { Sparkline } from "../../kit/sparkline.tsx";
import { trailingAverage } from "../../kit/sparkline-math.ts";
import { Updating } from "../../kit/updating.tsx";
import { useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { distinguishConnections, useActivityConnections } from "../activity/connections.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { paymentProviders } from "../payments/filters.ts";
import { Attention, attentionItems } from "./attention.tsx";
import { OverviewChart } from "./chart.tsx";
import { useChartColor } from "./chart-color.ts";
import { chartInput, historyInput, reportInput } from "./reports.ts";
import { Setup } from "./setup.tsx";
import { OverviewLoading, OverviewStats } from "./stats.tsx";

export function Overview() {
  const { period, from, to, provider, by, points, currency } = useSearch({ from: "/overview" });
  const navigate = useNavigate({ from: "/overview" });
  const choice = useSearchChoice();
  const currencyChoice = choice((value: string) => ({ currency: value }));
  const pointsChoice = choice((value: string) => ({
    points: reportBuckets.find((bucket) => bucket === value),
  }));
  const session = useSession();
  const seller = session.kind === "signedIn" ? session.user.seller_name : "\u00a0";
  const { filter: brand, filterReady, selected, brands } = useBrandSelection();
  const chartColor = useChartColor(selected?.colors?.primary);

  const connections = useOp("connections.list", {});
  const activityConnections = useActivityConnections();
  const products = useOp("products.list", {});
  const eddSources = useOp("imports.edd.listSources", {});
  const scope = brand ? { brand } : {};
  const request = reportInput(brand, { period, from, to, provider, currency });
  const options = {
    enabled: filterReady,
    placeholderData<T>(
      previous: T | undefined,
      previousQuery?: { queryKey: readonly [string, { brand?: string }] },
    ) {
      return previousQuery?.queryKey[1].brand === brand ? previous : undefined;
    },
  };
  const summary = useOp("overview.summaryForDashboard", request, options);
  const chart = useOp("overview.chart", chartInput(request, points), options);
  const covered = summary.isPlaceholderData ? undefined : summary.data;
  const history = historyInput(brand, request, covered);
  const validHistory = useOp("overview.validLicenseHistory", history, options);
  const siteHistory = useOp("overview.productionSiteHistory", history, options);
  const attention = useOp("overview.attention", scope, { enabled: filterReady });
  // The blocks appear together instead of pushing each other. One that fails holds nothing back.
  const loading = [summary, chart, validHistory, siteHistory, connections, products].some(
    ({ isPending, failureCount }) => isPending && failureCount === 0,
  );
  // Another period or provider replaces every block at once, and until then the last set stays.
  const updating =
    summary.isPlaceholderData ||
    chart.isPlaceholderData ||
    [validHistory, siteHistory].some(
      ({ isPlaceholderData, failureCount }) => isPlaceholderData && failureCount === 0,
    );
  const current = {
    brand,
    hasProvider: provider !== undefined,
    summary: summary.data,
    chart: chart.data,
    // One that failed still holds the days of the previous period.
    validHistory: validHistory.isPlaceholderData ? undefined : validHistory.data?.daily,
    siteHistory: siteHistory.isPlaceholderData ? undefined : siteHistory.data?.daily,
  };
  const settled = useRef<typeof current>(undefined);
  useEffect(() => {
    if (!loading && !updating) settled.current = current;
  });
  const last = settled.current;
  const shown = updating && last && last.brand === brand ? last : current;
  const loadingBelow = loading || (attention.isPending && attention.failureCount === 0);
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
  const setup = connections.data !== undefined && products.data?.products.length === 0;
  const setupDone = new Set<"/settings/brands" | "/settings/connections">();
  if (brands?.length) setupDone.add("/settings/brands");
  if (
    connections.data?.connections.some(
      ({ state, capabilities, has_webhook_secret }) =>
        state === "active" && capabilities.new_payments && has_webhook_secret,
    )
  )
    setupDone.add("/settings/connections");

  return (
    <Page
      title={setup ? `Set up ${seller}` : (selected?.name ?? seller)}
      rest={setup ? `${setupDone.size} of 4 steps done.` : undefined}
    >
      {setup ? null : (
        <div className="mb-4 flex flex-wrap gap-2">
          <PeriodFilter report period={period} from={from} to={to} />
          <Select
            label="Provider"
            options={[
              { value: "all", label: "All" },
              ...providers.map((value) => providerFilterOption(value)),
            ]}
            value={provider ?? "all"}
            {...choice((value: string) => ({
              provider: paymentProviders.find((option) => option === value),
            }))}
          />
        </div>
      )}
      {setup ? (
        <>
          <Setup done={setupDone} />
          {connections.data?.connections.length && items?.length ? (
            <Attention items={items} />
          ) : null}
        </>
      ) : (
        <>
          {summary.isError && !summary.data ? (
            <LoadFailure error={summary.error} retry={() => void summary.refetch()} />
          ) : shown.summary && !loading ? (
            <Updating active={updating}>
              <OverviewStats
                summary={shown.summary}
                validHistory={shown.validHistory}
                siteHistory={shown.siteHistory}
                brand={brand}
                hasProvider={shown.hasProvider}
                color={chartColor}
              />
              {chart.isError && !chart.data ? (
                <LoadFailure error={chart.error} retry={() => void chart.refetch()} />
              ) : shown.chart ? (
                <OverviewChart
                  key={`${shown.chart.from.slice(0, 10)}/${shown.chart.to.slice(0, 10)}`}
                  chart={shown.chart}
                  pendingCurrency={updating ? currency : undefined}
                  breakdown={by ?? "total"}
                  onBreakdown={(breakdown) =>
                    void navigate({
                      search: (previous) => ({
                        ...previous,
                        by: breakdown === "total" ? undefined : breakdown,
                      }),
                    })
                  }
                  onCurrency={currencyChoice.onChange}
                  onCurrencyIntent={currencyChoice.onIntent}
                  pendingPoints={updating ? points : undefined}
                  onPoints={pointsChoice.onChange}
                  onPointsIntent={pointsChoice.onIntent}
                  color={chartColor}
                />
              ) : null}
            </Updating>
          ) : (
            <OverviewLoading />
          )}
          {loadingBelow ? null : attention.isError && !attention.data ? (
            <Section title="Needs attention">
              <LoadFailure error={attention.error} retry={() => void attention.refetch()} />
            </Section>
          ) : items?.length ? (
            <Attention items={items} />
          ) : null}
          {!loadingBelow && shown.summary?.top_products.length ? (
            <Updating active={updating}>
              <TopProducts
                products={shown.summary.top_products}
                chart={shown.chart}
                color={chartColor}
                catalog={new Map(products.data?.products.map((product) => [product.id, product]))}
              />
            </Updating>
          ) : null}
        </>
      )}
    </Page>
  );
}

function TopProducts({
  products,
  chart,
  color,
  catalog,
}: {
  products: OverviewSummary["top_products"];
  chart: DashboardOutput<"overview.chart"> | undefined;
  color: string;
  catalog: Map<string, Output<"products.list">["products"][number]>;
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
    if (points.every(({ value }) => value === 0)) return null;
    return (
      <Sparkline
        points={charted.bucket === "day" ? trailingAverage(points) : points}
        color={color}
        className="h-6 w-24 max-[760px]:hidden"
      />
    );
  };
  return (
    <Section title="Top products" aside={currency ? `Revenue in ${currency}` : undefined}>
      <Table
        chevron
        head={[
          { key: "product", label: "Product", wide: true, className: "max-[480px]:pr-2" },
          {
            key: "revenue",
            label: "Revenue",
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
                brand={{
                  name: product.name,
                  logo_url: catalog.get(product.product_id)?.logo_url ?? null,
                }}
                className="mt-px"
              />
              <Truncate>{product.name}</Truncate>
            </span>,
            <span key="revenue" className="flex items-center justify-end gap-3">
              {trend(product.product_id)}
              <span className="whitespace-nowrap">
                {product.currency ? formatMoney(product.amount, product.currency) : "0"}
              </span>
            </span>,
            // Without the product list, a zero may belong to a sales-only product.
            (catalog.get(product.product_id)?.sales_only ?? product.new_licenses === 0)
              ? "—"
              : product.new_licenses.toLocaleString("en"),
          ],
        }))}
      />
    </Section>
  );
}
