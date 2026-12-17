import { describe, expect, it } from "vitest";
import { errorReport, httpHandler } from "./telemetry";

describe("Sentry error reports", () => {
  it("retains the first-party frame without sending buyer or license details", () => {
    const asset = "https://api.ownkey.dev/assets/buyer-abc123.js";
    const signedUrl = "https://api.ownkey.dev/download/fixture-private-token";
    const privateValue = "customer@example.test license-fixture";
    const assetWithQuery = `${asset}?token=fixture-private-token#customer@example.test`;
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
              frames: [{ filename: assetWithQuery, lineno: 20, colno: 3 }, { filename: signedUrl }],
            },
          },
        ],
      },
      debug_meta: {
        images: [
          { type: "sourcemap", code_file: assetWithQuery, debug_id: debugId },
          { type: "sourcemap", code_file: signedUrl, debug_id: debugId },
        ],
      },
    };

    const result = errorReport({ runtime: "browser", surface: "buyer_account" })(report, hint);

    expect(result).toMatchObject({
      release: "a1b2c3d",
      environment: "staging",
      tags: { runtime: "browser", surface: "buyer_account", stack_status: "first_party" },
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
    expect(result).not.toHaveProperty("fingerprint");
    expect(hint.attachments).toEqual([]);
  });

  it("drops extension-only reports and distinguishes stackless browser surfaces", () => {
    const dashboard = errorReport({ runtime: "browser", surface: "dashboard" });
    const buyer = errorReport({ runtime: "browser", surface: "buyer_account" });
    expect(
      dashboard(
        {
          exception: {
            values: [
              {
                type: "Error",
                stacktrace: { frames: [{ filename: "chrome-extension://fixture/script.js" }] },
              },
            ],
          },
        },
        {},
      ),
    ).toBeNull();

    const report = { exception: { values: [{ type: "TypeError" }] } };
    expect(dashboard(report, {})).toMatchObject({
      tags: { runtime: "browser", surface: "dashboard", stack_status: "missing" },
      fingerprint: [
        "ownkey-no-stack",
        "dashboard",
        "missing",
        "unclassified",
        "unknown",
        "TypeError",
      ],
    });
    expect(buyer(report, {})?.fingerprint).toEqual([
      "ownkey-no-stack",
      "buyer_account",
      "missing",
      "unclassified",
      "unknown",
      "TypeError",
    ]);
  });

  it("groups a stackless aggregate by its captured type regardless of child order", () => {
    const filter = errorReport({ runtime: "browser", surface: "dashboard" });
    const children = [{ type: "TypeError" }, { type: "RangeError" }];
    const aggregate = { type: "AggregateError" };
    const fingerprint = [
      "ownkey-no-stack",
      "dashboard",
      "missing",
      "unclassified",
      "unknown",
      "AggregateError",
    ];
    for (const causes of [children, [...children].reverse()]) {
      const event = { exception: { values: [...causes, aggregate] } };
      expect(filter(event, {})?.fingerprint).toEqual(fingerprint);
    }
  });

  it("keeps the capture source and account entry when the browser sends no stack", () => {
    const filter = errorReport({ runtime: "browser", surface: "buyer_account" });
    const privateValue = "customer@example.test private-token";
    const report = (mechanism: string, entry: string) => {
      const event = {
        tags: { account_entry: entry, email: privateValue },
        exception: {
          values: [
            {
              type: "Error",
              value: privateValue,
              mechanism: { type: mechanism, handled: false },
            },
          ],
        },
      };
      return filter(event, {});
    };

    const rejection = report(
      "auto.browser.global_handlers.onunhandledrejection",
      "checkout_return",
    );
    const render = report("auto.function.react.uncaught", "checkout_return");
    expect(rejection?.tags).toMatchObject({
      capture_source: "unhandled_rejection",
      account_entry: "checkout_return",
    });
    expect(render?.tags).toMatchObject({
      capture_source: "react_uncaught",
      account_entry: "checkout_return",
    });
    expect(rejection?.fingerprint).not.toEqual(render?.fingerprint);
    expect(report("auto.function.react.uncaught", "embedded_account")?.fingerprint).not.toEqual(
      render?.fingerprint,
    );
    const unknown = report(privateValue, privateValue);
    expect(unknown?.tags).not.toHaveProperty("capture_source");
    expect(unknown?.tags).not.toHaveProperty("account_entry");
    expect(JSON.stringify([rejection, render, unknown])).not.toContain(privateValue);
  });

  it("keeps a Wrangler stack frame from a thrown Worker exception", () => {
    const result = errorReport({ runtime: "worker" })(
      {
        tags: {
          surface: "worker_http",
          operation: "download",
          stage: "storage",
          buyer: "synthetic-buyer",
        },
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
      stacktrace: { frames: [{ filename: "app:///index.js", lineno: 4 }] },
    });
    expect(result?.tags).toEqual({
      runtime: "worker",
      surface: "worker_http",
      stack_status: "first_party",
      operation: "download",
      stage: "storage",
    });
  });

  it("uses a known operation for frameless Worker reports without copying arbitrary tags", () => {
    const filter = errorReport({ runtime: "worker" });
    const exception = { values: [{ type: "Error" }] };
    const storage = filter(
      { tags: { surface: "worker_http", operation: "download", stage: "storage" }, exception },
      {},
    );
    const authorization = filter(
      {
        tags: { surface: "worker_http", operation: "download", stage: "authorization" },
        exception,
      },
      {},
    );
    const untrusted = filter(
      {
        tags: { surface: "worker_http", operation: "download", stage: "customer@example.test" },
        exception,
      },
      {},
    );
    expect(storage?.fingerprint).toEqual([
      "ownkey-no-stack",
      "worker_http",
      "missing",
      "download",
      "storage",
      "Error",
    ]);
    expect(authorization?.fingerprint).toEqual([
      "ownkey-no-stack",
      "worker_http",
      "missing",
      "download",
      "authorization",
      "Error",
    ]);
    expect(untrusted?.tags).not.toHaveProperty("stage");
    expect(JSON.stringify(untrusted)).not.toContain("customer@example.test");
  });
});

