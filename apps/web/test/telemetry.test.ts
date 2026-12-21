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
  // Sentry also sends a client report envelope on each flush that drops events.
  const events = () =>
    envelopes.filter((envelope) => JSON.parse(envelope.split("\n")[1]!).type === "event");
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

    expect(events().map((envelope) => JSON.parse(envelope.split("\n")[2]!).tags)).toMatchObject(
      ["react_caught", "react_uncaught", "animation_callback", "event_listener"].map(
        (capture_source) => ({
          account_entry: "checkout_return",
          capture_source,
          stack_status: "missing",
        }),
      ),
    );
    const componentStack = "\n    at PrivatePanel (https://app.ownkey.dev/assets/dashboard.js:7:3)";
    for (const stack of [
      undefined,
      "TypeError: private-token\n    at render (https://app.ownkey.dev/assets/dashboard.js:12:8)",
      "TypeError: private-token\n    at render (https://example.test/private-token.js:2:1)",
    ]) {
      renderErrorOptions?.onCaughtError?.(Object.assign(new TypeError(privateText), { stack }), {
        componentStack,
      });
    }
    expect(await flush(1000)).toBe(true);
    const reports = events()
      .slice(4)
      .map((envelope) => JSON.parse(envelope.split("\n")[2]!));
    expect(reports.map((report) => report.tags)).toMatchObject(
      ["missing", "first_party", "filtered"].map((exception_stack_status) => ({
        stack_status: "first_party",
        exception_stack_status,
      })),
    );
    renderErrorOptions?.onUncaughtError?.({ message: privateText }, { componentStack });
    expect(await flush(1000)).toBe(true);
    expect(JSON.parse(events().at(-1)!.split("\n")[2]!).tags).toMatchObject({
      capture_source: "react_uncaught",
      exception_stack_status: "missing",
    });
    expect(envelopes.join("\n")).not.toMatch(
      /customer@example\.test|private-token|PrivatePanel|fixture-checkout-reference/,
    );
  } finally {
    await close(1000);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
