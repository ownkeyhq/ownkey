import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouter, useRouterState, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Avatar } from "../../../shared/Avatar.tsx";
import { errorText } from "../../../shared/errors.ts";
import { formatDateTime, formatMaskedKey } from "../../../shared/format.ts";
import { type Output, op } from "../../api.ts";
import { Country } from "../../kit/country.tsx";
import { Button, Empty, Mono, Page, SearchField, Table, Truncate } from "../../kit/index.ts";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { useOp } from "../../query.ts";
import { CustomerDrawer } from "./customer-drawer.tsx";
import { LoadFailure } from "./load-failure.tsx";

type SearchMatch = Output<"customers.search">["results"][number];
type ActivityCustomer = Output<"customers.list">["customers"][number];
type CustomerRow = { customer: ActivityCustomer } & Partial<
  Pick<SearchMatch, "matched" | "license_id" | "license_key">
>;
type ActivityCursor = { before: string; before_activity_at: string };
type SearchInput = {
  source: string;
  value: string;
  fromLegacy: boolean;
  nextSource?: string;
};
const pageSize = 50;
export function useCustomerSearch(query: string) {
  const [settled, setSettled] = useState(query);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const canSearch = query.length >= 3 && query.length <= 320;
  const ready = settled === query;
  const lookup = useOp("customers.search", { q: settled }, { enabled: canSearch && ready });
  return {
    results: canSearch && ready ? lookup.data?.results : undefined,
    error: canSearch && ready ? lookup.error : null,
    searching: canSearch && (!ready || lookup.isPending),
    retry: lookup.refetch,
  };
}

function normalizedKey(value: string) {
  return value.replace(/\s+/g, "").toUpperCase();
}

export function Customers() {
  const { q, id, tab, license, payment } = useSearch({ from: "/customers" });
  const router = useRouter();
  const navigate = useNavigate({ from: "/customers" });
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
  const lookup = useCustomerSearch(query);
  const keyQuery = normalizedKey(query);
  const exactMatches = lookup.results?.filter(
    ({ license_key }) => license_key !== null && normalizedKey(license_key) === keyQuery,
  );
  const wholeLicense = exactMatches?.length === 1 ? exactMatches[0]?.license_id : null;
  const urlQuery =
    !input.fromLegacy &&
    lookup.results?.length &&
    lookup.results.every(({ matched }) => matched === "email" || matched === "name")
      ? query
      : undefined;

  useEffect(() => {
    if (lookup.searching || lookup.error) return;
    if (wholeLicense) {
      void navigate({
        to: "/licenses",
        search: { id: wholeLicense },
        replace: input.fromLegacy || query === q,
      });
    } else if (legacy !== undefined || urlQuery !== q) {
      setInput((previous) => ({ ...previous, nextSource: urlQuery ?? "" }));
      void navigate({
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
    input.fromLegacy,
    legacy,
    lookup.error,
    lookup.searching,
    navigate,
    q,
    query,
    urlQuery,
    wholeLicense,
  ]);

  function detailOrigin() {
    const search = router.state.location.search;
    return JSON.stringify([search.id, search.brand, search.q, search.tab]);
  }

  function openDetail(kind: "license" | "payment", value: string) {
    const from = detailOrigin();
    void navigate({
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
    void navigate({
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
      {query.length < 3 ? (
        <CustomerList />
      ) : lookup.error ? (
        <LoadFailure error={lookup.error} retry={() => void lookup.retry()} />
      ) : lookup.searching || wholeLicense ? (
        <p role="status" className="text-muted">
          Searching…
        </p>
      ) : lookup.results?.length ? (
        <CustomerTable rows={lookup.results} />
      ) : (
        <div className="wrap-anywhere">
          <Empty
            title={`No customer matches “${query}”`}
            action={<Button onClick={() => changeInput("")}>Clear search</Button>}
          />
        </div>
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
              search: (previous) => ({
                ...previous,
                id: undefined,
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

function CustomerList() {
  const list = useInfiniteQuery({
    queryKey: ["customers.list", "activity", pageSize],
    initialPageParam: undefined as ActivityCursor | undefined,
    queryFn: ({ pageParam }) =>
      op("customers.list", {
        sort: "activity",
        limit: pageSize + 1,
        ...pageParam,
      }),
    getNextPageParam: ({ customers }) => {
      const last = customers[pageSize - 1];
      if (customers.length <= pageSize || last?.activity_at === undefined) return undefined;
      return { before: last.id, before_activity_at: last.activity_at };
    },
  });
  if (!list.data) {
    return list.error ? (
      <LoadFailure error={list.error} retry={() => void list.refetch()} />
    ) : (
      <p role="status" className="text-muted">
        Loading customers…
      </p>
    );
  }
  const customers = list.data.pages.flatMap((page) => page.customers.slice(0, pageSize));
  if (customers.length === 0) {
    return (
      <Empty
        title="No customers yet"
        text="Customers appear after their first purchase. Connect a checkout in Settings."
        action={<Link to="/settings/connections">Connections</Link>}
      />
    );
  }
  return (
    <>
      <CustomerTable rows={customers.map((customer) => ({ customer }))} showActivity />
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
            <p className="ok-error" role="alert">
              {errorText(list.error)}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function CustomerTable({
  rows,
  showActivity = false,
}: {
  rows: CustomerRow[];
  showActivity?: boolean;
}) {
  const navigate = useNavigate({ from: "/customers" });
  return (
    <Table
      quiet
      chevron
      head={[
        { key: "customer", label: "Customer", wide: true, className: "w-[42%] max-[640px]:w-full" },
        { key: "email", label: "Email", wide: true, className: "max-[640px]:hidden" },
        ...(showActivity
          ? [
              {
                key: "activity",
                label: (
                  <span className="inline-block max-[400px]:max-w-[56px] max-[400px]:whitespace-normal">
                    Last activity
                  </span>
                ),
                className: "w-[1%] text-right tabular-nums",
              },
            ]
          : []),
      ]}
      rows={rows.map(
        ({
          customer: { id, name, email, country, activity_at },
          matched,
          license_id: licenseId,
          license_key: key,
        }) => ({
          key: id,
          ...(activity_at ? { title: formatDateTime(activity_at) } : {}),
          onOpen: () =>
            matched === "key" && licenseId
              ? void navigate({ to: "/licenses", search: { id: licenseId } })
              : void navigate({
                  search: (previous) => ({
                    ...previous,
                    id,
                    tab: undefined,
                    license: undefined,
                    payment: undefined,
                  }),
                  state: (previous) => ({ ...previous, customerDetailFrom: undefined }),
                }),
          cells: [
            <span key="customer" className="flex items-start gap-2">
              <span className="order-2 min-w-0">
                <Truncate>{name || email}</Truncate>
                {matched === "key" && key ? (
                  <span className="block truncate text-[13px] font-normal text-muted">
                    Key <Mono>{formatMaskedKey(key)}</Mono>
                  </span>
                ) : name ? (
                  <span className="hidden text-[13px] font-normal text-muted max-[640px]:block">
                    <Truncate>{email}</Truncate>
                  </span>
                ) : null}
              </span>
              <span className="ok-customer-avatar order-1 flex shrink-0 items-center">
                <Avatar name={name} email={email} size={22} />
                <Country code={country} compact />
              </span>
            </span>,
            name ? <Truncate key="email">{email}</Truncate> : null,
            ...(showActivity
              ? [
                  activity_at ? (
                    <span key="activity" className="text-muted">
                      <RelativeDate value={activity_at} />
                    </span>
                  ) : null,
                ]
              : []),
          ],
        }),
      )}
    />
  );
}
