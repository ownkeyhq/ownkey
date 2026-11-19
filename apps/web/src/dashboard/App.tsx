import { takeCode } from "@ownkey/embed";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { readConfig } from "../shared/config.ts";
import { ApiError, errorText } from "../shared/errors.ts";
import { type Me, me, onSignedOut, session } from "./api.ts";
import { ApiKeys } from "./pages/ApiKeys.tsx";
import { Connections } from "./pages/Connections.tsx";
import { CustomerCard } from "./pages/CustomerCard.tsx";
import { Customers } from "./pages/Customers.tsx";
import { Events } from "./pages/Events.tsx";
import { MatchQueue } from "./pages/MatchQueue.tsx";
import { Product, Products } from "./pages/Products.tsx";

type Notice = "expired" | "ended" | null;
type State =
  | { kind: "checking" }
  | { kind: "signedOut"; notice: Notice }
  | { kind: "signedIn"; me: Me }
  | { kind: "error"; message: string };

const notices: Record<Exclude<Notice, null>, string> = {
  expired: "This sign-in link is used or expired. Ask for a new one.",
  ended: "Your session ended. Sign in again.",
};
const signupEnabled = readConfig().signup_enabled === true;

const sections = [
  ["customers", "Customers"],
  ["products", "Products"],
  ["connections", "Connections"],
  ["events", "Events"],
  ["match-queue", "Match queue"],
  ["api-keys", "API keys"],
] as const;

export function App() {
  const [state, setState] = useState<State>({ kind: "checking" });
  const signingUp =
    signupEnabled && (location.pathname === "/signup" || location.pathname === "/signup/confirm");

  const check = useCallback(async () => {
    const taken = takeCode(location.href);
    if (taken !== null) {
      if (!signingUp) history.replaceState(history.state, "", taken.href);
      try {
        await (signingUp ? session.exchangeSignup(taken.code) : session.exchange(taken.code));
      } catch (error) {
        if (
          error instanceof ApiError &&
          (error.status === 401 || (signingUp && error.status === 400))
        ) {
          if (signingUp) history.replaceState(history.state, "", "/signup");
          setState({ kind: "signedOut", notice: "expired" });
          return;
        }
        throw error;
      }
      if (signingUp) history.replaceState(history.state, "", "/");
    }
    const user = await me();
    if (signingUp && taken === null && user !== null) history.replaceState(history.state, "", "/");
    setState(user === null ? { kind: "signedOut", notice: null } : { kind: "signedIn", me: user });
  }, [signingUp]);

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    onSignedOut(() => setState({ kind: "signedOut", notice: "ended" }));
    check().catch((error: unknown) => setState({ kind: "error", message: errorText(error) }));
  }, [check]);

  if (state.kind === "checking") return null;
  if (state.kind === "error") {
    return (
      <main className="sign-in-page">
        <p className="error" role="alert">
          The dashboard did not load. {state.message}
        </p>
        <div>
          <button type="button" className="btn" onClick={() => location.reload()}>
            Try again
          </button>
        </div>
      </main>
    );
  }
  if (state.kind === "signedOut") return <SignIn notice={state.notice} signingUp={signingUp} />;
  return (
    <Shell
      me={state.me}
      onSignOut={() => {
        session.end().finally(() => setState({ kind: "signedOut", notice: null }));
      }}
    />
  );
}

function SignIn({ notice, signingUp }: { notice: Notice; signingUp: boolean }) {
  const [email, setEmail] = useState("");
  const [sellerName, setSellerName] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (state !== "idle") return;
    setState("sending");
    setError(null);
    const request = signingUp
      ? session.requestSignupLink(email.trim(), sellerName.trim())
      : session.requestLink(email.trim());
    request.then(
      () => setState("sent"),
      (failure: unknown) => {
        setState("idle");
        setError(errorText(failure));
      },
    );
  };

  return (
    <main className="sign-in-page">
      <p className="wordmark">Ownkey</p>
      {state === "sent" ? (
        <section className="stack" aria-live="polite">
          <h1>Check your email</h1>
          <p className="wrap">
            {signingUp
              ? `If ${email.trim()} can start a trial, a confirmation link is on its way. It works once, for 15 minutes.`
              : `If ${email.trim()} has a dashboard account, a sign-in link is on its way. It works once, for 15 minutes.`}
          </p>
          <p>
            <button type="button" className="btn-link muted" onClick={() => setState("idle")}>
              Use another email
            </button>
          </p>
        </section>
      ) : (
        <form className="stack" onSubmit={submit}>
          <h1>{signingUp ? "Start your Ownkey trial" : "Sign in"}</h1>
          {signingUp && <p>14 days free. No card required.</p>}
          {notice !== null && (
            <p className="notice" role="status">
              {signingUp && notice === "expired"
                ? "This signup link is invalid or expired. Request a new one."
                : notices[notice]}
            </p>
          )}
          {signingUp && (
            <label className="field">
              <span>Business name</span>
              <input
                className="input"
                name="seller_name"
                autoComplete="organization"
                required
                maxLength={120}
                value={sellerName}
                onChange={(event) => setSellerName(event.target.value)}
              />
            </label>
          )}
          <label className="field">
            <span>Email</span>
            <input
              className="input"
              type="email"
              name="email"
              autoComplete="email"
              required
              maxLength={254}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          {error !== null && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
          <div>
            <button type="submit" className="btn btn-primary" disabled={state === "sending"}>
              {state === "sending"
                ? "Sending…"
                : signingUp
                  ? "Email me a signup link"
                  : "Email me a sign-in link"}
            </button>
          </div>
        </form>
      )}
      {signupEnabled && (
        <p>{signingUp ? <a href="/">Sign in</a> : <a href="/signup">Start a free trial</a>}</p>
      )}
    </main>
  );
}

function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const update = () => setHash(location.hash);
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return hash;
}

function Shell({ me: user, onSignOut }: { me: Me; onSignOut: () => void }) {
  const hash = useHash();
  const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?");
  const [section = "customers", id] = path.split("/").map(decodeURIComponent);
  const canWrite = user.role !== "support";
  const visible = sections.filter(([key]) => canWrite || key !== "api-keys");

  let content: ReactNode;
  if (section === "customers" && id) content = <CustomerCard id={id} canWrite={canWrite} />;
  else if (section === "products" && id) content = <Product id={id} />;
  else if (section === "products") content = <Products />;
  else if (section === "connections") content = <Connections canWrite={canWrite} />;
  else if (section === "events") content = <Events canWrite={canWrite} />;
  else if (section === "match-queue") content = <MatchQueue />;
  else if (section === "api-keys" && canWrite) content = <ApiKeys email={user.email} />;
  else content = <Customers query={new URLSearchParams(query).get("q") ?? ""} />;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="sidebar-inner">
          <p className="wordmark">Ownkey</p>
          <nav aria-label="Sections">
            <ul>
              {visible.map(([key, label]) => (
                <li key={key}>
                  <a href={`#/${key}`} aria-current={key === section ? "page" : undefined}>
                    {label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <div className="user">
            <span className="small muted truncate" title={user.email}>
              {user.email}
            </span>
            <button type="button" className="btn btn-small" onClick={onSignOut}>
              Sign out
            </button>
          </div>
        </div>
      </aside>
      <main className="content" key={hash}>
        {content}
      </main>
    </div>
  );
}
