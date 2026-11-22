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
  accountUrl,
  supportUrl,
}: {
  brand: string;
  reference: string | null;
  accountUrl: string | null;
  supportUrl: string | null;
}) {
  const [state, setState] = useState<State>(reference === null ? "unavailable" : "checking");

  useEffect(() => {
    if (state !== "checking" || reference === null) return;
    let active = true;
    api.checkoutStatus(brand, reference).then(
      (result) => {
        if (active) setState(result);
      },
      () => {
        if (active) setState("failed");
      },
    );
    return () => {
      active = false;
    };
  }, [brand, reference, state]);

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
            aria-disabled={state === "checking"}
            onClick={() => setState("checking")}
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
