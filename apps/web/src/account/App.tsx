import { takeAccountFragment } from "@ownkey/embed";
import { ArrowLeft, ArrowRight, ChevronDown, ChevronRight } from "lucide-react";
import { type FormEvent, type MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import { Avatar } from "../shared/Avatar.tsx";
import { BusySwap } from "../shared/BusySwap.tsx";
import { ApiError, errorText } from "../shared/errors.ts";
import { Menu } from "../shared/Menu.tsx";
import { type Account, type AccountAccess, api } from "./api.ts";
import { CheckoutView, celebratePayment } from "./CheckoutView.tsx";
import { type Brand, onParentMessage, type Page, pageLicenseEvent } from "./context.ts";
import { DeviceApproval } from "./DeviceApproval.tsx";
import { LicensePage } from "./LicensePage.tsx";
import { activationUsage, licenseState, usageText } from "./license-state.ts";
import { ProductLogo } from "./ProductLogo.tsx";
import { PurchaseView } from "./PurchaseView.tsx";
import { useRenewalConfirm } from "./renewal-confirm.ts";
import { reportSignInFailure } from "./sign-in-diagnostics.ts";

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
  const inlineAccount = page.embedded;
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
      let storefrontFailure: ApiError | null = null;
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
            storefrontFailure = error;
          }
        }
        return { kind: "bearer", token: await api.createSession(code) };
      };
      signIn().then(
        (access) => {
          if (attempt !== generation.current) return;
          bearer.current = access.kind === "bearer";
          setSession({ kind: "signedIn", access, revision: attempt });
          settleIntent();
        },
        (error: unknown) => {
          const emptyCode = code === "";
          if (storefrontFailure !== null) {
            void reportSignInFailure("storefront", emptyCode, storefrontFailure).catch(() => {});
          }
          const transport =
            browserOrigin !== null && storefrontFailure === null ? "storefront" : "bearer";
          void reportSignInFailure(transport, emptyCode, error).catch(() => {});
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

  const openAccount = page.checkout?.reference === null && page.accountUrl !== null;
  useEffect(() => {
    if (openAccount && page.parentOrigin !== null) {
      window.parent.postMessage(
        { type: "ownkey:open-account", url: page.accountUrl },
        page.parentOrigin,
      );
    }
  }, [openAccount, page.accountUrl, page.parentOrigin]);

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
        } else if (message.type === "session") {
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
      <main className={`account${inlineAccount ? " inline-account" : ""}`}>
        <header className="row account-header">
          {!inlineAccount && <BrandMark brand={page.brand} />}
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
          <AccountLoading
            label={
              session.kind === "checking" ? "Checking your session…" : "Loading your purchase…"
            }
          />
        ) : (
          <PurchaseView
            key={JSON.stringify([revision, purchase])}
            brand={page.brand.id}
            scope={purchase}
            access={access}
            endSession={endSession}
            accountUrl={page.accountUrl}
            signIn={(reference) =>
              session.kind === "exchanging" ? (
                <p className="muted" aria-live="polite" data-pending>
                  Signing you in…
                </p>
              ) : (
                <SignInForm
                  page={page}
                  notice={session.kind === "signedOut" ? session.notice : null}
                  purchaseReturn={`${purchaseUrl}#${new URLSearchParams({ ownkey_purchase: reference })}`}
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
      <main className={`account narrow${inlineAccount ? " inline-account" : ""}`}>
        {!inlineAccount && (
          <header className="row account-header">
            <BrandMark brand={page.brand} />
          </header>
        )}
        <CheckoutView
          brand={page.brand.id}
          reference={page.checkout.reference}
          openingAccount={openAccount}
          conversionOrigin={page.checkout.conversionOrigin}
          parentOrigin={page.parentOrigin}
          accountUrl={page.accountUrl}
          supportUrl={page.supportUrl}
        />
      </main>
    );
  }

  if (page.deviceReturn !== null && access?.kind === "bearer") {
    return (
      <main className="account narrow">
        <header className="row account-header">
          <BrandMark brand={page.brand} />
          <SignOutButton logout={logout} onSignOut={signOut} />
        </header>
        <DeviceApproval
          key={revision}
          brand={page.brand.id}
          token={access.token}
          onSessionEnd={endSession}
        />
      </main>
    );
  }

  return (
    <main
      className={`account${inlineAccount ? " inline-account" : ""}${session.kind === "signedIn" || session.kind === "exchanging" ? "" : " narrow"}`}
    >
      {session.kind === "signedIn" ? (
        <SignedIn
          key={revision}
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
            <header className="row account-header">
              <BrandMark brand={page.brand} />
            </header>
          )}
          {session.kind === "exchanging" || session.kind === "checking" ? (
            <AccountLoading
              label={session.kind === "checking" ? "Checking your session…" : "Signing you in…"}
            />
          ) : (
            <SignInForm page={page} notice={session.kind === "signedOut" ? session.notice : null} />
          )}
        </>
      )}
    </main>
  );
}

