import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { errorText } from "../../../shared/errors.ts";
import { type Notification, op } from "../../api.ts";
import { Button, Empty, Page, Table, Truncate, useBusyAction } from "../../kit/index.ts";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { cn } from "../../lib/utils.ts";
import { useOpMutation } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";

const pageSize = 30;

export function Notifications() {
  const navigate = useNavigate();
  const list = useInfiniteQuery({
    queryKey: ["notifications.list", "pages"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      op("notifications.list", {
        limit: pageSize + 1,
        ...(pageParam === undefined ? {} : { before: pageParam }),
      }),
    getNextPageParam: ({ notifications }) =>
      notifications.length > pageSize ? notifications[pageSize - 1]?.id : undefined,
  });
  const rows = list.data?.pages.flatMap(({ notifications }) => notifications.slice(0, pageSize));
  const unread = list.data?.pages[0]?.unread ?? 0;
  const markRead = useOpMutation("notifications.markRead", { invalidates: ["notifications"] });
  const markAll = useBusyAction();

  function open(notification: Notification) {
    if (!notification.read_at) markRead.mutate({ notification: notification.id });
    void navigate({ href: notification.url });
  }

  return (
    <Page
      title="Notifications"
      actions={
        unread > 0 ? (
          <Button
            busy={markAll.busy}
            busyLabel="Marking…"
            onClick={() => void markAll.run(() => markRead.mutateAsync({}))}
          >
            Mark all as read
          </Button>
        ) : null
      }
    >
      {markAll.error ? (
        <p className="ok-error mb-3 wrap-anywhere" role="alert">
          {markAll.error}
        </p>
      ) : null}
      {!rows ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <Skeleton label="Loading notifications…" />
        )
      ) : rows.length === 0 ? (
        <Empty
          title="No notifications yet"
          text="New sales, renewals, refunds and subscription changes appear here."
          action={<Link to="/settings/notifications">Notification settings</Link>}
        />
      ) : (
        <>
          <Table
            chevron
            openColumn="notification"
            head={[
              { key: "notification", label: "Notification", wide: true, className: "w-full" },
              { key: "created", label: "Received", className: "text-right text-muted" },
            ]}
            rows={rows.map((notification) => ({
              key: notification.id,
              onOpen: () => open(notification),
              cells: [
                <span key="notification" className="flex w-0 min-w-full items-baseline gap-2.5">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-1.5 shrink-0 -translate-y-px rounded-full",
                      notification.read_at ? "bg-transparent" : "bg-primary",
                    )}
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className={cn(notification.read_at && "font-normal")}>
                      {notification.read_at ? null : <span className="sr-only">Unread: </span>}
                      <Truncate>{notification.title}</Truncate>
                    </span>
                    <span className="text-[13px] font-normal text-muted">
                      <Truncate>{notification.body}</Truncate>
                    </span>
                  </span>
                </span>,
                <RelativeDate key="created" value={notification.created_at} />,
              ],
            }))}
          />
          {list.hasNextPage ? (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button
                size="sm"
                busy={list.isFetchingNextPage}
                busyLabel="Loading…"
                onClick={() => void list.fetchNextPage({ cancelRefetch: false })}
              >
                Show more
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
    </Page>
  );
}
