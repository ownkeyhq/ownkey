import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useId } from "react";
import { Avatar } from "../../../shared/Avatar.tsx";
import { errorText } from "../../../shared/errors.ts";
import { formatDate, formatMoney } from "../../../shared/format.ts";
import { type DashboardOutput, op } from "../../api.ts";
import {
  Button,
  Empty,
  Page,
  providerFilterOption,
  Select,
  Table,
  Truncate,
} from "../../kit/index.ts";
import { dateSortOptions, ListFilters } from "../../kit/list-filters.tsx";
import { ProviderIcon } from "../../kit/provider-label.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { paymentBreakdown } from "../customers/customer-tabs.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { paymentPeriods, paymentProviders, shiftDays } from "./filters.ts";
import { PaymentDrawer } from "./payment-drawer.tsx";
import { PaymentKindDot, PaymentProductNames } from "./payment-summary.tsx";
import { PaymentAmount, paymentStatus } from "./refund-list.tsx";

type Payment = DashboardOutput<"payments.listDashboard">["payments"][number];
const pageSize = 50;
const periods = [
  { value: "all", label: "All time" },
  ...paymentPeriods,
  { value: "custom", label: "Custom dates" },
];

export function Payments() {
  const { id, provider, product, sort, period, from, to } = useSearch({ from: "/payments" });
  const navigate = useNavigate({ from: "/payments" });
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
  const providers = paymentProviders.filter((value) => connected.has(value) || value === provider);
  const catalog = products.data?.products ?? [];
  const preset = paymentPeriods.find(({ value }) => value === period);
  const custom = from !== undefined || to !== undefined;
  const dateError = from && to && to < from ? "The end date must be on or after the start." : null;
  const dateErrorId = useId();
  const list = useInfiniteQuery({
    queryKey: [
      "payments.listDashboard",
      "pages",
      { brand, provider, product, sort, period, from, to },
    ],
    enabled: filterReady && !dateError,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      op("payments.listDashboard", {
        ...(brand && { brand }),
        ...(provider && { provider }),
        ...(product && { product }),
        ...(sort && { sort }),
        ...(preset ? { from: preset.from(Date.now()) } : from && { from: `${from}T00:00:00.000Z` }),
        ...(to && { to: shiftDays(Date.parse(to), 1) }),
        limit: pageSize + 1,
        ...(pageParam === undefined ? {} : { before: pageParam }),
      }),
    getNextPageParam: ({ payments }) =>
      payments.length > pageSize ? payments[pageSize - 1]?.id : undefined,
  });
  const rows = list.data?.pages.flatMap(({ payments }) => payments.slice(0, pageSize));

  function setPeriod(value: string) {
    const next = paymentPeriods.find((period) => period.value === value);
    const now = Date.now();
    void navigate({
      search: (previous) => ({
        ...previous,
        id: undefined,
        period: next?.value,
        from: value === "custom" ? shiftDays(now, -30).slice(0, 10) : undefined,
        to: value === "custom" ? shiftDays(now, 0).slice(0, 10) : undefined,
      }),
    });
  }

  return (
    <Page title="Payments">
      <ListFilters
        className={dateError ? "mb-2" : ""}
        sort={
          <Select
            label="Sort"
            options={dateSortOptions}
            value={sort ?? "newest"}
            onChange={(value) =>
              void navigate({
                search: (previous) => ({
                  ...previous,
                  sort: value === "oldest" ? value : undefined,
                  id: undefined,
                }),
              })
            }
          />
        }
      >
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
                provider: paymentProviders.find((provider) => provider === value),
                id: undefined,
              }),
            })
          }
        />
        <Select
          label="Period"
          options={periods}
          value={custom ? "custom" : (period ?? "all")}
          onChange={setPeriod}
        />
        {product || catalog.length > 0 ? (
          <Select
            label="Product"
            options={[
              { value: "all", label: "All" },
              ...catalog.map(({ id, name }) => ({ value: id, label: name })),
              ...(product && !catalog.some(({ id }) => id === product)
                ? [{ value: product, label: "Unknown product" }]
                : []),
            ]}
            value={product ?? "all"}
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
                        id: undefined,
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
      {filtersFailed?.error ? (
        <LoadFailure error={filtersFailed.error} retry={() => void filtersFailed.refetch()} />
      ) : null}
      {dateError ? null : !rows ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <Skeleton label="Loading payments…" />
        )
      ) : rows.length === 0 ? (
        brand || provider || product || period || custom ? (
          <Empty
            title="No payments match"
            text="Pick another product, provider, period or brand."
          />
        ) : (
          <Empty
            title="No payments yet"
            text="Payments appear when a connected provider reports a paid order."
            action={<Link to="/settings/connections">Connections</Link>}
          />
        )
      ) : (
        <>
          <PaymentsTable
            payments={rows}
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
        <PaymentDrawer
          key={id}
          id={id}
          onClose={() => void navigate({ search: (previous) => ({ ...previous, id: undefined }) })}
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
          className: "min-[760px]:max-[860px]:max-w-[152px]",
        },
        { key: "provider", label: "Provider", className: "max-[760px]:hidden" },
        { key: "paid", label: "Paid", className: "tabular-nums max-[760px]:hidden" },
        { key: "amount", label: "Pre-tax amount", className: "text-right tabular-nums" },
        ...paymentBreakdown.map(({ key, label }) => ({
          key,
          label,
          className: "text-right tabular-nums max-[1024px]:hidden",
        })),
      ]}
      rows={payments.map((payment) => ({
        key: payment.id,
        title: paymentStatus(payment).label,
        onOpen: () => onOpen(payment.id),
        related: payment.refunds.map((refund) => ({
          key: refund.id,
          cells: [
            <span key="kind" className="text-muted">
              {refund.kind === "chargeback" ? "Chargeback" : "Refund"}
            </span>,
            null,
            formatDate(refund.refunded_at),
            `−${formatMoney(refund.amount, refund.currency)}`,
          ],
        })),
        cells: [
          <span key="customer" className="flex items-start gap-2.5">
            {payment.customer_name || payment.customer_email ? (
              <Avatar name={payment.customer_name} email={payment.customer_email} size={22} />
            ) : null}
            <span className="min-w-0">
              <Truncate>
                {payment.customer_name || payment.customer_email || "No customer"}
              </Truncate>
              <span className="mt-0.5 flex min-w-0 items-start gap-x-2 text-[13px] font-normal text-muted">
                <span className="inline-flex shrink-0 min-[760px]:hidden">
                  <ProviderIcon provider={payment.provider} />
                </span>
                <PaymentKindDot kind={payment.kind} />
                <PaymentProductNames products={payment.products} />
              </span>
            </span>
          </span>,
          <ProviderIcon key="provider" provider={payment.provider} />,
          formatDate(payment.paid_at),
          <PaymentAmount key="amount" payment={payment} />,
          ...paymentBreakdown.map(({ key }) =>
            payment[key] === null ? "—" : formatMoney(payment[key], payment.currency),
          ),
        ],
      }))}
    />
  );
}
