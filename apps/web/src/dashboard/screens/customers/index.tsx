import { keepPreviousData } from "@tanstack/react-query";
import {
  Link,
  useNavigate,
  useParams,
  useRouter,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { formatMaskedKey } from "../../../shared/format.ts";
import { CustomerAvatar } from "../../kit/customer-avatar.tsx";
import {
  Button,
  Empty,
  ListPages,
  Mono,
  Page,
  SearchField,
  Select,
  Table,
  Truncate,
} from "../../kit/index.ts";
import { ListFilters } from "../../kit/list-filters.tsx";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { useSearchChoice } from "../../kit/search-choice.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { preloadCustomer, preloadLicense } from "../../preload.ts";
import { useList, useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { CustomerDrawer } from "./customer-drawer.tsx";
import { customerList } from "./list-query.ts";
import { LoadFailure } from "./load-failure.tsx";

import {
  CustomerCounts,
  CustomerRevenue,
  CustomerStatus,
  type CustomerSummary,
  parseSubscriptionStatus,
  subscriptionOptions,
} from "./summary.tsx";

type SearchInput = {
  source: string;
  value: string;
  fromLegacy: boolean;
  nextSource?: string;
};
function useSettledSearch(query: string) {
  const [settled, setSettled] = useState(query);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(query), 120);
    return () => window.clearTimeout(timer);
  }, [query]);

  return settled;
}

export function useCustomerSearch(query: string) {
  const settled = useSettledSearch(query);
  const canSearch = query.length >= 3 && query.length <= 320;
  const ready = settled === query;
  const lookup = useOp(
    "customers.search",
    { q: settled },
    { enabled: canSearch && ready, placeholderData: keepPreviousData },
  );
  const searching = canSearch && (!ready || lookup.isPending || lookup.isPlaceholderData);
  const text = query.toLowerCase();
  const results = searching
    ? lookup.data?.results.filter(
        ({ customer: { name, email }, matched }) =>
          matched !== "key" && [name, email].some((value) => value?.toLowerCase().includes(text)),
      )
    : lookup.data?.results;
  return {
    results: canSearch ? results : undefined,
    error: canSearch && ready ? lookup.error : null,
    searching,
    retry: lookup.refetch,
  };
}

