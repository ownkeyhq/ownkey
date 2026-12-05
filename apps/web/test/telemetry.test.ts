import { close, flush } from "@sentry/react";
import { expect, it, vi } from "vitest";

it("sends the source of a stackless React error through the SDK without the error text", async () => {
  const envelopes: string[] = [];
  vi.stubEnv("VITE_SENTRY_DSN", "https://public@sentry.example.test/1");
  vi.stubEnv("VITE_SENTRY_ENVIRONMENT", "staging");
  vi.stubGlobal("fetch", async (_: RequestInfo | URL, init?: RequestInit) => {
    envelopes.push(String(init?.body));
    return new Response();
  });
  try {
    const { renderErrorOptions, setBuyerAccountEntry } = await import(
      "../src/account/telemetry.ts"
    );
    const privateText = "customer@example.test private-token";
    setBuyerAccountEntry({
      initialPurchase: null,
      waitingForPurchase: false,
      checkout: { reference: "fixture-checkout-reference", conversionOrigin: null },
      renewal: null,
      embedded: true,
    });
    const error = Object.assign(new Error(privateText), { stack: undefined });
    renderErrorOptions?.onUncaughtError?.(error, {});
    expect(await flush(1000)).toBe(true);

    expect(envelopes).toHaveLength(1);
    const payload = JSON.parse(envelopes[0]!.split("\n")[2]!);
    expect(payload.tags).toMatchObject({
      account_entry: "checkout_return",
      capture_source: "react_uncaught",
      stack_status: "missing",
    });
    expect(envelopes[0]).not.toMatch(
      /customer@example\.test|private-token|fixture-checkout-reference/,
    );
  } finally {
    await close(1000);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
