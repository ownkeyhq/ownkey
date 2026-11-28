import { celebrate, prefersReducedMotion, sideBursts, withLicense } from "@ownkey/embed";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api.ts";

type Phase = "checking" | "processing" | "late" | "paid" | "failed" | "unavailable" | "opening";
type Shown = Exclude<Phase, "checking">;

const content: Record<Shown, [string, string]> = {
  processing: ["Confirming your payment", "This usually takes under a minute."],
  late: ["Taking a little longer", "We'll email your download link when it's ready."],
  paid: ["You're all set", "We've emailed you the download link."],
  failed: ["We couldn't check your payment", "Give it a moment and try again."],
  unavailable: ["We can't find this payment yet", "It may still go through in a few minutes."],
  opening: ["Your purchases are in your account.", "Open it to find downloads and receipts."],
};

const POLL_EVERY = 2_000;
const RETRY_AFTER = 20_000;
const LATE_AFTER = 30_000;
const ARC = 0.27;
const SPIN_MS = 1_000;
const CLOSE_MS = 380;
const CHECK_AT = 340;
const CELEBRATE_AT = 640;
const easeOut = "cubic-bezier(0.23, 1, 0.32, 1)";
const easeInOut = "cubic-bezier(0.65, 0, 0.35, 1)";

export function celebratePayment(parentOrigin: string | null): void {
  if (parentOrigin !== null) window.parent.postMessage({ type: "ownkey:celebrate" }, parentOrigin);
  else celebrate(document.body, sideBursts);
}

function enter(element: Element | null, delay: number) {
  element?.animate(
    prefersReducedMotion()
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [
          { opacity: 0, transform: "translateY(4px)" },
          { opacity: 1, transform: "none" },
        ],
    { duration: 260, delay, easing: easeOut, fill: "backwards" },
  );
}

function StatusMark({ phase }: { phase: Phase }) {
  const spin = useRef<SVGGElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const spinner = useRef<Animation | null>(null);
  const spinning = phase === "checking" || phase === "processing";
  const paid = phase === "paid";

  useLayoutEffect(() => {
    const group = spin.current;
    if (!spinning || group === null || prefersReducedMotion()) return;
    spinner.current?.cancel();
    const animation = group.animate(
      [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
      { duration: SPIN_MS, iterations: Number.POSITIVE_INFINITY },
    );
    spinner.current = animation;
    return () => {
      if (spin.current === null || !spin.current.isConnected) animation.cancel();
      else animation.pause();
    };
  }, [spinning]);

  useLayoutEffect(() => {
    const root = svg.current;
    if (!paid || root === null) return;
    if (prefersReducedMotion()) {
      root.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
      return;
    }
    const fromSpinner = spinner.current?.playState === "paused";
    root
      .querySelector(".checkout-mark-arc")
      ?.animate(
        [{ strokeDasharray: fromSpinner ? `${ARC} 1` : "0 1" }, { strokeDasharray: "1 0" }],
        { duration: CLOSE_MS, easing: easeInOut, fill: "backwards" },
      );
    root
      .querySelector(".checkout-mark-check")
      ?.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], {
        duration: 280,
        delay: CHECK_AT,
        easing: easeInOut,
        fill: "backwards",
      });
  }, [paid]);

  if (phase === "opening") return null;
  return (
    <svg
      ref={svg}
      className="checkout-mark"
      viewBox="0 0 48 48"
      aria-hidden="true"
      data-phase={phase}
    >
      <circle className="checkout-mark-track" cx="24" cy="24" r="22" />
      {(spinning || paid) && (
        <g ref={spin} className="checkout-mark-spin">
          <circle
            className="checkout-mark-arc"
            cx="24"
            cy="24"
            r="22"
            pathLength={1}
            strokeDasharray={paid ? "1 0" : `${ARC} 1`}
          />
        </g>
      )}
      {paid && (
        <path
          className="checkout-mark-check"
          d="M15.5 24.5l6 6 11-12"
          pathLength={1}
          strokeDasharray="1"
        />
      )}
      {(phase === "late" || phase === "unavailable") && (
        <path className="checkout-mark-glyph" d="M24 13.5V24l6.5 4" />
      )}
      {phase === "failed" && (
        <>
          <path className="checkout-mark-glyph" d="M24 13.5v12" />
          <circle className="checkout-mark-dot" cx="24" cy="33" r="2" />
        </>
      )}
    </svg>
  );
}

