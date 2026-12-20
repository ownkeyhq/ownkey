import { close, flush } from "@sentry/react";
import { expect, it, vi } from "vitest";

it("counts discarded errors without describing them", async () => {
  const requests: { url: string; body: string }[] = [];
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", document);
  vi.stubEnv("VITE_SENTRY_DSN", "https://public@sentry.example.test/1");
  vi.stubEnv("VITE_SENTRY_ENVIRONMENT", "staging");
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(url), body: String(init?.body) });
    return new Response();
  });
  try {
    const { startTelemetry } = await import("../src/shared/telemetry.ts");
    const options = startTelemetry("dashboard");
    const privateText = "customer@example.test private-token";
    for (let index = 0; index < 2; index++) {
      const error = new TypeError(privateText);
      error.stack = `TypeError: ${privateText}\n    at run (chrome-extension://private-token/content.js:${index + 1}:1)`;
      options?.onCaughtError?.(error, {});
    }
    expect(await flush(1000)).toBe(true);
    expect(requests).toEqual([]);

    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await flush(1000)).toBe(true);
    expect(requests).toHaveLength(1);
    const lines = requests[0]!.body.split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([
      {},
      { type: "client_report" },
      {
        timestamp: expect.any(Number),
        discarded_events: [{ reason: "before_send", category: "error", quantity: 2 }],
      },
    ]);
    expect(JSON.stringify(requests)).not.toMatch(/customer@example|private-token/);
  } finally {
    await close(1000);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
