import { type FormEvent, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { CopyButton } from "../../shared/CopyButton.tsx";
import { ApiError, errorText } from "../../shared/errors.ts";
import { formatDate } from "../../shared/format.ts";
import { op, session } from "../api.ts";
import { Action, Empty, LoadError, Loading, Table, useLoad } from "../ui.tsx";

const load = () => op("apiKeys.list", {});

export function ApiKeys({ email }: { email: string }) {
  const [state, reload] = useLoad(load);

  return (
    <div className="stack page">
      <h1>API keys</h1>
      <CreateKey email={email} reload={reload} />
      {state.kind === "loading" && <Loading what="API keys" />}
      {state.kind === "error" && (
        <LoadError what="API keys" message={state.message} retry={() => reload()} />
      )}
      {state.kind === "ok" &&
        (state.data.api_keys.length === 0 ? (
          <Empty>No API keys. Create a key to use the API, CLI or MCP.</Empty>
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

type Creation =
  | { kind: "form"; error?: string }
  | { kind: "creating" }
  | { kind: "created"; key: string }
  | { kind: "stale" };

function CreateKey({ email, reload }: { email: string; reload: (quiet: boolean) => void }) {
  const [creation, setCreation] = useState<Creation>({ kind: "form" });
  const request = useRef<symbol | null>(null);
  const createdHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const discard = () => {
      request.current = null;
      flushSync(() => {
        setCreation((state) =>
          state.kind === "created" || state.kind === "creating" ? { kind: "form" } : state,
        );
      });
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) reload(true);
    };
    window.addEventListener("pagehide", discard);
    window.addEventListener("pageshow", restore);
    return () => {
      request.current = null;
      window.removeEventListener("pagehide", discard);
      window.removeEventListener("pageshow", restore);
    };
  }, [reload]);

  useEffect(() => {
    if (creation.kind === "created") createdHeading.current?.focus();
  }, [creation.kind]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current !== null) return;
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name") ?? "").trim();
    if (name === "") {
      setCreation({ kind: "form", error: "Enter a key name." });
      return;
    }
    const id = Symbol();
    request.current = id;
    setCreation({ kind: "creating" });
    try {
      const scope = data.get("scope");
      const result = await op("apiKeys.create", {
        name,
        scope: scope === "admin" || scope === "proxy" ? scope : "read",
      });
      if (request.current !== id) return;
      setCreation({ kind: "created", key: result.key });
      reload(true);
    } catch (error) {
      if (request.current !== id) return;
      setCreation(
        error instanceof ApiError && error.code === "fresh_session_required"
          ? { kind: "stale" }
          : { kind: "form", error: errorText(error) },
      );
    } finally {
      if (request.current === id) request.current = null;
    }
  }

  if (creation.kind === "stale") return <RefreshSession email={email} />;
  if (creation.kind === "created") {
    return (
      <section className="panel brand-panel stack" aria-labelledby="api-key-created">
        <h2 id="api-key-created" ref={createdHeading} tabIndex={-1}>
          API key created
        </h2>
        <p>Save this key now. We store only its hash and cannot show it again.</p>
        <div className="keybox">
          <code className="mono">{creation.key}</code>
          <CopyButton value={creation.key} />
        </div>
        <div>
          <button type="button" className="btn" onClick={() => setCreation({ kind: "form" })}>
            Done
          </button>
        </div>
      </section>
    );
  }

  const creating = creation.kind === "creating";
  return (
    <section className="panel brand-panel stack" aria-labelledby="create-api-key">
      <h2 id="create-api-key">Create an API key</h2>
      <form className="stack" onSubmit={create}>
        <label className="field checkout-field">
          <span>Name</span>
          <input className="input" name="name" required maxLength={120} disabled={creating} />
        </label>
        <label className="field checkout-field">
          <span>Scope</span>
          <select className="input" name="scope" defaultValue="read" disabled={creating}>
            <option value="read">Read</option>
            <option value="admin">Admin</option>
            <option value="proxy">Proxy</option>
          </select>
        </label>
        {creation.kind === "form" && creation.error && (
          <p className="error small" role="alert">
            {creation.error}
          </p>
        )}
        <div>
          <button type="submit" className="btn btn-primary" disabled={creating}>
            {creating ? "Creating…" : "Create key"}
          </button>
        </div>
      </form>
    </section>
  );
}

function RefreshSession({ email }: { email: string }) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  async function sendLink() {
    if (state !== "idle") return;
    setState("sending");
    setError(null);
    try {
      await session.requestLink(email);
      setState("sent");
    } catch (failure) {
      setError(errorText(failure));
      setState("idle");
    }
  }

  return (
    <section className="panel brand-panel stack" aria-labelledby="key-session-heading">
      <h2 id="key-session-heading">Sign in again to create an API key</h2>
      {state === "sent" ? (
        <>
          <p role="status">Check your email for a sign-in link.</p>
          <div>
            <button type="button" className="btn btn-primary" onClick={() => location.reload()}>
              Return to key creation
            </button>
          </div>
        </>
      ) : (
        <div>
          <button
            type="button"
            className="btn btn-primary"
            disabled={state === "sending"}
            onClick={sendLink}
          >
            {state === "sending" ? "Sending…" : "Email me a sign-in link"}
          </button>
        </div>
      )}
      {error !== null && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
