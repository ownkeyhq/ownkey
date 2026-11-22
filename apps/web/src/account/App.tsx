import { takeAccountFragment } from "@ownkey/embed";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorText } from "../shared/errors.ts";
import { type Account, type AccountAccess, api } from "./api.ts";
import { CheckoutView } from "./CheckoutView.tsx";
import { type Brand, onParentMessage, type Page } from "./context.ts";
import { LicenseCard } from "./LicenseCard.tsx";
import { PurchaseView } from "./PurchaseView.tsx";

type Notice = "expired" | "ended" | "failed" | "unavailable" | null;
type Session =
  | { kind: "initial" }
  | { kind: "signedOut"; notice: Notice }
  | { kind: "checking"; wasSignedIn: boolean }
  | { kind: "exchanging" }
  | { kind: "signedIn"; access: AccountAccess; revision: number };

type Logout = "idle" | "pending" | "failed";

const notices: Record<Exclude<Notice, null>, string> = {
  expired: "This sign-in link is used or expired. Ask for a new one.",
  ended: "Your session ended. Sign in again.",
  failed: "Something went wrong while signing you in. Ask for a new sign-in link.",
  unavailable: "Your account did not respond. Reload the page to try again.",
};

export function App({ page }: { page: Page }) {
  const inlineAccount = page.parentOrigin !== null && page.purchaseUrl === null;
  const [purchase, setPurchase] = useState(page.initialPurchase);
  const [session, setSession] = useState<Session>(
    page.initialCode === null ? { kind: "initial" } : { kind: "exchanging" },
  );

  const browserOrigin = page.browserSession ? page.parentOrigin : null;
  const [logout, setLogout] = useState<Logout>("idle");
  const generation = useRef(0);
  const intent = useRef<"exchange" | "logout" | null>(null);
  const restorePending = useRef<boolean | null>(null);
  const bearer = useRef(false);
  const lastCode = useRef<string | null>(null);

  useEffect(() => {
    if (session.kind === "signedOut") bearer.current = false;
  }, [session.kind]);

  const restore = useCallback(
    (hideAccount = false) => {
      if (browserOrigin === null || intent.current !== null || bearer.current) return;
      const attempt = ++generation.current;
      setSession((current) =>
        current.kind === "initial" || (hideAccount && current.kind === "signedIn")
          ? { kind: "checking", wasSignedIn: current.kind === "signedIn" }
          : current,
      );
      api.browserStatus(browserOrigin).then(
        (sessionId) => {
          if (attempt === generation.current) {
            setLogout("idle");
            setSession((current) =>
              current.kind === "signedIn" &&
              current.access.kind === "browser" &&
              current.access.sessionId === sessionId
                ? current
                : {
                    kind: "signedIn",
                    access: { kind: "browser", parentOrigin: browserOrigin, sessionId },
                    revision: attempt,
                  },
            );
          }
        },
        (error: unknown) => {
          if (attempt !== generation.current) return;
          setLogout("idle");
          setSession((current) =>
            error instanceof ApiError && error.status === 401
              ? current.kind === "signedOut"
                ? current
                : {
                    kind: "signedOut",
                    notice:
                      current.kind === "signedIn" ||
                      (current.kind === "checking" && current.wasSignedIn)
                        ? "ended"
                        : null,
                  }
              : current.kind === "signedIn"
                ? current
                : { kind: "signedOut", notice: "unavailable" },
          );
        },
      );
    },
    [browserOrigin],
  );

  const settleIntent = useCallback(() => {
    intent.current = null;
    const reopen = restorePending.current;
    restorePending.current = null;
    if (reopen !== null) restore(reopen);
  }, [restore]);

  const exchange = useCallback(
    (code: string) => {
      if (lastCode.current === code || intent.current === "logout") return;
      lastCode.current = code;
      intent.current = "exchange";
      const attempt = ++generation.current;
      setLogout("idle");
      setSession((current) => (current.kind === "signedIn" ? current : { kind: "exchanging" }));
      const signIn = async (): Promise<AccountAccess> => {
        if (browserOrigin !== null) {
          try {
            const sessionId = await api.exchangeBrowser(browserOrigin, code);
            return { kind: "browser", parentOrigin: browserOrigin, sessionId };
          } catch (error) {
            if (
              !(
                error instanceof ApiError &&
                (error.code === "invalid_code" || error.code === "exchange_limited")
              )
            ) {
              throw error;
            }
          }
        }
        return { kind: "bearer", token: (await api.createSession(code)).token };
      };
      signIn().then(
        (access) => {
          if (attempt !== generation.current) return;
          bearer.current = access.kind === "bearer";
          setSession({ kind: "signedIn", access, revision: attempt });
          settleIntent();
        },
        (error: unknown) => {
          if (attempt !== generation.current) return;
          setSession((current) =>
            current.kind === "signedIn"
              ? current
              : {
                  kind: "signedOut",
                  notice: error instanceof ApiError && error.status === 401 ? "expired" : "failed",
                },
          );
          settleIntent();
        },
      );
    },
    [browserOrigin, settleIntent],
  );

  const started = useRef(false);
  useEffect(() => {
    if (started.current || page.initialCode === null) return;
    started.current = true;
    exchange(page.initialCode);
  }, [exchange, page.initialCode]);

  const canRestore = page.checkout === null || page.waitingForPurchase || purchase !== null;
  const browserSignedIn = session.kind === "signedIn" && session.access.kind === "browser";
  useEffect(
    () =>
      onParentMessage((message) => {
        if (message.type === "code") exchange(message.code);
        else if (message.type === "purchase") setPurchase(message.scope);
        else if (message.type === "browser-session-changed") {
          if (canRestore || browserSignedIn) {
            if (intent.current === null) restore(message.hideAccount);
            else restorePending.current = message.hideAccount || restorePending.current === true;
          }
        } else {
          generation.current++;
          intent.current = null;
          restorePending.current = null;
          bearer.current = true;
          setLogout("idle");
          setSession({
            kind: "signedIn",
            access: { kind: "bearer", token: message.token },
            revision: generation.current,
          });
        }
      }),
    [browserSignedIn, canRestore, exchange, restore],
  );

  useEffect(() => {
    if (canRestore) restore();
  }, [canRestore, restore]);

  useEffect(() => {
    if (page.embedded) return;
    const onHashChange = () => {
      const taken = takeAccountFragment(location.href);
      if (taken === null) return;
      history.replaceState(history.state, "", taken.href);
      if (taken.purchase !== null && page.purchaseUrl !== null) setPurchase(taken.purchase);
      if (taken.code !== null) exchange(taken.code);
    };
    window.addEventListener("hashchange", onHashChange);
    onHashChange();
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [exchange, page.embedded, page.purchaseUrl]);

  const access = session.kind === "signedIn" ? session.access : null;
  const revision = session.kind === "signedIn" ? session.revision : null;
  const endSession = useCallback(() => {
    if (access === null) return;
    setSession((current) =>
      current.kind === "signedIn" && current.access === access
        ? { kind: "signedOut", notice: "ended" }
        : current,
    );
  }, [access]);

  const signOut = useCallback(() => {
    if (access === null || intent.current !== null) return;
    const attempt = ++generation.current;
    if (access.kind === "bearer") {
      bearer.current = false;
      setSession({ kind: "signedOut", notice: null });
      return;
    }
    intent.current = "logout";
    setLogout("pending");
    api.logoutBrowser(access.parentOrigin, access.sessionId).then(
      () => {
        if (attempt !== generation.current) return;
        setLogout("idle");
        setSession({ kind: "signedOut", notice: null });
        settleIntent();
      },
      (error: unknown) => {
        if (attempt !== generation.current) return;
        if (error instanceof ApiError && error.code === "session_changed") {
          restorePending.current = true;
          setLogout("idle");
        } else {
          setLogout("failed");
        }
        settleIntent();
      },
    );
  }, [access, settleIntent]);

  if (page.purchaseUrl !== null && (purchase !== null || page.waitingForPurchase)) {
    const purchaseUrl = page.purchaseUrl;
    return (
      <main className="account">
        <header className="account-header">
          <BrandMark brand={page.brand} />
          <div className="row buyer-links">
            {page.accountUrl !== null && (
              <a href={page.accountUrl} target="_top">
                All purchases
              </a>
            )}
            {access !== null && <SignOutButton logout={logout} onSignOut={signOut} />}
          </div>
        </header>
        {logout === "failed" && <SignOutError />}
        {purchase === null || session.kind === "checking" ? (
          <p className="muted" role="status">
            {session.kind === "checking" ? "Checking your session…" : "Loading your purchase…"}
          </p>
        ) : (
          <PurchaseView
            key={JSON.stringify([revision, purchase])}
            brand={page.brand.id}
            scope={purchase}
            access={access}
            endSession={endSession}
            signIn={(reference, secondary) =>
              session.kind === "exchanging" ? (
                <p className="muted" aria-live="polite">
                  Signing you in…
                </p>
              ) : (
                <SignInForm
                  page={page}
                  notice={session.kind === "signedOut" ? session.notice : null}
                  purchaseReturn={`${purchaseUrl}#${new URLSearchParams({ ownkey_purchase: reference })}`}
                  secondary={secondary}
                />
              )
            }
          />
        )}
      </main>
    );
  }

  if (page.checkout !== null && (page.checkout.reference !== null || session.kind === "initial")) {
    return (
      <main className="account">
        <header className="account-header">
          <BrandMark brand={page.brand} />
        </header>
        <CheckoutView
          brand={page.brand.id}
          reference={page.checkout.reference}
          accountUrl={page.accountUrl}
          supportUrl={page.supportUrl}
        />
      </main>
    );
  }

  return (
    <main className={inlineAccount ? "account inline-account" : "account"}>
      {session.kind === "signedIn" ? (
        <SignedIn
          page={page}
          access={session.access}
          logout={logout}
          onSignOut={signOut}
          onSessionEnd={endSession}
          showBrand={!inlineAccount}
        />
      ) : (
        <>
          {!inlineAccount && (
            <header className="account-header">
              <BrandMark brand={page.brand} />
            </header>
          )}
          {session.kind === "exchanging" || session.kind === "checking" ? (
            <p className="muted" aria-live="polite">
              {session.kind === "checking" ? "Checking your session…" : "Signing you in…"}
            </p>
          ) : (
            <SignInForm page={page} notice={session.kind === "signedOut" ? session.notice : null} />
          )}
        </>
      )}
    </main>
  );
}

function BrandMark({ brand }: { brand: Brand }) {
  const [broken, setBroken] = useState(false);
  if (brand.logoUrl !== null && !broken) {
    return (
      <img
        className="brand-logo"
        src={brand.logoUrl}
        alt={brand.name}
        onError={() => setBroken(true)}
      />
    );
  }
  return <span className="brand-name wrap">{brand.name}</span>;
}

function SignInForm({
  page,
  notice,
  purchaseReturn,
  secondary = false,
}: {
  page: Page;
  notice: Notice;
  purchaseReturn?: string;
  secondary?: boolean;
}) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent" | "resending" | "resent">("idle");
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);

  const send = (resend: boolean) => {
    if (sending.current) return;
    sending.current = true;
    setState(resend ? "resending" : "sending");
    setError(null);
    const input: { brand: string; email: string; return_url?: string } = {
      brand: page.brand.id,
      email: email.trim(),
    };
    if (purchaseReturn !== undefined) input.return_url = purchaseReturn;
    else if ((page.embedded || page.licenseId !== null) && page.returnUrl !== null)
      input.return_url = page.returnUrl;
    api.requestSignIn(input, page.browserSession ? page.parentOrigin : null).then(
      () => {
        sending.current = false;
        setState(resend ? "resent" : "sent");
      },
      (failure: unknown) => {
        sending.current = false;
        setState(state);
        setError(errorText(failure));
      },
    );
  };

  if (state === "sent" || state === "resending" || state === "resent") {
    return (
      <section className="stack sign-in-confirmation" aria-live="polite">
        <h1>Check your email</h1>
        <p className="wrap">
          If {email.trim()} has a license, {state === "resent" ? "another" : "a"} sign-in link is on
          its way. It works once, for 15 minutes.
        </p>
        {error !== null && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="row buyer-links">
          <button
            type="button"
            className="btn"
            aria-disabled={state === "resending"}
            onClick={() => send(true)}
          >
            {state === "resending" ? "Sending…" : "Resend sign-in link"}
          </button>
          <button
            type="button"
            className="btn-link"
            aria-disabled={state === "resending"}
            onClick={() => {
              if (sending.current) return;
              setError(null);
              setState("idle");
            }}
          >
            Use another email
          </button>
        </div>
      </section>
    );
  }

  return (
    <form
      className="stack sign-in"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        send(false);
      }}
    >
      {purchaseReturn === undefined ? <h1>Sign in</h1> : <h2>Sign in with your purchase email</h2>}
      {notice !== null && (
        <p className="notice" role="status">
          {notices[notice]}
        </p>
      )}
      <label className="field">
        <span>Email</span>
        <input
          className="input"
          type="email"
          name="email"
          autoComplete="email"
          required
          disabled={state === "sending"}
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
        <button
          type="submit"
          className={secondary ? "btn" : "btn btn-primary"}
          disabled={state === "sending"}
        >
          {state === "sending" ? "Sending…" : "Email me a sign-in link"}
        </button>
      </div>
    </form>
  );
}

