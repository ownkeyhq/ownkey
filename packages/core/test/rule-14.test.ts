import { afterEach, describe, expect, it, vi } from "vitest";
import { log, redactText, redactUrl } from "../src/log";

const token = "eyJhc3NldCI6ImFzdF8xIn0.c2lnbmF0dXJlLXNlY3JldA";
const secretKey = "ok_test_ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

describe("rule-14: keys, tokens and secrets never reach logs, including request URLs", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [`https://api.ownkey.dev/download/${token}`, "https://api.ownkey.dev/download/[redacted]"],
    [`/download/${token}/extra?x=1`, "/download/[redacted]?x=[redacted]"],
    [`https://api.ownkey.dev/DOWNLOAD/${token}`, "https://api.ownkey.dev/DOWNLOAD/[redacted]"],
    [
      "https://a.test/v1/products/prd_1/update?license=abc&url=b",
      "https://a.test/v1/products/prd_1/update?license=[redacted]&url=[redacted]",
    ],
    ["https://user:pass@a.test/x#code=123", "https://[redacted]@a.test/x#[redacted]"],
    ["https://user:p@ss@word@a.test/x", "https://[redacted]@a.test/x"],
    ["https://hooks.zapier.com/1234/private/?x=1", "[redacted]"],
    [`https://api.ownkey.dev/d%6Fwnload/${token}`, "https://api.ownkey.dev/d%6Fwnload/[redacted]"],
    [`/%64ownload/${token}`, "/%64ownload/[redacted]"],
    [`/download%2F${token}`, "/[redacted]"],
    [`/v1/ok%5Flive%5FABCDEFGH/x?ok%5Ftest%5Fabc=1`, "/v1/[redacted]/x?[redacted]=[redacted]"],
    ["/download", "/download"],
    [`/${token}%2Fdownload/x`, "/[redacted]"],
    [
      "/v1/ok%255Flive%255FABCDEFGH/x?ok%255Ftest%255Fabc=1",
      "/v1/[redacted]/x?[redacted]=[redacted]",
    ],
    [`https://a.test/v1/${secretKey}`, "https://a.test/v1/[redacted]"],
    ["https://a.test/x/0d9a6e0e-1b2c-4d5e-8f90-123456789abc", "https://a.test/x/[redacted]"],
    ["/health", "/health"],
    [
      "https://api.ownkey.dev/webhooks/lemonsqueezy/con_1",
      "https://api.ownkey.dev/webhooks/lemonsqueezy/con_1",
    ],
  ])("redactUrl(%s)", (input, output) => {
    expect(redactUrl(input)).toBe(output);
  });

  it.each([
    "LZB-7K2M-9XQ4-T8VN-3HRA",
    "0d9a6e0e-1b2c-4d5e-8f90-123456789abc",
    "9f86d081884c7d659a2feaa0c55ad015",
    secretKey,
    "okr_0123456789abcdefghjkmnpqrstvwxyz0",
    "oku_0123456789abcdefghjkmnpqrstvwxyz0",
    "Bearer abc.def.ghi",
    `https://api.ownkey.dev/download/${token}`,
    "https://HOOKS.zapier.com:443/hooks/standard/1234/private/",
    `/download/${token}`,
  ])("removes %s from free text", (secret) => {
    const out = redactText(`failed for ${secret} at step 2`);
    expect(out).toContain("[redacted]");
    expect(out).toContain("failed for");
    expect(out.replace("Bearer [redacted]", "")).not.toContain(secret.replace("Bearer ", ""));
  });

  it("keeps a sha256 and dates readable", () => {
    const sha = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
    expect(redactText(`sha ${sha} on 2026-11-18`)).toBe(`sha ${sha} on 2026-11-18`);
  });

  it("writes one JSON line with secret fields, nested values and errors redacted", () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => lines.push(line));
    log("error", `request to /download/${token} failed`, {
      apiKey: secretKey,
      headers: { Authorization: "Bearer xyz", accept: "*/*" },
      licenses: ["LZB-7K2M-9XQ4-T8VN-3HRA"],
      nested: { url: `https://api.ownkey.dev/download/${token}?license=k` },
      error: new Error(`upstream said ${secretKey}`),
    });
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]!);
    expect(line).toMatchObject({
      level: "error",
      msg: "request to /download/[redacted] failed",
      apiKey: "[redacted]",
      headers: { Authorization: "[redacted]", accept: "*/*" },
      licenses: "[redacted]",
      nested: { url: "https://api.ownkey.dev/download/[redacted]?license=[redacted]" },
      error: { name: "Error", message: "upstream said [redacted]" },
    });
    for (const secret of [token, secretKey, "xyz", "LZB-7K2M"]) {
      expect(lines[0]).not.toContain(secret);
    }
  });

  it("survives circular values", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => lines.push(line));
    const loop: Record<string, unknown> = { a: 1 };
    loop.self = loop;
    log("info", "loop", { loop });
    expect(JSON.parse(lines[0]!).loop).toEqual({ a: 1, self: "[circular]" });
  });
});
