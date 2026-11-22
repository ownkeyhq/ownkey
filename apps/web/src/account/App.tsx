import { takeAccountFragment } from "@ownkey/embed";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorText } from "../shared/errors.ts";
import { type Account, api } from "./api.ts";
import { CheckoutView } from "./CheckoutView.tsx";
import { type Brand, onParentMessage, type Page } from "./context.ts";
import { LicenseCard } from "./LicenseCard.tsx";
import { PurchaseView } from "./PurchaseView.tsx";

type Notice = "expired" | "ended" | "failed" | null;
type Session =
  | { kind: "initial" }
  | { kind: "signedOut"; notice: Notice }
  | { kind: "exchanging" }
  | { kind: "signedIn"; token: string };

const notices: Record<Exclude<Notice, null>, string> = {
  expired: "This sign-in link is used or expired. Ask for a new one.",
  ended: "Your session ended. Sign in again.",
  failed: "Something went wrong while signing you in. Ask for a new sign-in link.",
};

export function App({ page }: { page: Page }) {
  const inlineAccount = page.parentOrigin !== null && page.purchaseUrl === null;
  const [purchase, setPurchase] = useState(page.initialPurchase);
  const [session, setSession] = useState<Session>(
    page.initialCode === null ? { kind: "initial" } : { kind: "exchanging" },
  );

  const codeInProgress = useRef<string | null>(null);
  const exchange = useCallback((code: string) => {
    if (codeInProgress.current === code) return;
    codeInProgress.current = code;
    setSession((current) => (current.kind === "signedIn" ? current : { kind: "exchanging" }));
    api.createSession(code).then(
      (issued) => {
        if (codeInProgress.current === code) setSession({ kind: "signedIn", token: issued.token });
      },
      (error: unknown) => {
        if (codeInProgress.current !== code) return;
        setSession((current) =>
          current.kind === "signedIn"
            ? current
            : {
                kind: "signedOut",
                notice: error instanceof ApiError && error.status === 401 ? "expired" : "failed",
              },
        );
      },
    );
  }, []);

  const started = useRef(false);
  useEffect(() => {
    if (started.current || page.initialCode === null) return;
    started.current = true;
    exchange(page.initialCode);
  }, [exchange, page.initialCode]);

  useEffect(
    () =>
      onParentMessage((message) => {
        if (message.type === "code") exchange(message.code);
        else if (message.type === "purchase") setPurchase(message.scope);
        else {
          codeInProgress.current = null;
          setSession({ kind: "signedIn", token: message.token });
        }
      }),
    [exchange],
  );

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

  const signOut = useCallback((notice: Notice) => {
    codeInProgress.current = null;
    setSession({ kind: "signedOut", notice });
  }, []);
  const endSession = useCallback(() => signOut("ended"), [signOut]);

  if (page.purchaseUrl !== null && (purchase !== null || page.waitingForPurchase)) {
    const token = session.kind === "signedIn" ? session.token : null;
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
            {token !== null && (
              <button type="button" className="btn btn-small" onClick={() => signOut(null)}>
                Sign out
              </button>
            )}
          </div>
        </header>
        {purchase === null ? (
          <p className="muted" role="status">
            Loading your purchase…
          </p>
        ) : (
          <PurchaseView
            key={JSON.stringify([token, purchase])}
            brand={page.brand.id}
            scope={purchase}
            token={token}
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
          token={session.token}
          onSignOut={signOut}
          showBrand={!inlineAccount}
        />
      ) : (
        <>
          {!inlineAccount && (
            <header className="account-header">
              <BrandMark brand={page.brand} />
            </header>
          )}
          {session.kind === "exchanging" ? (
            <p className="muted" aria-live="polite">
              Signing you in…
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
    else if (page.embedded && page.returnUrl !== null) input.return_url = page.returnUrl;
    api.requestSignIn(input).then(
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
  token,
  onSignOut,
  showBrand,
}: {
  page: Page;
  token: string;
  onSignOut: (notice: Notice) => void;
  showBrand: boolean;
}) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });

  const fail = useCallback(
    (error: unknown): string => {
      if (error instanceof ApiError && error.status === 401) onSignOut("ended");
      return errorText(error);
    },
    [onSignOut],
  );

  const refresh = useCallback(
    (quiet: boolean) => {
      if (!quiet) setLoad({ kind: "loading" });
      api.get(token, page.brand.id).then(
        (account) => setLoad({ kind: "ok", account }),
        (error: unknown) => {
          fail(error);
          if (!quiet) setLoad({ kind: "error", message: errorText(error, "") });
        },
      );
    },
    [token, page.brand.id, fail],
  );

  useEffect(() => refresh(false), [refresh]);

  return (
    <>
      <header className="account-header">
        {showBrand && <BrandMark brand={page.brand} />}
        <div className="row account-user">
          {load.kind === "ok" && <span className="muted wrap">{load.account.customer.email}</span>}
          <button type="button" className="btn btn-small" onClick={() => onSignOut(null)}>
            Sign out
          </button>
        </div>
      </header>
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
              <button type="button" className="btn" onClick={() => onSignOut(null)}>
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
                token={token}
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
