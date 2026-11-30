import { describe, expect, it } from "vitest";
import { errorReport } from "./telemetry";

describe("Sentry error reports", () => {
  it("retains the first-party frame without sending buyer or license details", () => {
    const asset = "https://api.ownkey.dev/assets/buyer-abc123.js";
    const signedUrl = "https://api.ownkey.dev/download/fixture-private-token";
    const privateValue = "customer@example.test license-fixture";
    const debugId = "12345678-9abc-4def-9876-123456789abc";
    const hint = { attachments: [privateValue] };
    const report = {
      release: "a1b2c3d",
      environment: "staging",
      user: { email: privateValue },
      request: { url: signedUrl, cookies: { authorization: privateValue } },
      exception: {
        values: [
          {
            type: "TypeError",
            value: privateValue,
            stacktrace: {
              frames: [{ filename: asset, lineno: 20, colno: 3 }, { filename: signedUrl }],
            },
          },
        ],
      },
      debug_meta: {
        images: [
          { type: "sourcemap", code_file: asset, debug_id: debugId },
          { type: "sourcemap", code_file: signedUrl, debug_id: debugId },
        ],
      },
    };

    const result = errorReport("browser")(report, hint);

    expect(result).toMatchObject({
      release: "a1b2c3d",
      environment: "staging",
      tags: { runtime: "browser" },
      exception: {
        values: [
          {
            type: "TypeError",
            value: "Unexpected application error",
            stacktrace: { frames: [{ filename: asset, lineno: 20, colno: 3 }] },
          },
        ],
      },
      debug_meta: { images: [{ type: "sourcemap", code_file: asset, debug_id: debugId }] },
    });
    expect(JSON.stringify(result)).not.toMatch(/license-fixture|customer@example|fixture-private/);
    expect(hint.attachments).toEqual([]);
  });

  it("keeps a Wrangler stack frame from a thrown Worker exception", () => {
    const result = errorReport("worker")(
      {
        exception: {
          values: [
            {
              type: "Error",
              mechanism: { handled: false },
              stacktrace: { frames: [{ filename: "index.js", lineno: 4 }] },
            },
          ],
        },
      },
      {},
    );

    expect(result?.exception.values[0]).toMatchObject({
      mechanism: { handled: false },
      stacktrace: { frames: [{ filename: "index.js", lineno: 4 }] },
    });
  });
});
