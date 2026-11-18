import { useCallback, useState } from "react";
import { formatDateTime } from "../../shared/format.ts";
import { type Output, op } from "../api.ts";
import { Action, Empty, LoadError, Loading, Table, useLoad } from "../ui.tsx";
import { connectionLabel } from "./Connections.tsx";

type Status = "pending" | "processed" | "failed";
type Event = Output<"providerEvents.list">["events"][number];

const pageSize = 50;
const statusClass = {
  pending: "status-muted",
  processed: "status-ok",
  failed: "status-danger",
} as const;
const statusWord = { pending: "Pending", processed: "Processed", failed: "Failed" } as const;

export function Events({ canWrite }: { canWrite: boolean }) {
  const [status, setStatus] = useState<Status | "">("");
  const [extra, setExtra] = useState<{ events: Event[]; more: boolean; busy: boolean }>({
    events: [],
    more: true,
    busy: false,
  });
  const load = useCallback(
    () =>
      Promise.all([
        op(
          "providerEvents.list",
          status === "" ? { limit: pageSize } : { status, limit: pageSize },
        ),
        op("connections.list", {}),
      ]),
    [status],
  );
  const [state, reload] = useLoad(load);

  const rows = state.kind === "ok" ? [...state.data[0].events, ...extra.events] : [];
  const more = state.kind === "ok" && state.data[0].events.length === pageSize && extra.more;
  const names =
    state.kind === "ok"
      ? new Map(state.data[1].connections.map((c) => [c.id, connectionLabel(c)]))
      : new Map();

  const showMore = () => {
    const last = rows.at(-1);
    if (last === undefined) return;
    setExtra((e) => ({ ...e, busy: true }));
    const input = { limit: pageSize, before: last.id };
    op("providerEvents.list", status === "" ? input : { ...input, status }).then(
      ({ events }) =>
        setExtra((e) => ({
          events: [...e.events, ...events],
          more: events.length === pageSize,
          busy: false,
        })),
      () => setExtra((e) => ({ ...e, busy: false })),
    );
  };

  return (
    <div className="stack page">
      <div className="spread page-head">
        <h1>Events</h1>
        <label className="field inline-field">
          <span>Status</span>
          <select
            className="input"
            value={status}
            onChange={(e) => {
              setExtra({ events: [], more: true, busy: false });
              setStatus(e.target.value as Status | "");
            }}
          >
            <option value="">All</option>
            <option value="pending">Pending</option>
            <option value="processed">Processed</option>
            <option value="failed">Failed</option>
          </select>
        </label>
      </div>
      {state.kind === "loading" && <Loading what="events" />}
      {state.kind === "error" && (
        <LoadError what="Events" message={state.message} retry={() => reload()} />
      )}
      {state.kind === "ok" &&
        (rows.length === 0 ? (
          <Empty>
            {status === ""
              ? "No provider events yet. They arrive through the connections' webhooks."
              : `No ${status} events.`}
          </Empty>
        ) : (
          <>
            <Table label="Events">
              <thead>
                <tr>
                  <th>Received</th>
                  <th>Type</th>
                  <th>Connection</th>
                  <th>Status</th>
                  <th className="num">Attempts</th>
                  <th>Error</th>
                  {canWrite && <th aria-label="Actions" />}
                </tr>
              </thead>
              <tbody>
                {rows.map((event) => (
                  <tr key={event.id}>
                    <td className="nowrap">{formatDateTime(event.received_at)}</td>
                    <td className="mono nowrap">{event.type}</td>
                    <td
                      className="truncate cell-id"
                      title={names.get(event.connection_id) ?? event.connection_id}
                    >
                      {names.get(event.connection_id) ?? event.connection_id}
                    </td>
                    <td className="nowrap">
                      <span className={`status ${statusClass[event.status]}`}>
                        {statusWord[event.status]}
                      </span>
                    </td>
                    <td className="num">{event.attempts}</td>
                    <td className="truncate cell-error error" title={event.error ?? undefined}>
                      {event.error}
                    </td>
                    {canWrite && (
                      <td className="cell-action">
                        {event.status === "failed" && (
                          <Action
                            label="Replay"
                            confirmLabel="Replay event"
                            onConfirm={() => op("providerEvents.replay", { event: event.id })}
                            onDone={() => reload(true)}
                          />
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </Table>
            {more && (
              <div>
                <button type="button" className="btn" disabled={extra.busy} onClick={showMore}>
                  {extra.busy ? "Loading…" : "Show more"}
                </button>
              </div>
            )}
          </>
        ))}
    </div>
  );
}
