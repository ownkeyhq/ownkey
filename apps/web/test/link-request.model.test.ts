import { afterEach, expect, it, vi } from "vitest";
import { requestLink } from "../src/shared/link-request.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("rule-17: only the first widget result can submit a link, and only for a mounted form", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  const sent: (string | null)[] = [];
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get("X-Ownkey-Turnstile"));
    return Response.json({ error: { code: "verification_required" } }, { status: 403 });
  });
  const events = ["solve", "fail", "leave", "timeout"] as const;
  for (const action of ["seller_signup", "buyer_signin", "seller_signin"] as const) {
    for (const first of events) {
      for (const second of events) {
        let attached = false;
        const slot = {
          isConnected: true,
          hidden: true,
          append(frame: HTMLIFrameElement) {
            attached = true;
            frame.onload?.(new Event("load"));
          },
        };
        type Callbacks = { callback(token: string): void; "error-callback"(): void };
        const ready = new Promise<Callbacks>((resolve) => {
          vi.stubGlobal("document", {
            getElementById: () => ({ textContent: '{"turnstile_site_key":"test"}' }),
            createElement: () => ({
              style: {},
              contentWindow: {
                turnstile: { render: (_: unknown, options: Callbacks) => resolve(options) },
              },
              contentDocument: {
                createElement: () => ({}),
                head: { append: (script: HTMLScriptElement) => script.onload?.(new Event("load")) },
                body: {},
              },
              remove: () => {
                attached = false;
              },
            }),
          });
        });
        sent.length = 0;
        const result = requestLink(slot as HTMLElement, action, "/link", {}).catch(() => null);
        const widget = await ready;
        expect(slot.hidden).toBe(false);
        for (const event of [first, second]) {
          if (event === "leave") slot.isConnected = false;
          if (event === "timeout") vi.runAllTimers();
          if (event === "fail") widget["error-callback"]();
          if (event === "solve") widget.callback("proof");
        }
        vi.runAllTimers();
        await result;
        const expected: (string | null)[] = action === "seller_signup" ? [] : [null];
        if (first === "solve" && second !== "leave") expected.push("proof");
        expect(sent, `${action}: ${first}, ${second}`).toEqual(expected);
        expect(slot.hidden).toBe(true);
        expect(attached).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      }
    }
  }
});
