import { useEffect, useRef, useState } from "react";
import { api, type CheckoutState } from "./api.ts";

type State = CheckoutState | "checking" | "failed" | "opening";

const content: Record<State, [string, string]> = {
  checking: ["Checking your payment.", "One moment."],
  processing: ["Payment is processing.", "Usually under a minute."],
  paid: ["Payment confirmed.", "Check your email for the download."],
  unavailable: ["We can't see this payment yet.", "It may still go through."],
  failed: ["Payment status did not load.", "Try checking again, or open your account."],
  opening: ["Your purchases are in your account.", "Open it to download and see your keys."],
};

export function CheckoutView({
  brand,
  reference,
  openingAccount,
  conversionOrigin,
  accountUrl,
  supportUrl,
}: {
  brand: string;
  reference: string | null;
  openingAccount: boolean;
  conversionOrigin: string | null;
  accountUrl: string | null;
  supportUrl: string | null;
}) {
  const [state, setState] = useState<State>(
    reference !== null ? "checking" : openingAccount ? "opening" : "unavailable",
  );

  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [inFlight, setInFlight] = useState(reference !== null);
  const checking = useRef(reference !== null);
  useEffect(() => {
    if (reference === null) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = retryUntil ?? performance.now() + 30_000;

    async function check(checkout: string) {
      checking.current = true;
      setInFlight(true);
      try {
        const result = await api.checkoutStatus(brand, checkout, conversionOrigin !== null);
        if (!active) return;
        setState(result.state);
        if (conversionOrigin !== null && result.purchaseCompleted) {
          window.parent.postMessage(
            { type: "ownkey:purchase-completed", reference: checkout },
            conversionOrigin,
          );
        } else if (
          conversionOrigin !== null &&
          result.state === "processing" &&
          performance.now() + 2_000 < deadline
        ) {
          timer = setTimeout(() => {
            if (active && !checking.current && performance.now() < deadline) void check(checkout);
          }, 2_000);
        }
      } catch {
        if (active) setState("failed");
      } finally {
        if (active) {
          checking.current = false;
          setInFlight(false);
        }
      }
    }

    void check(reference);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [brand, reference, conversionOrigin, retryUntil]);

  const [title, detail] = content[state];
  return (
    <section className="stack">
      <div className="stack" aria-live="polite" aria-atomic="true">
        {state === "checking" && retryUntil === null ? (
          <div className="checkout-skeleton" role="status">
            <span className="visually-hidden">{`${title} ${detail}`}</span>
            <span aria-hidden="true" />
            <span aria-hidden="true" />
          </div>
        ) : (
          <h1>
            {title} <span className="muted">{detail}</span>
          </h1>
        )}
      </div>
      <div className="row buyer-links">
        {accountUrl !== null && (
          <a href={accountUrl} target="_top">
            All purchases
          </a>
        )}
        {(state === "processing" || state === "failed" || retryUntil !== null) &&
          state !== "paid" &&
          state !== "unavailable" && (
            <button
              type="button"
              className="btn"
              aria-disabled={state === "checking" || inFlight}
              onClick={() => {
                if (checking.current) return;
                checking.current = true;
                setState("checking");
                setRetryUntil(performance.now() + 30_000);
              }}
            >
              Check again
            </button>
          )}
        {supportUrl !== null && (
          <a href={supportUrl} target="_top">
            Contact support
          </a>
        )}
      </div>
    </section>
  );
}
