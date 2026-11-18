import { formatDateTime } from "../../shared/format.ts";
import { op } from "../api.ts";
import { Empty, LoadError, Loading, Table, useLoad } from "../ui.tsx";
import { connectionLabel } from "./Connections.tsx";

const load = () => Promise.all([op("matchQueue.list", {}), op("connections.list", {})]);

export function MatchQueue() {
  const [state, reload] = useLoad(load);
  return (
    <div className="stack page">
      <h1>Match queue</h1>
      {state.kind === "loading" && <Loading what="the match queue" />}
      {state.kind === "error" && (
        <LoadError what="The match queue" message={state.message} retry={() => reload()} />
      )}
      {state.kind === "ok" &&
        (state.data[0].items.length === 0 ? (
          <Empty>Nothing to match. Every provider subscription belongs to a license.</Empty>
        ) : (
          <Table label="Match queue">
            <thead>
              <tr>
                <th>Created</th>
                <th>Connection</th>
                <th>Subscription</th>
                <th>Reason</th>
                <th className="num">Candidates</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {state.data[0].items.map((item) => {
                const connection = state.data[1].connections.find(
                  (c) => c.id === item.connection_id,
                );
                const name =
                  connection === undefined ? item.connection_id : connectionLabel(connection);
                return (
                  <tr key={item.id}>
                    <td className="nowrap">{formatDateTime(item.created_at)}</td>
                    <td className="truncate cell-id" title={name}>
                      {name}
                    </td>
                    <td className="mono truncate cell-id" title={item.external_subscription_id}>
                      {item.external_subscription_id}
                    </td>
                    <td className="truncate cell-error" title={item.reason}>
                      {item.reason}
                    </td>
                    <td className="num">{item.candidates.length}</td>
                    <td className="nowrap">
                      {item.resolved_at === null ? (
                        <span className="status status-warn">Open</span>
                      ) : (
                        <span
                          className="status status-ok"
                          title={item.resolved_license_id ?? undefined}
                        >
                          Resolved
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        ))}
    </div>
  );
}
