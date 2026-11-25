import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useContext } from "react";
import { ApiError, errorText } from "../../../shared/errors.ts";
import { formatDateTime } from "../../../shared/format.ts";
import { type DashboardInput, type Output, op } from "../../api.ts";
import {
  Button,
  Drawer,
  Empty,
  Facts,
  Mono,
  Page,
  providerFilterOption,
  READ_ONLY,
  RoleContext,
  Section,
  Select,
  Status,
  Table,
  Truncate,
  useBusyAction,
  WriteButton,
} from "../../kit/index.ts";
import { dateSortOptions, ListFilters } from "../../kit/list-filters.tsx";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import { ActivityTabs } from "../../shell/activity-tabs.tsx";
import { useBrandSelection } from "../../shell/brand.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { type ActivityConnection, ConnectionName, useActivityConnections } from "./connections.tsx";

type ProviderEvent = Output<"providerEvents.get">;
const statuses = { failed: "Failed", pending: "Pending", processed: "Processed" } as const;
const statusOptions = [
  { value: "all", label: "All" },
  ...Object.entries(statuses).map(([value, label]) => ({ value, label })),
];
const pageSize = 50;

export function Events() {
  const { connection, id, status, sort } = useSearch({ from: "/events" });
  const navigate = useNavigate({ from: "/events" });
  const { filter: brand, filterReady } = useBrandSelection();
  const filters: DashboardInput<"providerEvents.listForDashboard"> = {
    ...(brand && { brand }),
    ...(connection && { connection }),
    ...(status && { status }),
    ...(sort && { sort }),
  };
  const connections = useActivityConnections();
  const inBrand = (id: string) => !brand || connections.data?.get(id)?.brand_id === brand;
  const events = useInfiniteQuery({
    queryKey: ["providerEvents.list", "pages", filters],
    enabled: filterReady,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      op("providerEvents.listForDashboard", {
        ...filters,
        limit: pageSize + 1,
        ...(pageParam === undefined ? {} : { before: pageParam }),
      }),
    getNextPageParam: ({ events }) =>
      events.length > pageSize ? events[pageSize - 1]?.id : undefined,
  });
  const rows = events.data?.pages.flatMap(({ events }) => events.slice(0, pageSize));

  return (
    <Page title="Activity">
      <ActivityTabs />
      <ListFilters
        className="mt-5"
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
          label="Status"
          options={statusOptions}
          value={status ?? "all"}
          onChange={(value) => {
            const status =
              value === "failed" || value === "pending" || value === "processed"
                ? value
                : undefined;
            void navigate({ search: (previous) => ({ ...previous, status, id: undefined }) });
          }}
        />
        <div className="min-w-0 max-[760px]:basis-full">
          <Select
            label="Connection"
            value={connection ?? "all"}
            options={[
              { value: "all", label: "All" },
              ...Array.from(connections.data?.values() ?? [])
                .filter(({ id }) => inBrand(id))
                .map(({ id, provider, suffix }) => providerFilterOption(provider, id, suffix)),
              ...(connection && (!inBrand(connection) || !connections.data?.has(connection))
                ? [{ value: connection, label: "Unknown connection" }]
                : []),
            ]}
            onChange={(value) => {
              void navigate({
                search: (previous) => ({
                  ...previous,
                  connection: value === "all" ? undefined : value,
                  id: undefined,
                }),
              });
            }}
          />
        </div>
      </ListFilters>
      {connections.error ? (
        <LoadFailure error={connections.error} retry={connections.retry} />
      ) : null}
      {!rows ? (
        events.error ? (
          <LoadFailure error={events.error} retry={() => void events.refetch()} />
        ) : (
          <Skeleton label="Loading events…" />
        )
      ) : rows.length === 0 ? (
        brand || status || connection ? (
          <Empty title="No events match" text="Pick another status or connection." />
        ) : (
          <Empty
            title="No events yet"
            text="Events arrive when a connected provider sends a webhook."
            action={<Link to="/settings/connections">Connections</Link>}
          />
        )
      ) : (
        <>
          <EventsTable
            events={rows}
            connections={connections.data}
            onOpen={(event) => {
              void navigate({ search: (previous) => ({ ...previous, id: event.id }) });
            }}
          />
          {events.hasNextPage ? (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button
                size="sm"
                busy={events.isFetchingNextPage}
                busyLabel="Loading…"
                onClick={() => void events.fetchNextPage({ cancelRefetch: false })}
              >
                Show more
              </Button>
              {events.isFetchNextPageError ? (
                <p className="ok-error wrap-anywhere" role="alert">
                  {errorText(events.error)}
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {id ? (
        <EventDrawer
          key={id}
          id={id}
          initialData={rows?.find((event) => event.id === id)}
          initialDataUpdatedAt={events.dataUpdatedAt}
          connections={connections.data}
          onClose={() => void navigate({ search: (previous) => ({ ...previous, id: undefined }) })}
        />
      ) : null}
    </Page>
  );
}

function EventsTable({
  events,
  connections,
  onOpen,
}: {
  events: ProviderEvent[];
  connections: Map<string, ActivityConnection> | undefined;
  onOpen: (event: ProviderEvent) => void;
}) {
  return (
    <Table
      chevron
      openColumn="event"
      head={[
        {
          key: "connection",
          label: <span className="sr-only">Connection</span>,
          className: "w-px pr-2",
        },
        { key: "event", label: "Event", wide: true, className: "w-full" },
        {
          key: "received",
          label: "Received",
          className: "tabular-nums text-muted max-[760px]:hidden",
        },
        { key: "status", label: "Status", className: "w-[1%]" },
      ]}
      rows={events.map((event) => {
        const connection = connections?.get(event.connection_id);
        return {
          key: event.id,
          title: formatDateTime(event.received_at),
          onOpen: () => onOpen(event),
          cells: [
            <ConnectionName key="connection" connection={connection} compact />,
            <Mono key="event">
              <Truncate>{event.type}</Truncate>
            </Mono>,
            <RelativeDate key="date" value={event.received_at} />,
            event.status === "processed" ? null : (
              <EventStatus key="status" status={event.status} />
            ),
          ],
        };
      })}
    />
  );
}

function EventStatus({ status }: { status: ProviderEvent["status"] }) {
  return (
    <Status tone={status === "failed" ? "danger" : status === "pending" ? "warn" : "ok"}>
      {statuses[status]}
    </Status>
  );
}

function EventDrawer({
  id,
  initialData,
  initialDataUpdatedAt,
  connections,
  onClose,
}: {
  id: string;
  initialData: ProviderEvent | undefined;
  initialDataUpdatedAt: number;
  connections: Map<string, ActivityConnection> | undefined;
  onClose: () => void;
}) {
  const record = useOp(
    "providerEvents.get",
    { event: id },
    {
      ...(initialData && { initialData, initialDataUpdatedAt }),
      retry: false,
    },
  );
  const missing = record.error instanceof ApiError && record.error.status === 404;
  const event = missing ? undefined : record.data;
  const connection = event && connections?.get(event.connection_id);

  return (
    <Drawer
      title={event?.type || "Event"}
      onClose={onClose}
      footer={event?.status === "failed" && connection ? <ReplayEvent id={event.id} /> : null}
    >
      {event ? (
        <>
          <div className="[&>dl>div:first-child]:col-span-full [&>dl>div:nth-child(2)]:col-span-2">
            <Facts
              items={[
                ["Connection", connection?.label ?? "Unknown connection"],
                ["Type", <Mono key="type">{event.type}</Mono>],
                [
                  "Status",
                  <span key="status" aria-live="polite">
                    <EventStatus status={event.status} />
                  </span>,
                ],
                ["Attempts", event.attempts],
                ["Received", formatDateTime(event.received_at)],
                ["Processed", event.processed_at ? formatDateTime(event.processed_at) : "Not yet"],
              ]}
            />
          </div>
          {event.error ? (
            <div className="mt-5 rounded-input border border-border bg-plate p-3 wrap-anywhere">
              <p className="font-medium">
                {event.status === "failed" ? "Why it failed" : "Last error"}
              </p>
              <p className="mt-1 text-muted">{event.error}</p>
            </div>
          ) : null}
          <Section title="Details">
            <Facts
              items={[
                ["Event ID", <Mono key="event-id">{event.id}</Mono>],
                ["Connection ID", <Mono key="connection-id">{event.connection_id}</Mono>],
              ]}
            />
          </Section>
        </>
      ) : missing ? (
        <Empty
          title="This event was not found"
          action={
            <Link
              from="/events"
              to="/events"
              search={(previous) => ({ ...previous, id: undefined })}
              replace
            >
              Back to events
            </Link>
          }
        />
      ) : record.error ? (
        <LoadFailure error={record.error} retry={() => void record.refetch()} />
      ) : (
        <Skeleton label="Loading event…" />
      )}
    </Drawer>
  );
}

function ReplayEvent({ id }: { id: string }) {
  const { canWrite } = useContext(RoleContext);
  const replay = useBusyAction();
  const mutation = useOpMutation("providerEvents.replay", {
    invalidates: ["providerEvents", "matchQueue"],
  });
  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
      {!canWrite ? <p className="text-[13px] text-muted">{READ_ONLY}</p> : null}
      {replay.error ? (
        <p className="ok-error wrap-anywhere" role="alert">
          {replay.error}
        </p>
      ) : null}
      <WriteButton
        busy={replay.busy}
        busyLabel="Replaying…"
        onClick={() => void replay.run(() => mutation.mutateAsync({ event: id }))}
      >
        Replay event
      </WriteButton>
    </div>
  );
}
