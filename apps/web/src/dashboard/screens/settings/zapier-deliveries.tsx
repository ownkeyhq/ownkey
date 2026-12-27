import { RefreshIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useRef } from "react";
import { formatDateTime } from "../../../shared/format.ts";
import type { DashboardOutput, Output } from "../../api.ts";
import {
  Button,
  Confirm,
  CopyButton,
  count,
  Empty,
  ListPages,
  Mono,
  Section,
  Status,
  Table,
  WriteButton,
} from "../../kit/index.ts";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { listQuery, useList, useOpMutation } from "../../query.ts";

type Delivery = DashboardOutput<"automation.history">["items"][number];

const deliveries = listQuery({
  name: "automation.history",
  key: ["automation.history", "pages"],
  filters: {},
  input: (cursor: string | undefined) => (cursor ? { cursor } : {}),
  next: ({ next }) => next ?? undefined,
});

export function ZapierDeliveries({ keys }: { keys: Output<"apiKeys.list">["api_keys"] }) {
  const history = useList(deliveries);
  const items = history.data?.pages.flatMap((page) => page.items);
  const byId = new Map(keys.map((key) => [key.id, key]));

  return (
    <Section title="Zapier deliveries" aside="All brands">
      {history.error && !history.isFetchNextPageError ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="ok-error" role="alert">
            Couldn’t load deliveries.
          </p>
          <Button size="sm" onClick={() => void history.refetch()}>
            Try again
          </Button>
        </div>
      ) : !items ? (
        <Skeleton label="Loading Zapier deliveries…" />
      ) : !items.length ? (
        <Empty
          title="No deliveries yet"
          text="Turn on a Zap with an Ownkey trigger to see new events here."
        />
      ) : (
        // Keep the shared pagination error, but never show a provider response in it.
        <ListPages list={{ ...history, error: null }} more="Show more" size="sm">
          <Table
            head={[
              { key: "event", label: "Event", wide: true, className: "w-full max-[760px]:pr-2" },
              { key: "key", label: "Key prefix", className: "min-w-[140px] max-[900px]:hidden" },
              {
                key: "updated",
                label: "Updated",
                className: "min-w-[142px] text-right text-muted tabular-nums max-[760px]:min-w-0",
              },
            ]}
            rows={items.map((delivery) => {
              const key = byId.get(delivery.api_key_id);
              const prefix = key ? `${key.prefix}…` : "Unknown key";
              const event = /^[a-z]+\.[a-z]+$/.test(delivery.event)
                ? delivery.event
                : "Unknown event";
              return {
                key: delivery.id,
                cells: [
                  <div key="event" className="grid gap-1 wrap-anywhere">
                    <div className="-my-1 flex flex-wrap items-center gap-x-1">
                      <Mono>{event}</Mono>
                      <CopyButton icon label="Copy event ID" value={delivery.event_id} />
                    </div>
                    <div
                      role="status"
                      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted"
                    >
                      <DeliveryStatus status={delivery.status} />
                      <span>{count(delivery.attempts, "attempt")}</span>
                      {delivery.next_attempt_at ? (
                        <span>Next attempt: {formatDateTime(delivery.next_attempt_at)}</span>
                      ) : null}
                    </div>
                    <span className="font-mono text-[12px] text-muted min-[900px]:hidden">
                      {prefix}
                    </span>
                  </div>,
                  <Mono key="key">{prefix}</Mono>,
                  <div key="updated" className="flex items-start justify-end gap-3">
                    {delivery.can_retry && key && !key.revoked_at ? (
                      <RetryDelivery id={delivery.id} event={event} />
                    ) : null}
                    <RelativeDate value={delivery.updated_at} />
                  </div>,
                ],
              };
            })}
          />
        </ListPages>
      )}
    </Section>
  );
}

function DeliveryStatus({ status }: Pick<Delivery, "status">) {
  switch (status) {
    case "delivered":
      return <Status tone="ok">Delivered</Status>;
    case "failed":
      return <Status tone="danger">Failed</Status>;
    case "pending":
      return <Status tone="warn">Pending</Status>;
    case "canceled":
      return <Status tone="muted">Canceled</Status>;
  }
}

function RetryDelivery({ id, event }: { id: string; event: string }) {
  const retry = useOpMutation("automation.retry", { invalidates: ["automation"] });
  const updated = useRef<HTMLElement | null>(null);
  return (
    <Confirm
      title="Retry this delivery?"
      text="Zapier may have received this event already. Retrying could run the Zap twice."
      confirm="Retry delivery"
      busyLabel="Retrying…"
      fallbackFocus={() => updated.current}
      trigger={
        <WriteButton
          size="sm"
          className="-my-[5px] text-fg max-[359px]:w-[30px] max-[359px]:px-0"
          aria-label={`Retry ${event}`}
          onClick={(click) => {
            updated.current = click.currentTarget.closest("td")?.querySelector("time") ?? null;
          }}
        >
          <HugeiconsIcon
            icon={RefreshIcon}
            size={16}
            strokeWidth={1.5}
            aria-hidden="true"
            className="min-[360px]:hidden"
          />
          <span className="max-[359px]:sr-only">Retry</span>
        </WriteButton>
      }
      onConfirm={async () => {
        try {
          await retry.mutateAsync({ delivery_id: id });
        } catch {
          throw new Error("Couldn’t confirm the retry. Check Zap history before trying again.");
        }
      }}
    />
  );
}
