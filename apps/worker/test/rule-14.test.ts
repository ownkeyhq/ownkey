import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const token = "eyJhc3NldCI6ImFzdF8xIn0.c2lnbmF0dXJlLXNlY3JldA";
const licenseKey = "LZB-7K2M-9XQ4-T8VN-3HRA";
const apiKey = "ok_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

async function captureLogs(request: Request): Promise<string> {
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
  const ctx = createExecutionContext();
  await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return lines.join("\n");
}

describe("rule-14: keys, tokens and secrets never reach logs, including request URLs", () => {
  afterEach(() => vi.restoreAllMocks());

  it("redacts a download token in the request path", async () => {
    const logs = await captureLogs(new Request(`https://api.ownkey.dev/download/${token}`));
    expect(logs).toContain("/download/[redacted]");
    expect(logs).not.toContain(token);
  });

  it("redacts a download token behind a percent-encoded route that the router still matches", async () => {
    const logs = await captureLogs(new Request(`https://api.ownkey.dev/%64ownload/${token}`));
    expect(logs).toContain("/%64ownload/[redacted]");
    expect(logs).not.toContain(token);
  });

  it("redacts every query value, a license key and a secret key", async () => {
    const logs = await captureLogs(
      new Request(`https://api.ownkey.dev/health?license=${licenseKey}&key=${apiKey}&x=plain`),
    );
    expect(logs).toContain("/health?license=[redacted]&key=[redacted]&x=[redacted]");
    expect(logs).not.toContain(licenseKey);
    expect(logs).not.toContain(apiKey);
    expect(logs).not.toContain("plain");
  });

  it("redacts a secret key that sits in a path segment", async () => {
    const logs = await captureLogs(new Request(`https://api.ownkey.dev/v1/${apiKey}/x`));
    expect(logs).toContain("/v1/[redacted]/x");
    expect(logs).not.toContain(apiKey);
  });
});
