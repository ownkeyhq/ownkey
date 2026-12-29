import { useRouter } from "@tanstack/react-router";
import { type FormEvent, useRef, useState } from "react";
import { errorText } from "../../shared/errors.ts";
import { type LinkAccount, session } from "../api.ts";
import { Button, Field, Heading, Input, useBusyAction } from "../kit/index.ts";
import { OwnkeyLogo } from "../kit/ownkey-logo.tsx";
import { type Notice, rememberReturnPath, signupEnabled } from "./session-state.ts";

const notices = {
  expired: "This sign-in link is used or expired. Ask for a new one.",
  ended: "Your session ended. Sign in again.",
};

const layout = "mx-auto grid max-w-[392px] gap-8 px-4 pt-[min(16vh,144px)] pb-10";

export function SessionError({ message }: { message: string }) {
  return (
    <main className={layout}>
      <p className="ok-error wrap-anywhere" role="alert">
        The dashboard did not load. {message}
      </p>
      <Button className="justify-self-start" onClick={() => location.reload()}>
        Try again
      </Button>
    </main>
  );
}

/** Shown when a link opens in a browser that did not ask for it. */
export function ConfirmLink({
  account,
  signingUp,
  onAnswer,
}: {
  account: LinkAccount;
  signingUp: boolean;
  onAnswer: (confirmed: boolean) => void;
}) {
  const [answer, setAnswer] = useState<boolean | null>(null);
  function give(confirmed: boolean) {
    setAnswer(confirmed);
    onAnswer(confirmed);
  }
  return (
    <main className={layout}>
      <OwnkeyLogo />
      <section className="grid gap-4">
        <Heading title={signingUp ? "Confirm your trial" : "Confirm your sign-in"} />
        <p className="wrap-anywhere text-muted">
          {signingUp ? "This link starts a trial for " : "This link opens "}
          <strong>{account.seller_name}</strong> as <strong>{account.email}</strong>. Continue only
          if you asked for it.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            busy={answer === true}
            busyLabel={signingUp ? "Starting trial…" : "Signing in…"}
            disabled={answer !== null}
            onClick={() => give(true)}
          >
            {signingUp ? "Start trial" : "Sign in"}
          </Button>
          <Button disabled={answer !== null} onClick={() => give(false)}>
            Cancel
          </Button>
        </div>
      </section>
    </main>
  );
}

export function SignIn({ notice, signingUp }: { notice: Notice; signingUp: boolean }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [sellerName, setSellerName] = useState("");
  const [sent, setSent] = useState(false);
  const { busy, run, error } = useBusyAction();
  const verification = useRef<HTMLDivElement>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      try {
        if (signingUp)
          await session.requestSignupLink(email.trim(), sellerName.trim(), verification.current);
        else {
          const current = router.state.location;
          const [, params, match] = router.getMatchedRoutes(current.pathname);
          const known = match && match.path !== "/" && params["**"] === undefined;
          rememberReturnPath(known ? current.pathname + current.searchStr : null);
          await session.requestLink(email.trim(), verification.current);
        }
      } catch (failure) {
        throw new Error(errorText(failure));
      }
      setSent(true);
    });
  }

  return (
    <main className={layout}>
      <OwnkeyLogo />
      {sent ? (
        <section className="grid gap-4" aria-live="polite">
          <Heading title="Check your email" />
          <p className="wrap-anywhere text-muted">
            {signingUp
              ? `If ${email.trim()} can start a trial, a confirmation link is on its way. It works once, for 15 minutes.`
              : `If ${email.trim()} has a dashboard account, a sign-in link is on its way. It works once, for one hour.`}
          </p>
          <button
            type="button"
            className="cursor-pointer justify-self-start text-muted underline underline-offset-4 hover:text-fg"
            onClick={() => setSent(false)}
          >
            Use another email
          </button>
        </section>
      ) : (
        <form className="grid gap-4" onSubmit={submit}>
          <Heading title={signingUp ? "Start your Ownkey trial" : "Sign in"} />
          {signingUp && <p className="text-muted">14 days free. No card required.</p>}
          {notice !== null && (
            <p className="rounded-input border border-border bg-subtle px-3 py-2" role="status">
              {signingUp && notice === "expired"
                ? "This signup link is invalid or expired. Request a new one."
                : notices[notice]}
            </p>
          )}
          {signingUp && (
            <Field label="Business name">
              {(props) => (
                <Input
                  {...props}
                  name="seller_name"
                  autoComplete="organization"
                  required
                  disabled={busy}
                  maxLength={120}
                  value={sellerName}
                  onChange={(event) => setSellerName(event.target.value)}
                />
              )}
            </Field>
          )}
          <Field label="Email" error={error}>
            {(props) => (
              <Input
                {...props}
                type="email"
                name="email"
                autoComplete="email"
                required
                disabled={busy}
                maxLength={254}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            )}
          </Field>
          <div hidden ref={verification} />
          <Button
            type="submit"
            variant="primary"
            busy={busy}
            busyLabel="Sending…"
            className="justify-self-start"
          >
            {signingUp ? "Email me a signup link" : "Email me a sign-in link"}
          </Button>
        </form>
      )}
      {signupEnabled && (
        <p className="ok-text-links text-muted">
          {signingUp ? <a href="/">Sign in</a> : <a href="/signup">Start a free trial</a>}
        </p>
      )}
    </main>
  );
}