export function Customers() {
  const { id } = useParams({ strict: false });
  const { q, tab, license, payment, product, status, sort, currency } = useSearch({
    from: "/customers",
  });
  const { filter: brand, filterReady } = useBrandSelection();
  const router = useRouter();
  const navigate = useNavigate({ from: "/customers" });
  const choice = useSearchChoice();
  const legacy = useRouterState({ select: (state) => state.location.state.legacyCustomerKey });
  const source = legacy ?? q ?? "";
  const [input, setInput] = useState<SearchInput>({
    source,
    value: source,
    fromLegacy: legacy !== undefined,
  });
  if (input.source !== source) {
    setInput(
      input.nextSource === source
        ? { source, value: input.value, fromLegacy: input.fromLegacy }
        : { source, value: source, fromLegacy: legacy !== undefined },
    );
  }
  const query = input.value.trim();
  const settled = useSettledSearch(query);
  const searching = query.length >= 3;
  const queryTooLong = query.length > 320;
  const settledQuery = !searching || settled === query;
  const list = useList(
    customerList(brand, {
      product,
      status,
      sort,
      currency,
      q: searching && settled.length >= 3 && settled.length <= 320 ? settled : undefined,
    }),
    { enabled: filterReady && !queryTooLong && settledQuery },
  );
  const products = useOp("products.list", brand ? { brand } : {}, { enabled: filterReady });
  const catalog = products.data?.products ?? [];
  const rows = list.data?.pages.flatMap((page) => page.customers);
  const updating = list.isPlaceholderData || !settledQuery;
  const firstPage = updating ? undefined : list.data?.pages[0];
  const wholeLicense = firstPage?.exact_license_id;
  const currencies = new Set(list.data?.pages[0]?.currencies);
  if (currency) currencies.add(currency);
  const urlQuery =
    searching && !input.fromLegacy && firstPage?.customers.length && !firstPage.query_has_key_match
      ? query
      : undefined;

  useEffect(() => {
    if ((searching && !queryTooLong && !firstPage) || list.error) return;
    if (wholeLicense) {
      void navigate({
        to: "/licenses/$id",
        params: { id: wholeLicense },
        search: brand ? { brand } : {},
        replace: input.fromLegacy || query === q,
      });
    } else if (legacy !== undefined || urlQuery !== q) {
      setInput((previous) => ({ ...previous, nextSource: urlQuery ?? "" }));
      void router.navigate({
        to: ".",
        search: (previous) => ({ ...previous, q: urlQuery }),
        state: (previous) => {
          const next = { ...previous };
          delete next.legacyCustomerKey;
          return next;
        },
        replace: true,
      });
    }
  }, [
    brand,
    firstPage,
    input.fromLegacy,
    legacy,
    list.error,
    navigate,
    q,
    router,
    query,
    queryTooLong,
    searching,
    urlQuery,
    wholeLicense,
  ]);

  function detailOrigin() {
    const { pathname, search } = router.state.location;
    return JSON.stringify([
      pathname,
      search.brand,
      search.q,
      search.tab,
      search.product,
      search.status,
      search.sort,
      search.currency,
    ]);
  }

  function openDetail(kind: "license" | "payment", value: string) {
    const from = detailOrigin();
    void router.navigate({
      to: ".",
      search: (previous) => ({
        ...previous,
        license: kind === "license" ? value : undefined,
        payment: kind === "payment" ? value : undefined,
      }),
      state: (previous) => ({ ...previous, customerDetailFrom: from }),
    });
  }

  function backFromDetail() {
    if (
      router.state.location.state.customerDetailFrom === detailOrigin() &&
      router.history.canGoBack()
    ) {
      router.history.back();
      return;
    }
    void router.navigate({
      to: ".",
      replace: true,
      search: (previous) => ({ ...previous, license: undefined, payment: undefined }),
      state: (previous) => ({ ...previous, customerDetailFrom: undefined }),
    });
  }

  function changeInput(value: string) {
    setInput((previous) => ({ ...previous, value, fromLegacy: false }));
  }

  return (
    <Page title="Customers">
      <div className="mt-8 mb-5 grid max-w-[340px] gap-1.5">
        <SearchField
          placeholder="Search by email, name or key"
          value={input.value}
          onChange={changeInput}
        />
        {query.length > 0 && query.length < 3 ? (
          <p className="text-[13px] text-muted">Type at least 3 characters.</p>
        ) : null}
      </div>
      <ListFilters
        sort={
          <Select
            label="Sort"
            value={currency ? `revenue-${currency}` : (sort ?? "activity")}
            options={[
              { value: "activity", label: "Last activity" },
              { value: "payments", label: "Most payments" },
              { value: "licenses", label: "Most licenses" },
              ...[...currencies].sort().map((code) => ({
                value: `revenue-${code}`,
                label: `Revenue (${code})`,
              })),
            ]}
            {...choice((value: string) => {
              const code = /^revenue-([A-Z]{3})$/.exec(value)?.[1];
              const order = code
                ? "revenue"
                : value === "payments" || value === "licenses"
                  ? value
                  : undefined;
              return { sort: order, currency: code };
            })}
          />
        }
      >
        <Select
          label="Subscription status"
          value={status ?? "all"}
          options={subscriptionOptions}
          {...choice((value: string) => ({ status: parseSubscriptionStatus(value) }))}
        />
        {product || catalog.length > 0 ? (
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
            {...choice((value: string) => ({ product: value === "all" ? undefined : value }))}
          />
        ) : null}
      </ListFilters>
      {products.error && !products.data ? (
        <LoadFailure error={products.error} retry={() => void products.refetch()} />
      ) : null}
      {queryTooLong ? (
        <p className="text-muted">Use 320 characters or fewer.</p>
      ) : !rows || wholeLicense || (updating && rows.length === 0) ? (
        settledQuery && list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <Skeleton label={searching ? "Searching customers…" : "Loading customers…"} />
        )
      ) : rows.length === 0 ? (
        searching ? (
          <div className="wrap-anywhere">
            <Empty
              title={`No customer matches “${query}”`}
              action={<Button onClick={() => changeInput("")}>Clear search</Button>}
            />
          </div>
        ) : product || status || brand ? (
          <Empty
            title="No customers match"
            text="Pick another subscription status, product or brand."
          />
        ) : (
          <Empty
            title="No customers yet"
            text="Customers appear after their first purchase. Connect a checkout in Settings."
            action={<Link to="/settings/connections">Connections</Link>}
          />
        )
      ) : (
        <ListPages list={{ ...list, isPlaceholderData: updating }}>
          <CustomerTable
            rows={rows}
            brand={brand}
            showActivity={rows.every((row) => row.matched === null)}
          />
        </ListPages>
      )}
      {id ? (
        <CustomerDrawer
          key={id}
          id={id}
          tab={tab}
          licenseId={license}
          paymentId={payment}
          onPickLicense={(value) => openDetail("license", value)}
          onPickPayment={(value) => openDetail("payment", value)}
          onBack={backFromDetail}
          onClose={() =>
            void navigate({
              to: "/customers",
              search: (previous) => ({
                ...previous,
                tab: undefined,
                license: undefined,
                payment: undefined,
              }),
              state: (previous) => ({ ...previous, customerDetailFrom: undefined }),
            })
          }
        />
      ) : null}
    </Page>
  );
}