it.each([
  "index.js",
  "/index.js",
  "app:///index.js",
  "/bundle/index.js",
  "file:///bundle/index.js",
])("names the Worker bundle frame %s after its uploaded source map", (filename) => {
  const result = errorReport({ runtime: "worker" })(
    {
      exception: {
        values: [
          {
            type: "Error",
            stacktrace: {
              frames: [
                { filename, abs_path: filename, lineno: 4 },
                { filename: "cloudflare-internal:d1-api", lineno: 1 },
                { filename: "/bundle/private-token/index.js", lineno: 2 },
              ],
            },
          },
        ],
      },
    },
    {},
  );
  expect(result?.exception.values[0]?.stacktrace.frames).toEqual([
    { filename: "app:///index.js", abs_path: "app:///index.js", lineno: 4 },
  ]);
});

it.each([
  ["customer@example.test", "string"],
  ["", "empty"],
  [undefined, "empty"],
  [null, "empty"],
  [42, "primitive"],
  [{ message: "customer@example.test" }, "object"],
  [new Event("private-token"), "event"],
  [new TypeError("customer@example.test"), undefined],
  [new DOMException("customer@example.test"), undefined],
])("names the kind of the rejected value %o without its content", (originalException, kind) => {
  const filter = errorReport({ runtime: "browser", surface: "dashboard" });
  const report = (type: string) =>
    filter(
      { exception: { values: [{ type: "UnhandledRejection", mechanism: { type } }] } },
      { originalException },
    );
  const rejection = report("auto.browser.global_handlers.onunhandledrejection");
  expect(rejection?.tags.rejection_kind).toBe(kind);
  expect(rejection?.fingerprint).toEqual([
    "ownkey-no-stack",
    "dashboard",
    "missing",
    "unclassified",
    "unknown",
    "UnhandledRejection",
    "unhandled_rejection",
  ]);
  expect(JSON.stringify(rejection)).not.toMatch(/customer@example|private-token/);
  expect(report("auto.browser.global_handlers.onerror")?.tags).not.toHaveProperty("rejection_kind");
});

it("distinguishes HTTP handlers after filtering the Worker stack without exposing a path", () => {
  const filter = errorReport({ runtime: "worker" });
  const report = (handler: string) =>
    filter(
      {
        tags: { surface: "worker_http", handler },
        exception: {
          values: [{ type: "Error", stacktrace: { frames: [{ filename: "private-path" }] } }],
        },
      },
      {},
    );
  const webhook = report(httpHandler("/webhooks/provider/:connection_id"));
  expect(webhook?.tags).toEqual({
    runtime: "worker",
    surface: "worker_http",
    stack_status: "filtered",
    handler: "webhook",
  });
  expect(report(httpHandler("/v1/licenses/:id"))?.tags).toHaveProperty("handler", "api");
  expect(report("api")?.fingerprint).not.toEqual(webhook?.fingerprint);
  expect(JSON.stringify(report("/account/private-path"))).not.toContain("private-path");
});

it.each([
  "/theme.js",
  "/sw.js",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
])("classifies the static route %s as an asset", (route) => {
  expect(httpHandler(route)).toBe("asset");
});
