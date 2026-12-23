import { Link, useNavigate, useParams, useRouter, useSearch } from "@tanstack/react-router";
import { useCallback, useId } from "react";
import { Avatar } from "../../../shared/Avatar.tsx";
import type { DashboardOutput } from "../../api.ts";
import { BrandLogoTile, productFilterOptions, rowLogo } from "../../kit/brand-logo.tsx";
import { FilterMenu } from "../../kit/filter-menu.tsx";
import { joinList } from "../../kit/filter-values.ts";
import {
  Empty,
  ListPages,
  Page,
  providerFilterOption,
  SearchField,
  Select,
  Table,
  Truncate,
} from "../../kit/index.ts";
import { dateSortOptions, ListFilters, wrapSearch } from "../../kit/list-filters.tsx";
import { useListSearch, usePublishedSearch } from "../../kit/list-search.ts";
import { ProviderIcon } from "../../kit/provider-label.tsx";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { useSearchChoice } from "../../kit/search-choice.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { preloadPayment } from "../../preload.ts";
import { useList, useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { paymentPeriods, paymentProviders, paymentTypes, shiftDays } from "./filters.ts";
import { paymentFilters, paymentList, paymentPageSize } from "./list-query.ts";
import { PaymentDrawer } from "./payment-drawer.tsx";
import { PaymentProductNames, paymentKind } from "./payment-summary.tsx";
import { PaymentAmount } from "./refund-list.tsx";

type Payment = DashboardOutput<"payments.listDashboard">["payments"][number];
const periods = [
  { value: "all", label: "All time" },
  ...paymentPeriods,
  { value: "custom", label: "Custom dates" },
];
const typeLabels = { ...paymentKind, refunded: "Refunded" };
const typeOptions = paymentTypes.map((value) => ({ value, label: typeLabels[value] }));

export function Payments() {
  const { id } = useParams({ strict: false });
  const { q, provider, product, type, sort, currency, period, from, to } = useSearch({
    from: "/payments",
  });
  const navigate = useNavigate({ from: "/payments" });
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
  const {
    providers: chosenProviders,
    products: productIds,
    types,
  } = paymentFilters({ provider, product, type });
  const choice = useSearchChoice();
  const { filter: brand, filterReady } = useBrandSelection();
  const connections = useOp("connections.list", {});
  const eddSources = useOp("imports.edd.listSources", {});
  const products = useOp("products.list", brand === undefined ? {} : { brand }, {
    enabled: filterReady,
  });
  const filtersFailed = [connections, eddSources, products].find(
    (query) => query.error && !query.data,
  );
  const connected = new Set(connections.data?.connections.map(({ provider }) => provider));
  if (eddSources.data?.sources.length) connected.add("edd");
  const providers = paymentProviders.filter(
    (value) => connected.has(value) || chosenProviders.includes(value),
  );
  const catalog = products.data?.products ?? [];
  const custom = from !== undefined || to !== undefined;
  const dateError = from && to && to < from ? "The end date must be on or after the start." : null;
  const dateErrorId = useId();
  const list = useList(
    paymentList(brand, {
      q: query,
      provider,
      period,
      from,
      to,
      product,
      type,
      sort,
      currency,
    }),
    { enabled: filterReady && !dateError },
  );
  const rows = list.data?.pages.flatMap(({ payments }) => payments.slice(0, paymentPageSize));
  usePublishedSearch(q, search, true, writeQuery);
  const currencies = new Set(list.data?.pages[0]?.currencies);
  if (currency) currencies.add(currency);

  function periodSearch(value: string) {
    const next = paymentPeriods.find((period) => period.value === value);
    const now = Date.now();
    return {
      period: next?.value,
      from: value === "custom" ? shiftDays(now, -30).slice(0, 10) : undefined,
      to: value === "custom" ? shiftDays(now, 0).slice(0, 10) : undefined,
    };
  }

  return (
    <Page title="Payments">
      <ListFilters
        className={dateError || search.hint ? `mb-2 ${wrapSearch}` : wrapSearch}
        sort={
          <Select
            label="Sort"
            options={[
              ...dateSortOptions,
              ...[...currencies].sort().map((code) => ({
                value: `amount-${code}`,
                label: `Largest net (${code})`,
              })),
            ]}
            value={currency ? `amount-${currency}` : (sort ?? "newest")}
            {...choice((value: string) => {
              const code = /^amount-([A-Z]{3})$/.exec(value)?.[1];
              return {
                sort: code ? "amount" : value === "oldest" ? value : undefined,
                currency: code,
              };
            })}
          />
        }
      >
        <SearchField placeholder="Search payments" value={search.value} onChange={search.change} />
        <FilterMenu
          label="Provider"
          options={providers.map((value) => providerFilterOption(value))}
          values={chosenProviders}
          {...choice((next: string[]) => ({ provider: joinList(next) }))}
        />
        <Select
          label="Period"
          options={periods}
          value={custom ? "custom" : (period ?? "all")}
          {...choice(periodSearch)}
        />
        {productIds.length || catalog.length > 0 ? (
          <FilterMenu
            label="Product"
            options={productFilterOptions(catalog, productIds)}
            values={productIds}
            {...choice((next: string[]) => ({ product: joinList(next) }))}
          />
        ) : null}
        <FilterMenu
          label="Type"
          options={typeOptions}
          values={types}
          {...choice((next: string[]) => ({ type: joinList(next) }))}
        />
        {custom
          ? (["from", "to"] as const).map((key) => (
              <label
                key={key}
                className="inline-flex h-9 items-center gap-2 rounded-input border border-border pr-2 pl-3 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-primary aria-invalid:border-danger"
                aria-invalid={key === "to" && dateError ? true : undefined}
              >
                <span className="text-muted">{key === "from" ? "From" : "To"}</span>
                <input
                  type="date"
                  className="bg-transparent tabular-nums outline-none"
                  aria-invalid={key === "to" && dateError ? true : undefined}
                  aria-describedby={key === "to" && dateError ? dateErrorId : undefined}
                  value={(key === "from" ? from : to) ?? ""}
                  onChange={(event) => {
                    const value = event.target.value || undefined;
                    void navigate({
                      search: (previous) => ({
                        ...previous,
                        period: undefined,
                        [key]: value,
                      }),
                      replace: true,
                    });
                  }}
                />
              </label>
            ))
          : null}
      </ListFilters>
      {dateError ? (
        <p id={dateErrorId} role="alert" className="ok-error mb-4">
          {dateError}
        </p>
      ) : null}
      {search.hint ? <p className="mb-4 text-[13px] text-muted">{search.hint}</p> : null}
      {filtersFailed?.error ? (
        <LoadFailure error={filtersFailed.error} retry={() => void filtersFailed.refetch()} />
      ) : null}
      {dateError ? null : !rows || (list.isPlaceholderData && rows.length === 0) ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <Skeleton label="Loading payments…" />
        )
      ) : rows.length === 0 ? (
        brand ||
        query ||
        chosenProviders.length ||
        productIds.length ||
        types.length ||
        currency ||
        period ||
        custom ? (
          <Empty title="No payments match" text="Change the search or remove a filter." />
        ) : (
          <Empty
            title="No payments yet"
            text="Payments appear when a connected provider reports a paid order."
            action={<Link to="/settings/connections">Connections</Link>}
          />
        )
      ) : (
        <ListPages list={list}>
          <PaymentsTable
            payments={rows}
            onOpen={(id) => void navigate({ to: "/payments/$id", params: { id }, search: true })}
          />
        </ListPages>
      )}
      {id ? (
        <PaymentDrawer
          key={id}
          id={id}
          onClose={() => void navigate({ to: "/payments", search: true })}
        />
      ) : null}
    </Page>
  );
}