export function CheckoutView({
  brand,
  reference,
  openingAccount,
  conversionOrigin,
  parentOrigin,
  accountUrl,
  supportUrl,
}: {
  brand: string;
  reference: string | null;
  openingAccount: boolean;
  conversionOrigin: string | null;
  parentOrigin: string | null;
  accountUrl: string | null;
  supportUrl: string | null;
}) {
  const [phase, setPhase] = useState<Phase>(
    reference !== null ? "checking" : openingAccount ? "opening" : "unavailable",
  );
  const [license, setLicense] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  const [retryDue, setRetryDue] = useState(false);
  const windowStart = useRef(performance.now());
  const inFlightSince = useRef<number | null>(null);
  const focusTitle = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (reference === null || round < 0) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = setTimeout(
      () => setPhase((p) => (p === "processing" || p === "checking" ? "late" : p)),
      LATE_AFTER - (performance.now() - windowStart.current),
    );
    const check = async () => {
      inFlightSince.current = performance.now();
      try {
        const result = await api.checkoutStatus(brand, reference, conversionOrigin !== null);
        if (!active) return;
        if (conversionOrigin !== null && result.purchaseCompleted) {
          window.parent.postMessage(
            { type: "ownkey:purchase-completed", reference },
            conversionOrigin,
          );
        }
        if (result.state !== "processing") {
          setLicense(result.license);
          setPhase(result.state);
        } else if (performance.now() - windowStart.current >= LATE_AFTER) setPhase("late");
        else {
          setPhase("processing");
          timer = setTimeout(check, POLL_EVERY);
        }
      } catch {
        if (active) setPhase("failed");
      } finally {
        inFlightSince.current = null;
        if (active) setBusy(false);
      }
    };
    void check();
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(late);
    };
  }, [brand, reference, conversionOrigin, round]);

  useEffect(() => {
    if (reference === null || retryDue) return;
    const timer = setTimeout(
      () => setRetryDue(true),
      RETRY_AFTER - (performance.now() - windowStart.current),
    );
    return () => clearTimeout(timer);
  }, [reference, retryDue]);

  const shown: Shown = phase === "checking" ? "processing" : phase;
  const text = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const firstShown = useRef(true);

  useLayoutEffect(() => {
    const paid = shown === "paid";
    const still = prefersReducedMotion();
    if (focusTitle.current && document.activeElement === document.body) {
      heading.current?.focus();
      focusTitle.current = false;
    }
    if (!firstShown.current || paid) enter(text.current, paid && !still ? 220 : 0);
    firstShown.current = false;
    if (actions.current?.childElementCount) enter(actions.current, paid && !still ? 320 : 0);
    if (!paid) return;
    const timer = setTimeout(() => celebratePayment(parentOrigin), CELEBRATE_AT);
    return () => clearTimeout(timer);
  }, [shown, parentOrigin]);

  const checkAgain = () => {
    const since = inFlightSince.current;
    if (busy || (since !== null && performance.now() - since < POLL_EVERY)) return;
    focusTitle.current = true;
    setBusy(true);
    windowStart.current = performance.now();
    setRound((n) => n + 1);
  };

  const [title, line] = content[shown];
  const trouble = shown === "failed" || shown === "unavailable";
  const quietRetry = (retryDue && shown === "processing") || shown === "late";
  const allPurchases = shown === "opening" && accountUrl !== null;
  const checkLabel = busy ? "Checking…" : "Check again";

  return (
    <section className="checkout-status">
      <StatusMark phase={phase} />
      <div ref={text} className="checkout-text" aria-live="polite" aria-atomic="true">
        <h1 ref={heading} tabIndex={-1}>
          {title}
        </h1>
        <p className="checkout-line">{line}</p>
      </div>
      <div ref={actions} className="checkout-actions">
        {shown === "paid" && accountUrl !== null && (
          <a className="btn btn-primary" href={withLicense(accountUrl, license)} target="_top">
            Open your account
          </a>
        )}
        {shown === "failed" && (
          <button type="button" className="btn" aria-disabled={busy} onClick={checkAgain}>
            {checkLabel}
          </button>
        )}
        {(quietRetry || allPurchases || (trouble && supportUrl !== null)) && (
          <div className="row buyer-links checkout-quiet">
            {quietRetry && (
              <button type="button" className="btn-link" aria-disabled={busy} onClick={checkAgain}>
                {checkLabel}
              </button>
            )}
            {allPurchases && (
              <a href={accountUrl} target="_top">
                All purchases
              </a>
            )}
            {trouble && supportUrl !== null && (
              <a href={supportUrl} target="_top">
                Contact support
              </a>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
