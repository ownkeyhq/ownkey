import { close, flush } from "@sentry/react";
import { expect, it, vi } from "vitest";

it("sends the source of a stackless React error through the SDK without the error text", async () => {
  const envelopes: string[] = [];
  const frameCallbacks: FrameRequestCallback[] = [];
  const eventListeners: EventListener[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    frameCallbacks.push(callback),
  );
  vi.stubGlobal(
    "EventTarget",
    class {
      addEventListener(_type: string, callback: EventListener) {
        eventListeners.push(callback);
      }
    },
  );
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
    const stackless = () => Object.assign(new Error(privateText), { stack: undefined });
    for (let index = 0; index < 100; index++) {
      renderErrorOptions?.onCaughtError?.(stackless(), {});
    }
    renderErrorOptions?.onUncaughtError?.(stackless(), {});
    renderErrorOptions?.onUncaughtError?.(stackless(), {});
    const callback = () => () => {
      throw Object.assign(stackless(), { cause: stackless() });
    };
    requestAnimationFrame(callback());
    const target = new EventTarget();
    target.addEventListener("fixture", callback());
    expect(() => frameCallbacks[0]?.(0)).toThrow(privateText);
    expect(() => eventListeners[0]?.(new Event("fixture"))).toThrow(privateText);
    expect(await flush(1000)).toBe(true);

    expect(envelopes.map((envelope) => JSON.parse(envelope.split("\n")[2]!).tags)).toMatchObject(
      ["react_caught", "react_uncaught", "animation_callback", "event_listener"].map(
        (capture_source) => ({
          account_entry: "checkout_return",
          capture_source,
          stack_status: "missing",
        }),
      ),
    );
    expect(envelopes.join("\n")).not.toMatch(
      /customer@example\.test|private-token|fixture-checkout-reference/,
    );
  } finally {
    await close(1000);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