function PaymentsTable({
  payments,
  onOpen,
}: {
  payments: Payment[];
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
          className: "max-[760px]:pr-2",
        },
        {
          key: "amount",
          label: "Amount",
          className: "w-[1%] tabular-nums max-[760px]:pr-2",
        },
        {
          key: "provider",
          label: <span className="max-[760px]:sr-only">Provider</span>,
          className: "w-[1%] text-muted max-[760px]:pr-2",
        },
        {
          key: "date",
          label: "Date",
          className: "w-[1%] text-[13px] text-muted tabular-nums max-[760px]:pr-0",
        },
      ]}
      rows={payments.map((payment) => ({
        key: payment.id,
        onOpen: () => onOpen(payment.id),
        onIntent: () => preloadPayment(payment.id),
        cells: [
          <span key="customer" className="flex items-start gap-2.5 max-[760px]:gap-1.5">
            {payment.customer_name || payment.customer_email ? (
              <Avatar name={payment.customer_name} email={payment.customer_email} size={22} />
            ) : (
              <span className="size-[22px] shrink-0" />
            )}
            <span className="min-w-0 flex-1 [contain:inline-size]">
              <Truncate>
                {payment.customer_name || payment.customer_email || "No customer"}
              </Truncate>
              <span className="mt-0.5 flex min-w-0 items-start gap-1.5 text-[13px] font-normal text-muted">
                {payment.products[0] ? (
                  <BrandLogoTile brand={payment.products[0]} className={`mt-0.5 ${rowLogo}`} />
                ) : null}
                <PaymentProductNames products={payment.products} />
              </span>
            </span>
          </span>,
          <PaymentAmount key="amount" payment={payment} />,
          <ProviderIcon key="provider" provider={payment.provider} />,
          <RelativeDate key="date" value={payment.paid_at} />,
        ],
      }))}
    />
  );
}
