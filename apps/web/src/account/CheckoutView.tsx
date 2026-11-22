import { useEffect, useState } from "react";
import { api, type CheckoutState } from "./api.ts";

type State = CheckoutState | "checking" | "failed";

const content: Record<State, { title: string; description?: string }> = {
  checking: { title: "Checking payment status…" },
  processing: {
    title: "Payment is processing",
    description: "Check again in a moment, or return to your account.",
  },
  paid: {
    title: "Payment confirmed",
    description:
      "Open your account to see your purchases. For a new purchase, check your email for a download link.",
  },
  unavailable: {
    title: "Payment status unavailable",
    description: "Open your account to find your purchases.",
  },
  failed: {
    title: "Payment status did not load",
    description: "Try checking again, or open your account.",
  },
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

  const message = content[state];
  return (
    <section className="stack">
      <div className="stack" aria-live="polite" aria-atomic="true">
        <h1>{message.title}</h1>
        {message.description && <p className="muted">{message.description}</p>}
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
            className="btn btn-link"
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
