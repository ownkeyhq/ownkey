import { useEffect, useState } from "react";
import { api } from "./api.ts";
import type { Page } from "./context.ts";

export type RenewalPhase = "confirming" | "late" | "paid";

const pollMs = 2_000;
const lateMs = 60_000;
const latePollMs = 10_000;
const stopMs = 10 * 60_000;

function dropReference() {
  const url = new URL(location.href);
  url.searchParams.delete("checkout");
  history.replaceState(history.state, "", url.href);
}

export function useRenewalConfirm(page: Page, reload: () => Promise<void>): RenewalPhase | null {
  const { renewal, embedded } = page;
  const brand = page.brand.id;
  const [phase, setPhase] = useState<RenewalPhase | null>(renewal === null ? null : "confirming");

  useEffect(() => {
    if (renewal === null) return;
    const { reference } = renewal;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = performance.now();

    function settle(next: RenewalPhase | null) {
      setPhase(next);
      if (!embedded) dropReference();
    }

    async function check() {
      const state = await api.checkoutStatus(brand, reference, false).then(
        (result) => result.state,
        () => null,
      );
      if (!active) return;
      if (state === "unavailable") return settle(null);
      if (state === "paid") {
        const reloaded = await reload().then(
          () => true,
          () => false,
        );
        if (active) settle(reloaded ? "paid" : "late");
        return;
      }
      const elapsed = performance.now() - started;
      if (elapsed >= lateMs) setPhase("late");
      if (elapsed < stopMs) timer = setTimeout(check, elapsed >= lateMs ? latePollMs : pollMs);
    }

    void check();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [brand, embedded, renewal, reload]);

  return phase;
}
