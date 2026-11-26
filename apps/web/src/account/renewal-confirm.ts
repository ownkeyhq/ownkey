import { useEffect, useState } from "react";
import { api, type CheckoutState } from "./api.ts";
import type { Page } from "./context.ts";

export type RenewalPhase = "confirming" | "late" | "paid";

const pollMs = 2_000;
const lateMs = 60_000;
const latePollMs = 10_000;
const stopMs = 10 * 60_000;

export async function confirmRenewal(
  signal: AbortSignal,
  io: {
    status: () => Promise<CheckoutState>;
    reload: () => Promise<void>;
    wait: (ms: number) => Promise<void>;
    elapsed: () => number;
    phase: (phase: RenewalPhase | null) => void;
  },
): Promise<boolean> {
  while (true) {
    const state = await io.status().catch(() => null);
    if (signal.aborted) return false;
    if (state === "unavailable") {
      io.phase(null);
      return true;
    }
    if (state === "paid") {
      const reloaded = await io.reload().then(
        () => true,
        () => false,
      );
      if (signal.aborted) return false;
      if (reloaded) {
        io.phase("paid");
        return true;
      }
    }
    const elapsed = io.elapsed();
    if (elapsed >= lateMs || state === "paid") io.phase("late");
    if (elapsed >= stopMs && state !== "paid") return false;
    await io.wait(elapsed >= lateMs ? latePollMs : pollMs);
    if (signal.aborted) return false;
  }
}

export function useRenewalConfirm(
  page: Page,
  ready: boolean,
  reload: () => Promise<void>,
): RenewalPhase | null {
  const { renewal, embedded } = page;
  const brand = page.brand.id;
  const [phase, setPhase] = useState<RenewalPhase | null>(renewal === null ? null : "confirming");

  useEffect(() => {
    if (renewal === null || !ready) return;
    const { reference } = renewal;
    const controller = new AbortController();
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    void confirmRenewal(controller.signal, {
      status: async () => (await api.checkoutStatus(brand, reference, false)).state,
      reload,
      wait: (ms) => new Promise((resolve) => (timer = setTimeout(resolve, ms))),
      elapsed: () => performance.now() - started,
      phase: setPhase,
    }).then((settled) => {
      if (!settled || embedded) return;
      const url = new URL(location.href);
      url.searchParams.delete("checkout");
      history.replaceState(history.state, "", url.href);
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [brand, embedded, ready, renewal, reload]);

  return phase;
}