function AccountLoading({ label }: { label: string }) {
  return (
    <div className="account-skeleton" role="status" data-pending>
      <span className="visually-hidden">{label}</span>
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span aria-hidden="true" />
    </div>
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
}: {
  page: Page;
  notice: Notice;
  purchaseReturn?: string;
}) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent" | "resending" | "resent">("idle");
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);
  const verification = useRef<HTMLDivElement>(null);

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
    else if (page.deviceReturn !== null) input.return_url = page.deviceReturn;
    else if (page.embedded && page.returnUrl !== null) input.return_url = page.returnUrl;
    else if (!page.embedded && new URLSearchParams(location.search).has("license")) {
      const target = location.href;
      if (target.length <= 1000) input.return_url = target;
    }
    api
      .requestSignIn(input, page.browserSession ? page.parentOrigin : null, verification.current)
      .then(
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
        <h1>Check your email.</h1>
        <p className="wrap">
          If {email.trim()} has a license, {state === "resent" ? "another" : "a"} sign-in link is on
          its way. It works once, for one hour.
        </p>
        <div hidden ref={verification} />
        {error !== null && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <details className="sign-in-help">
          <summary>
            Can’t find the email?
            <ChevronDown size={15} aria-hidden="true" className="disclosure-chevron" />
          </summary>
          <p className="muted small">Give it a moment to arrive and check your spam folder.</p>
          <div className="row buyer-links">
            <button
              type="button"
              className="btn"
              aria-disabled={state === "resending"}
              aria-busy={state === "resending" || undefined}
              onClick={() => send(true)}
            >
              <BusySwap busy={state === "resending"} label="Sending…">
                Send again
              </BusySwap>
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
        </details>
      </section>
    );
  }

  const inline = purchaseReturn !== undefined;
  const input = (
    <input
      className="input"
      type="email"
      name="email"
      aria-label="Email"
      placeholder="Email"
      autoComplete="email"
      required
      disabled={state === "sending"}
      maxLength={254}
      value={email}
      onChange={(event) => setEmail(event.target.value)}
    />
  );
  const sendingNow = state === "sending";

  return (
    <form
      className={`stack sign-in${inline ? " inline-sign-in" : ""}`}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        send(false);
      }}
    >
      {!inline && (
        <h1>
          Sign in.{" "}
          <span className="muted">
            {page.deviceReturn ? "Activate your device." : "Your purchases and downloads."}
          </span>
        </h1>
      )}
      {notice !== null && (
        <p className="notice" role="status">
          {notices[notice]}
        </p>
      )}
      {inline ? (
        <div className="keybox">
          {input}
          <button
            type="submit"
            className="icon-button btn-primary"
            disabled={sendingNow}
            aria-label={sendingNow ? "Sending…" : "Email me a sign-in link"}
          >
            <BusySwap busy={sendingNow} label={null}>
              <ArrowRight size={16} strokeWidth={1.75} aria-hidden="true" />
            </BusySwap>
          </button>
        </div>
      ) : (
        <>
          {input}
          <button
            type="submit"
            className="btn btn-primary btn-large"
            disabled={sendingNow}
            aria-busy={sendingNow || undefined}
          >
            <BusySwap busy={sendingNow} label="Sending…">
              Email me a sign-in link
            </BusySwap>
          </button>
          <p className="small muted sign-in-hint">
            No password. The link works once, for one hour.
          </p>
        </>
      )}
      <div hidden ref={verification} />
      {error !== null && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

type Load =
  { kind: "loading" } | { kind: "ok"; account: Account } | { kind: "error"; message: string };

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
  const [selected, setSelected] = useState(() =>
    new URLSearchParams(location.search).get("license"),
  );
  const activationRefresh = useRef(0);

  const fail = useCallback(
    (error: unknown): string => {
      if (error instanceof ApiError && error.status === 401) onSessionEnd();
      return errorText(error);
    },
    [onSessionEnd],
  );

  const loading = load.kind === "loading";
  useEffect(() => {
    if (!loading) return;
    let current = true;
    void api.get(access, page.brand.id).then(
      (account) => {
        if (current) setLoad({ kind: "ok", account });
      },
      (error: unknown) => {
        if (!current) return;
        fail(error);
        setLoad({ kind: "error", message: errorText(error, "") });
      },
    );
    return () => {
      current = false;
    };
  }, [access, loading, page.brand.id, fail]);

  useEffect(() => {
    const restoreLicense = () => setSelected(new URLSearchParams(location.search).get("license"));
    window.addEventListener("popstate", restoreLicense);
    window.addEventListener(pageLicenseEvent, restoreLicense);
    return () => {
      window.removeEventListener("popstate", restoreLicense);
      window.removeEventListener(pageLicenseEvent, restoreLicense);
    };
  }, []);

  const reloadAccount = useCallback(async () => {
    const revision = ++activationRefresh.current;
    const account = await api.get(access, page.brand.id).catch((error: unknown) => {
      fail(error);
      throw error;
    });
    if (revision === activationRefresh.current) setLoad({ kind: "ok", account });
  }, [access, page.brand.id, fail]);
  const renewal = useRenewalConfirm(page, load.kind === "ok", reloadAccount);
  const celebrated = useRef(false);
  const celebrateRenewal = useCallback(() => {
    if (celebrated.current) return;
    celebrated.current = true;
    celebratePayment(page.parentOrigin);
  }, [page.parentOrigin]);

  function licenseHref(id: string | null) {
    const url = new URL(location.href);
    url.searchParams.delete("checkout");
    if (id === null) url.searchParams.delete("license");
    else url.searchParams.set("license", id);
    return url.href;
  }

  function navigate(event: MouseEvent<HTMLAnchorElement>, id: string | null) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    if (page.navigation && page.parentOrigin !== null) {
      history.replaceState(history.state, "", licenseHref(id));
      window.parent.postMessage({ type: "ownkey:navigate", license: id }, page.parentOrigin);
    } else history.pushState(history.state, "", licenseHref(id));
    setSelected(id);
    window.scrollTo(0, 0);
  }

  function removeActivation(id: string) {
    const revision = ++activationRefresh.current;
    setLoad((current) =>
      current.kind !== "ok"
        ? current
        : {
            kind: "ok",
            account: {
              ...current.account,
              licenses: current.account.licenses.map((license) => ({
                ...license,
                sites: license.sites.filter((site) => site.id !== id),
                devices: license.devices.filter((device) => device.id !== id),
              })),
            },
          },
    );
    void api.get(access, page.brand.id).then(
      (account) => {
        if (revision === activationRefresh.current) setLoad({ kind: "ok", account });
      },
      (error: unknown) => {
        if (revision === activationRefresh.current) fail(error);
      },
    );
  }

  const account = load.kind === "ok" ? load.account : null;
  const customer = account?.customer;
  const licenses = account?.licenses ?? [];
  const single = licenses.length === 1;
  const license = single ? licenses[0] : licenses.find((item) => item.id === selected);
  const avatar = customer && (
    <div className="account-popover">
      <Menu role="dialog" label="Your account" trigger={<Avatar {...customer} size={26} />}>
        <div className="section-stack">
          <div className="account-identity">
            <Avatar {...customer} size={30} />
            <div className="wrap">
              {customer.name && <p>{customer.name}</p>}
              <p className={customer.name ? "small muted" : undefined}>{customer.email}</p>
            </div>
          </div>
          <p className="small muted">
            {licenses.length} {single ? "purchase" : "purchases"} with this email
          </p>
          <div className="account-actions">
            <SignOutButton logout={logout} onSignOut={onSignOut} />
            {logout === "failed" && <SignOutError />}
          </div>
        </div>
      </Menu>
    </div>
  );

  const titleAside = showBrand ? null : avatar;

  return (
    <>
      {(showBrand || load.kind === "error") && (
        <header className="row account-header">
          {showBrand && <BrandMark brand={page.brand} />}
          {load.kind === "error" && <SignOutButton logout={logout} onSignOut={onSignOut} />}
          {showBrand && avatar}
        </header>
      )}
      {logout === "failed" && account === null && <SignOutError />}
      {load.kind === "loading" && <AccountLoading label="Loading your licenses…" />}
      {load.kind === "error" && (
        <section className="stack">
          <h1>
            Your purchases did not load. <span className="muted">Nothing is lost.</span>
          </h1>
          {load.message && (
            <p className="error small" role="alert">
              {load.message}
            </p>
          )}
          <div>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setLoad({ kind: "loading" });
              }}
            >
              Try again
            </button>
          </div>
        </section>
      )}
      {account !== null &&
        (licenses.length === 0 ? (
          <section className="stack">
            <div className="spread title-row">
              <h1>
                No purchases. <span className="muted">Not with this email.</span>
              </h1>
              {titleAside}
            </div>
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
        ) : license ? (
          <LicensePage
            key={license.id}
            license={license}
            access={access}
            page={page}
            titleAside={titleAside}
            renewal={page.renewal?.license === license.id ? renewal : null}
            back={
              single ? null : (
                <a
                  className="row back-link"
                  href={licenseHref(null)}
                  onClick={(event) => navigate(event, null)}
                >
                  <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" /> All purchases
                </a>
              )
            }
            onActivationRemoved={removeActivation}
            onRenewed={celebrateRenewal}
            onError={fail}
          />
        ) : (
          <section className="account-view">
            <div className="spread title-row">
              <h1>Purchases.</h1>
              {titleAside}
            </div>
            <ul className="list-card">
              {licenses.map((item) => {
                const { status, term } = licenseState(item);
                const { paidSites, devices } = activationUsage(item);
                const noun = devices > 0 ? (paidSites > 0 ? "paid activation" : "device") : "site";
                return (
                  <li className="list-row" key={item.id}>
                    <a
                      className="list-link"
                      href={licenseHref(item.id)}
                      onClick={(event) => navigate(event, item.id)}
                    >
                      <span className="product-identity">
                        <ProductLogo url={item.product.logo_url} />
                        <span>
                          <span className="purchase-item-title">{item.product.name}</span>
                          <span className="muted small purchase-item-term">
                            {item.plan.name} · {term}
                          </span>
                        </span>
                      </span>
                      <span className="muted small purchase-item-meta">
                        {status && (
                          <span className={`status status-${status.tone}`}>{status.label}</span>
                        )}
                        {usageText(
                          paidSites + devices,
                          item.activation_limit,
                          noun,
                          item.bundle_downloads !== null,
                        )}
                      </span>
                      <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
                    </a>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
    </>
  );
}

function SignOutButton({ logout, onSignOut }: { logout: Logout; onSignOut: () => void }) {
  return (
    <button
      type="button"
      className="btn btn-small btn-soft"
      disabled={logout === "pending"}
      aria-busy={logout === "pending" || undefined}
      onClick={onSignOut}
    >
      <BusySwap busy={logout === "pending"} label="Signing out…">
        Sign out
      </BusySwap>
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
