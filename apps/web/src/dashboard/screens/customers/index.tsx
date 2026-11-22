import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { errorText } from "../../../shared/errors.ts";
import { formatDate, formatMaskedKey } from "../../../shared/format.ts";
import { type Output, op } from "../../api.ts";
import { Button, Empty, Mono, Page, SearchField, Table, Truncate } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { CustomerDrawer } from "./customer-drawer.tsx";
import { LoadFailure } from "./load-failure.tsx";

type SearchMatch = Output<"customers.search">["results"][number];
type CustomerRow = Pick<SearchMatch, "customer"> &
  Partial<Pick<SearchMatch, "license_id" | "license_key">>;
const pageSize = 50;

export function useCustomerSearch(query: string) {
  const [settled, setSettled] = useState(query);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const canSearch = query.length >= 3 && query.length <= 200;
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
  const { q, id, tab } = useSearch({ from: "/customers" });
  const navigate = useNavigate({ from: "/customers" });
  const legacy = useRouterState({ select: (state) => state.location.state.legacyCustomerKey });
  const source = legacy ?? q ?? "";
  const [input, setInput] = useState({ source, value: source });
  if (input.source !== source) {
    setInput({ source, value: input.value.trim() === source ? input.value : source });
  }
  const query = input.value.trim();
  const lookup = useCustomerSearch(query);
  const match = lookup.results?.length === 1 ? lookup.results[0] : undefined;
  const wholeLicense =
    match?.license_key && normalizedKey(match.license_key) === normalizedKey(query)
      ? match.license_id
      : null;

  useEffect(() => {
    if (lookup.searching || lookup.error) return;
    if (wholeLicense) {
      void navigate({
        to: "/licenses",
        search: { id: wholeLicense },
        replace: legacy !== undefined || q === query,
      });
    } else if (legacy !== undefined || query !== (q ?? "")) {
      void navigate({
        search: (previous) => ({ brand: previous.brand, q: query || undefined }),
        state: (previous) => {
          const next = { ...previous };
          delete next.legacyCustomerKey;
          return next;
        },
        replace: true,
      });
    }
  }, [legacy, lookup.error, lookup.searching, navigate, q, query, wholeLicense]);

  return (
    <Page title="Customers">
      <div className="mt-8 mb-5 grid max-w-[340px] gap-1.5">
        <SearchField
          placeholder="Search by email, name or key"
          value={input.value}
          onChange={(value) => setInput({ source, value })}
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
            action={<Button onClick={() => setInput({ source, value: "" })}>Clear search</Button>}
          />
        </div>
      )}
      {id ? (
        <CustomerDrawer
          key={id}
          id={id}
          tab={tab}
          onTab={(tab) => void navigate({ search: (previous) => ({ ...previous, tab }) })}
          onClose={() =>
            void navigate({
              search: (previous) => ({ ...previous, id: undefined, tab: undefined }),
            })
          }
        />
      ) : null}
    </Page>
  );
}

function CustomerList() {
  const list = useInfiniteQuery({
    queryKey: ["customers.list", "pages", pageSize],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      op("customers.list", {
        limit: pageSize + 1,
        ...(pageParam === undefined ? {} : { before: pageParam }),
      }),
    getNextPageParam: ({ customers }) =>
      customers.length > pageSize ? customers[pageSize - 1]?.id : undefined,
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
      <CustomerTable rows={customers.map((customer) => ({ customer }))} />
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

function CustomerTable({ rows }: { rows: CustomerRow[] }) {
  const navigate = useNavigate({ from: "/customers" });
  return (
    <Table
      chevron
      head={[
        { key: "customer", label: "Customer", wide: true },
        { key: "since", label: "Since", className: "w-[1%] tabular-nums" },
      ]}
      rows={rows.map(
        ({
          customer: { id, name, email, created_at },
          license_id: licenseId,
          license_key: key,
        }) => ({
          key: id,
          onOpen: () =>
            licenseId
              ? void navigate({ to: "/licenses", search: { id: licenseId } })
              : void navigate({ search: (previous) => ({ ...previous, id, tab: undefined }) }),
          cells: [
            <>
              <Truncate>{name || email}</Truncate>
              {key ? (
                <span className="text-[13px] font-normal text-muted">
                  Key <Mono>{formatMaskedKey(key)}</Mono>
                </span>
              ) : name ? (
                <span className="text-[13px] font-normal text-muted">
                  <Truncate>{email}</Truncate>
                </span>
              ) : null}
            </>,
            formatDate(created_at),
          ],
        }),
      )}
    />
  );
}
