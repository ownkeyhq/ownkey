import { useState } from "react";
import { errorText } from "../../shared/errors.ts";
import { type Output, op } from "../api.ts";
import { InclusivePriceWarning } from "../InclusivePriceWarning.tsx";
import { Action, Empty, LoadError, Loading, Table, useLoad } from "../ui.tsx";

type Brand = Output<"brands.list">["brands"][number];
type Connection = Output<"connections.list">["connections"][number];

const load = () =>
  Promise.all([
    op("brands.list", {}),
    op("connections.list", {}),
    op("connections.listPriceWarnings", {}),
  ]);

function providerName(provider: string) {
  switch (provider) {
    case "lemonsqueezy":
      return "Lemon Squeezy";
    case "polar":
      return "Polar";
    case "paddle_classic":
      return "Paddle Classic";
    default:
      return provider;
  }
}

export function connectionLabel(connection: Connection): string {
  const provider = providerName(connection.provider);
  return `${provider} · ${connection.mode}${connection.external_store_id === null ? "" : ` · ${connection.external_store_id}`}`;
}

export function Connections({ canWrite }: { canWrite: boolean }) {
  const [state, reload] = useLoad(load);
  return (
    <div className="stack page">
      <h1>Connections</h1>
      {state.kind === "loading" && <Loading what="connections" />}
      {state.kind === "error" && (
        <LoadError what="Connections" message={state.message} retry={() => reload()} />
      )}
      {state.kind === "ok" &&
        (state.data[0].brands.length === 0 ? (
          <Empty>No brands yet. Create one with the API, the CLI or MCP.</Empty>
        ) : (
          state.data[0].brands.map((brand) => (
            <BrandPanel
              key={brand.id}
              brand={brand}
              connections={state.data[1].connections.filter((c) => c.brand_id === brand.id)}
              warnedConnections={state.data[2].connection_ids}
              canWrite={canWrite}
              refresh={() => reload(true)}
            />
          ))
        ))}
    </div>
  );
}

function BrandPanel({
  brand,
  connections,
  warnedConnections,
  canWrite,
  refresh,
}: {
  brand: Brand;
  connections: Connection[];
  warnedConnections: string[];
  canWrite: boolean;
  refresh: () => void;
}) {
  const [checkout, setCheckout] = useState(brand.checkout_connection_id ?? "");
  const current = connections.find((c) => c.id === brand.checkout_connection_id);
  const changed = checkout !== (brand.checkout_connection_id ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <section className="panel brand-panel stack">
      <div className="spread">
        <div>
          <h2 className="wrap">{brand.name}</h2>
          <p className="mono muted">{brand.slug}</p>
        </div>
      </div>
      <div className="stack checkout">
        {canWrite ? (
          <form
            className="row"
            onSubmit={(event) => {
              event.preventDefault();
              setSaving(true);
              setError(null);
              op("brands.setCheckoutConnection", {
                brand: brand.id,
                connection_id: checkout === "" ? null : checkout,
              }).then(
                () => {
                  setSaving(false);
                  refresh();
                },
                (failure: unknown) => {
                  setSaving(false);
                  setError(errorText(failure));
                },
              );
            }}
          >
            <label className="field checkout-field">
              <span>Checkout connection</span>
              <select
                className="input"
                value={checkout}
                onChange={(e) => setCheckout(e.target.value)}
              >
                <option value="">None</option>
                {connections
                  .filter((c) => c.provider !== "paddle_classic")
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {connectionLabel(c)}
                    </option>
                  ))}
              </select>
            </label>
            {changed && (
              <div className="row field-actions">
                <button type="submit" className="btn btn-small btn-primary" disabled={saving}>
                  {saving ? "Saving…" : "Save"}
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={saving}
                  onClick={() => {
                    setCheckout(brand.checkout_connection_id ?? "");
                    setError(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            )}
          </form>
        ) : (
          <p>
            <span className="muted">Checkout connection: </span>
            {current === undefined ? "None" : connectionLabel(current)}
          </p>
        )}
        {warnedConnections.includes(canWrite ? checkout : (current?.id ?? "")) && (
          <InclusivePriceWarning />
        )}
        {error !== null && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
      </div>
      {connections.length === 0 ? (
        <Empty>No connections for this brand.</Empty>
      ) : (
        <Table label={`Connections of ${brand.name}`}>
          <thead>
            <tr>
              <th>Provider</th>
              <th>Mode</th>
              <th>State</th>
              <th>Store</th>
              <th>Webhook secret</th>
              {canWrite && <th aria-label="Actions" />}
            </tr>
          </thead>
          <tbody>
            {connections.map((connection) => (
              <ConnectionRow
                key={connection.id}
                connection={connection}
                canWrite={canWrite}
                refresh={refresh}
              />
            ))}
          </tbody>
        </Table>
      )}
    </section>
  );
}

const stateClass = { active: "status-ok", legacy: "status-warn", closed: "status-muted" } as const;

function ConnectionRow({
  connection,
  canWrite,
  refresh,
}: {
  connection: Connection;
  canWrite: boolean;
  refresh: () => void;
}) {
  const [result, setResult] = useState<Output<"connections.test"> | null>(null);
  return (
    <tr>
      <td className="nowrap">{providerName(connection.provider)}</td>
      <td className="capitalize">{connection.mode}</td>
      <td className="nowrap">
        <span className={`status ${stateClass[connection.state]}`}>
          {connection.state[0]?.toUpperCase() + connection.state.slice(1)}
        </span>
      </td>
      <td className="mono truncate cell-id" title={connection.external_store_id ?? undefined}>
        {connection.external_store_id ?? "—"}
      </td>
      <td className="nowrap">
        {connection.has_webhook_secret ? "Set" : <span className="warn">Missing</span>}
      </td>
      {canWrite && (
        <td className="cell-action">
          <div className="row">
            <Action
              label="Test"
              confirmLabel="Run test"
              onConfirm={async () =>
                setResult(await op("connections.test", { connection: connection.id }))
              }
              onDone={refresh}
            />
            {result !== null &&
              (result.ok ? (
                <span className="status status-ok wrap" title={result.store?.name}>
                  OK{result.store === null ? "" : ` · ${result.store.name}`}
                </span>
              ) : (
                <span className="status status-danger wrap">{result.error ?? "Failed"}</span>
              ))}
          </div>
        </td>
      )}
    </tr>
  );
}