type Load =
  | { kind: "loading" }
  | { kind: "ok"; account: Account }
  | { kind: "error"; message: string };

function SignedIn({
  page,
  access,
  logout,
  onSignOut,
  onSessionEnd,
  showBrand,
}: {
  page: Page;
  access: AccountAccess;
  logout: Logout;
  onSignOut: () => void;
  onSessionEnd: () => void;
  showBrand: boolean;
}) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });

  const fail = useCallback(
    (error: unknown): string => {
      if (error instanceof ApiError && error.status === 401) onSessionEnd();
      return errorText(error);
    },
    [onSessionEnd],
  );

  const refresh = useCallback(
    (quiet: boolean) => {
      if (!quiet) setLoad({ kind: "loading" });
      api.get(access, page.brand.id).then(
        (account) => setLoad({ kind: "ok", account }),
        (error: unknown) => {
          fail(error);
          if (!quiet) setLoad({ kind: "error", message: errorText(error, "") });
        },
      );
    },
    [access, page.brand.id, fail],
  );

  useEffect(() => refresh(false), [refresh]);
  const licenseLoaded =
    load.kind === "ok" && load.account.licenses.some(({ id }) => id === page.licenseId);
  useEffect(() => {
    if (licenseLoaded) document.getElementById(`license-${page.licenseId}`)?.scrollIntoView();
  }, [licenseLoaded, page.licenseId]);

  return (
    <>
      <header className="account-header">
        {showBrand && <BrandMark brand={page.brand} />}
        <div className="row account-user">
          {load.kind === "ok" && <span className="muted wrap">{load.account.customer.email}</span>}
          <SignOutButton logout={logout} onSignOut={onSignOut} />
        </div>
      </header>
      {logout === "failed" && <SignOutError />}
      {load.kind === "loading" && (
        <p className="muted" aria-live="polite">
          Loading your licenses…
        </p>
      )}
      {load.kind === "error" && (
        <div className="stack" role="alert">
          <p className="error">Your licenses did not load. {load.message}</p>
          <div>
            <button type="button" className="btn" onClick={() => refresh(false)}>
              Try again
            </button>
          </div>
        </div>
      )}
      {load.kind === "ok" &&
        (load.account.licenses.length === 0 ? (
          <section className="stack">
            <h1>No purchases found</h1>
            <p className="muted">
              If you bought with a different email address, sign in with that address.
            </p>
            <div className="row buyer-links">
              <button
                type="button"
                className="btn"
                disabled={logout === "pending"}
                onClick={onSignOut}
              >
                Use another email
              </button>
              {page.supportUrl !== null && (
                <a href={page.supportUrl} target="_top">
                  Contact support
                </a>
              )}
            </div>
          </section>
        ) : (
          <div className="stack">
            <h1 className="visually-hidden">Licenses</h1>
            {load.account.licenses.map((license) => (
              <LicenseCard
                key={license.id}
                license={license}
                access={access}
                page={page}
                onChanged={() => refresh(true)}
                onError={fail}
              />
            ))}
          </div>
        ))}
    </>
  );
}

function SignOutButton({ logout, onSignOut }: { logout: Logout; onSignOut: () => void }) {
  return (
    <button
      type="button"
      className="btn btn-small"
      disabled={logout === "pending"}
      onClick={onSignOut}
    >
      {logout === "pending" ? "Signing out…" : "Sign out"}
    </button>
  );
}

function SignOutError() {
  return (
    <p className="error small" role="alert">
      Could not sign out. Try again.
    </p>
  );
}
