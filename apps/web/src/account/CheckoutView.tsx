import { useEffect, useState } from "react";
import { api, type CheckoutState } from "./api.ts";

type State = CheckoutState | "checking" | "failed";

const content: Record<State, [string, string]> = {
  checking: ["Checking your payment.", "One moment."],
  processing: ["Payment is processing.", "Usually under a minute."],
  paid: ["Payment confirmed.", "Check your email for the download."],
  unavailable: ["We can't see this payment yet.", "It may still go through."],
  failed: ["Payment status did not load.", "Try checking again, or open your account."],
};

export function CheckoutView({
  brand,
  reference,
  conversionOrigin,
  accountUrl,
  supportUrl,
}: {
  brand: string;
  reference: string | null;
  conversionOrigin: string | null;
  accountUrl: string | null;
  supportUrl: string | null;
}) {
  const [state, setState] = useState<State>(reference === null ? "unavailable" : "checking");

  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [inFlight, setInFlight] = useState(reference !== null);
  useEffect(() => {
    if (reference === null) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = retryUntil ?? Date.now() + 30_000;

    async function check(checkout: string) {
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
          Date.now() + 2_000 < deadline
        ) {
          timer = setTimeout(() => {
            if (active && Date.now() < deadline) void check(checkout);
          }, 2_000);
        }
      } catch {
        if (active) setState("failed");
      } finally {
        if (active) setInFlight(false);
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
        <h1>
          {title} <span className="muted">{detail}</span>
        </h1>
      </div>
      <div className="row buyer-links">
        {accountUrl !== null && (
          <a href={accountUrl} target="_top">
            All purchases
          </a>
        )}
        {state !== "paid" && state !== "unavailable" && (
          <button
            type="button"
            className="btn"
            disabled={state === "checking" || inFlight}
            onClick={() => {
              setState("checking");
              setRetryUntil(Date.now() + 30_000);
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
