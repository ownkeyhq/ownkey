import { formatDate } from "../../shared/format.ts";
import { op } from "../api.ts";
import { Action, Empty, LoadError, Loading, Table, useLoad } from "../ui.tsx";

const load = () => op("apiKeys.list", {});

export function ApiKeys() {
  const [state, reload] = useLoad(load);

  return (
    <div className="stack page">
      <div className="spread page-head">
        <h1>API keys</h1>
        <p className="muted">
          Create a key on the server that uses it:{" "}
          <span className="mono">ownkey api-keys create</span>. A secret key is never shown in a
          browser.
        </p>
      </div>
      {state.kind === "loading" && <Loading what="API keys" />}
      {state.kind === "error" && (
        <LoadError what="API keys" message={state.message} retry={() => reload()} />
      )}
      {state.kind === "ok" &&
        (state.data.api_keys.length === 0 ? (
          <Empty>
            No API keys. Create one with ownkey api-keys create on the server that uses it.
          </Empty>
        ) : (
          <Table label="API keys">
            <thead>
              <tr>
                <th>Name</th>
                <th>Prefix</th>
                <th>Scope</th>
                <th>Last used</th>
                <th>Created</th>
                <th>State</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {state.data.api_keys.map((key) => (
                <tr key={key.id} className={key.revoked_at === null ? "" : "voided"}>
                  <td className="truncate cell-main" title={key.name}>
                    {key.name}
                  </td>
                  <td className="mono nowrap">{key.prefix}…</td>
                  <td className="capitalize">{key.scope}</td>
                  <td className="nowrap">
                    {key.last_used_at === null ? (
                      <span className="muted">Never</span>
                    ) : (
                      formatDate(key.last_used_at)
                    )}
                  </td>
                  <td className="nowrap">{formatDate(key.created_at)}</td>
                  <td className="nowrap">
                    {key.revoked_at === null ? (
                      <span className="status status-ok">Active</span>
                    ) : (
                      <span className="status status-muted">
                        Revoked {formatDate(key.revoked_at)}
                      </span>
                    )}
                  </td>
                  <td className="cell-action">
                    {key.revoked_at === null && (
                      <Action
                        label="Revoke"
                        confirmLabel="Revoke key"
                        danger
                        onConfirm={() => op("apiKeys.revoke", { api_key: key.id })}
                        onDone={() => reload(true)}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        ))}
    </div>
  );
}
