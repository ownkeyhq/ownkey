import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouter, useRouterState, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ApiError, errorText } from "../../../shared/errors.ts";
import { formatDate } from "../../../shared/format.ts";
import { type Output, op } from "../../api.ts";
import { Button, Empty, Page, SearchField, Table, Truncate } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { CustomerDrawer } from "./customer-drawer.tsx";
import { LoadFailure } from "./load-failure.tsx";

type Customer = Output<"customers.list">["customers"][number];
const pageSize = 50;

export function Customers() {
  const { q, id, tab } = useSearch({ from: "/customers" });
  const navigate = useNavigate({ from: "/customers" });
  const router = useRouter();
  const entryKey = useRouterState({ select: (state) => state.location.state.__TSR_key });
  const [submission, setSubmission] = useState<{ entryKey: string | undefined; query: string }>();
  const submitted = submission?.entryKey === entryKey ? submission?.query : undefined;
  const query = submitted ?? q;

  useEffect(() => {
    const current = router.history.location;
    if (current.state.__TSR_key !== entryKey) return;
    setSubmission((current) => (current?.entryKey === entryKey ? current : undefined));
    const { legacyCustomerKey, ...state } = current.state;
    if (legacyCustomerKey === undefined) return;
    router.history.replace(current.href, state);
    setSubmission({ entryKey: router.history.location.state.__TSR_key, query: legacyCustomerKey });
  }, [entryKey, router]);

  function clear() {
    setSubmission(undefined);
    void navigate({ search: (previous) => ({ brand: previous.brand }) });
  }

  return (
    <Page title="Customers">
      <CustomerSearch
        initial={query ?? ""}
        onSearch={(query) => {
          if (!query) return clear();
          setSubmission({ entryKey, query });
        }}
      />
      {query ? (
        <CustomerResults
          query={query}
          submitted={submitted !== undefined}
          onMatch={(id, byKey) => {
            if (router.history.location.state.__TSR_key !== entryKey) return;
            setSubmission(undefined);
            void navigate({
              search: (previous) =>
                byKey
                  ? { brand: previous.brand, id, tab: "licenses" }
                  : { brand: previous.brand, q: query, id },
              replace: submitted === undefined,
            });
          }}
          onEmailMiss={() => {
            if (router.history.location.state.__TSR_key !== entryKey) return;
            setSubmission(undefined);
            void navigate({ search: (previous) => ({ brand: previous.brand, q: query }) });
          }}
          onClear={clear}
        />
      ) : (
        <CustomerList />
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

function CustomerSearch({
  initial,
  onSearch,
}: {
  initial: string;
  onSearch: (query: string) => void;
}) {
  const [value, setValue] = useState(initial);
  useEffect(() => setValue(initial), [initial]);
  return (
    <form
      className="mt-8 mb-5 flex"
      onSubmit={(event) => {
        event.preventDefault();
        onSearch(value.trim());
      }}
    >
      <SearchField placeholder="Search by email or license key" value={value} onChange={setValue} />
    </form>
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
      <CustomerTable customers={customers} />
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

function expectedMiss(error: Error | null) {
  return error instanceof ApiError && (error.status === 400 || error.status === 404);
}

function CustomerResults({
  query,
  submitted,
  onMatch,
  onEmailMiss,
  onClear,
}: {
  query: string;
  submitted: boolean;
  onMatch: (id: string, byKey: boolean) => void;
  onEmailMiss: () => void;
  onClear: () => void;
}) {
  const byEmail = query.includes("@");
  const email = useOp("customers.find", { email: query.toLowerCase() }, { enabled: byEmail });
  const byKey = !byEmail || expectedMiss(email.error);
  const key = useOp("licenses.find", { key: query }, { enabled: byKey });
  const customerId = byKey ? key.data?.customer_id : undefined;
  const owner = useOp(
    "customers.get",
    { customer: customerId ?? "" },
    { enabled: customerId !== undefined },
  );
  const lookup = customerId ? owner : byKey ? key : email;
  const match = byKey ? owner.data : email.data;
  const matchId = match?.id;
  const missed = expectedMiss(lookup.error);

  useEffect(() => {
    if (matchId !== undefined && (submitted || byKey)) onMatch(matchId, byKey);
    else if (submitted && byEmail && missed) onEmailMiss();
  }, [submitted, byKey, matchId, byEmail, missed, onMatch, onEmailMiss]);

  if (match) return <CustomerTable customers={[match]} />;
  if (!lookup.error)
    return (
      <p role="status" className="text-muted">
        Searching…
      </p>
    );
  if (!expectedMiss(lookup.error)) {
    return <LoadFailure error={lookup.error} retry={() => void lookup.refetch()} />;
  }
  return (
    <Empty
      title="No customer with that email or key"
      action={<Button onClick={onClear}>Clear search</Button>}
    />
  );
}

function CustomerTable({ customers }: { customers: Customer[] }) {
  const navigate = useNavigate({ from: "/customers" });
  return (
    <Table
      chevron
      head={[
        { key: "customer", label: "Customer", wide: true },
        { key: "since", label: "Since", className: "w-[1%] tabular-nums" },
      ]}
      rows={customers.map(({ id, name, email, created_at }) => ({
        key: id,
        onOpen: () =>
          void navigate({ search: (previous) => ({ ...previous, id, tab: undefined }) }),
        cells: [
          <>
            <Truncate>{name || email}</Truncate>
            {name ? (
              <span className="text-[13px] font-normal text-muted">
                <Truncate>{email}</Truncate>
              </span>
            ) : null}
          </>,
          formatDate(created_at),
        ],
      }))}
    />
  );
}