function CustomerTable({
  rows,
  brand,
  showActivity = false,
}: {
  rows: CustomerSummary[];
  brand: string | undefined;
  showActivity?: boolean;
}) {
  const navigate = useNavigate({ from: "/customers" });
  return (
    <div className="[&_table]:table-fixed [&_.ok-row-chevron]:w-8">
      <Table
        quiet
        chevron
        head={[
          {
            key: "customer",
            label: "Customer",
            wide: true,
            className: "max-[960px]:w-[54%]",
          },
          { key: "email", label: "Email", wide: true, className: "max-[1180px]:hidden" },
          { key: "status", label: "Subscription", className: "w-[136px] max-[960px]:hidden" },
          {
            key: "revenue",
            label: "Revenue",
            wide: true,
            className: "w-[120px] text-right max-[960px]:w-auto",
          },
          {
            key: "payments",
            label: "Payments",
            className: "w-[74px] text-right tabular-nums max-[960px]:hidden",
          },
          {
            key: "licenses",
            label: "Licenses",
            className: "w-[68px] text-right tabular-nums max-[960px]:hidden",
          },
          ...(showActivity
            ? [
                {
                  key: "activity",
                  label: "Last activity",
                  className: "w-[92px] text-right tabular-nums max-[960px]:hidden",
                },
              ]
            : []),
        ]}
        rows={rows.map(
          ({
            id,
            name,
            email,
            country,
            activity_at,
            status,
            revenue,
            payment_count,
            license_count,
            matched,
            license_id: licenseId,
            license_key: key,
          }) => ({
            key: id,
            onIntent: () =>
              matched === "key" && licenseId
                ? preloadLicense(licenseId)
                : preloadCustomer(id, brand),
            onOpen: () =>
              matched === "key" && licenseId
                ? void navigate({ to: "/licenses/$id", params: { id: licenseId } })
                : void navigate({
                    to: "/customers/$id",
                    params: { id },
                    search: (previous) => ({
                      ...previous,
                      tab: undefined,
                      license: undefined,
                      payment: undefined,
                    }),
                    state: (previous) => ({ ...previous, customerDetailFrom: undefined }),
                  }),
            cells: [
              <span
                key="customer"
                className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2"
              >
                <span className="col-start-2 row-start-1 min-w-0 max-[400px]:pr-2.5">
                  <Truncate>{name || email}</Truncate>
                  {matched === "key" && key ? (
                    <span className="block truncate text-[13px] font-normal text-muted">
                      Key <Mono>{formatMaskedKey(key)}</Mono>
                    </span>
                  ) : name ? (
                    <span className="hidden text-[13px] font-normal text-muted max-[1180px]:block">
                      <Truncate>{email}</Truncate>
                    </span>
                  ) : null}
                </span>
                <CustomerAvatar
                  name={name}
                  email={email}
                  country={country}
                  size={22}
                  className="col-start-1 row-start-1"
                  reserveFlagSpace
                />
                <span
                  className="col-start-2 mt-1 hidden max-[960px]:block max-[400px]:col-span-2 max-[400px]:col-start-1"
                  data-customer-mobile-status
                >
                  <CustomerStatus status={status} />
                </span>
                {showActivity ? (
                  <span className="col-start-2 mt-1 hidden text-[13px] font-normal text-muted max-[960px]:block max-[400px]:col-span-2 max-[400px]:col-start-1">
                    <RelativeDate value={activity_at} />
                  </span>
                ) : null}
              </span>,
              name ? <Truncate key="email">{email}</Truncate> : null,
              <CustomerStatus key="status" status={status} />,
              <span key="revenue" className="block">
                <CustomerRevenue revenue={revenue} />
                <span
                  className="mt-1 hidden max-[960px]:block [&>span]:justify-end"
                  data-customer-mobile-counts
                >
                  <CustomerCounts payments={payment_count} licenses={license_count} />
                </span>
              </span>,
              payment_count.toLocaleString("en"),
              license_count.toLocaleString("en"),
              ...(showActivity
                ? [
                    <span key="activity" className="text-muted">
                      <RelativeDate value={activity_at} focusable={false} />
                    </span>,
                  ]
                : []),
            ],
          }),
        )}
      />
    </div>
  );
}
