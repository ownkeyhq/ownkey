type Frame = {
  filename?: string;
  abs_path?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
};

type ErrorReport = {
  event_id?: string;
  timestamp?: number;
  environment?: string;
  release?: string;
  tags?: Record<string, unknown>;
  exception?: {
    values?: {
      type?: string;
      stacktrace?: { frames?: Frame[] };
      mechanism?: { type?: string; handled?: boolean; synthetic?: boolean };
    }[];
  };
  debug_meta?: {
    images?: { type: string; code_file?: string; debug_id: string }[];
  };
};

export type BrowserSurface = "dashboard" | "buyer_account";
export type WorkerSurface = "worker_http" | "worker_queue" | "worker_scheduled";
const buyerAccountEntries = [
  "startup",
  "purchase_return",
  "checkout_return",
  "renewal_return",
  "embedded_account",
  "hosted_account",
] as const;
export type BuyerAccountEntry = (typeof buyerAccountEntries)[number];
const approvedAccountEntries = new Set<string>(buyerAccountEntries);
const browserCaptureSources = new Map([
  ["auto.browser.global_handlers.onerror", "window_error"],
  ["auto.browser.global_handlers.onunhandledrejection", "unhandled_rejection"],
  ["auto.function.react.caught", "react_caught"],
  ["auto.function.react.uncaught", "react_uncaught"],
  ["auto.browser.browserapierrors.setTimeout", "timer_callback"],
  ["auto.browser.browserapierrors.setInterval", "timer_callback"],
  ["auto.browser.browserapierrors.requestAnimationFrame", "animation_callback"],
  ["auto.browser.browserapierrors.addEventListener", "event_listener"],
  ["auto.browser.browserapierrors.handleEvent", "event_listener"],
  ["auto.browser.browserapierrors.xhr.onload", "xhr_callback"],
  ["auto.browser.browserapierrors.xhr.onerror", "xhr_callback"],
  ["auto.browser.browserapierrors.xhr.onprogress", "xhr_callback"],
  ["auto.browser.browserapierrors.xhr.onreadystatechange", "xhr_callback"],
]);
const httpHandlers = new Map([
  ["v1", "api"],
  ["wp", "wordpress"],
  ["webhooks", "webhook"],
  ["download", "download"],
  ["account", "buyer_account"],
  ["app", "dashboard"],
  ["assets", "asset"],
  ["sw.js", "asset"],
  ["theme.js", "asset"],
  ["manifest.webmanifest", "asset"],
  ["icons", "asset"],
  ["embed.js", "embed"],
  ["mcp", "mcp"],
  ["*", "page"],
]);
const handlerNames = new Set([...httpHandlers.values(), "other"]);

export function httpHandler(routePattern: string) {
  if (routePattern.startsWith("/app/account/")) return "buyer_account";
  return httpHandlers.get(routePattern.split("/")[1] ?? routePattern) ?? "other";
}

const downloadStages = new Set(["authorization", "rate-limit", "storage"]);
const browserAsset =
  /^(?:https:\/\/(?:app|api)(?:-staging)?\.ownkey\.dev)?\/assets\/[a-zA-Z0-9_.-]+\.js$/;
const workerAsset = /^(?:app:\/\/\/)?(?:worker|index)\.js$/;
const extensionSource = /^(?:chrome-extension|moz-extension|safari-web-extension):\/\//;
const errorTypes = new Set([
  "Error",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
  "UnhandledRejection",
  "SentryCanaryError",
]);

type ReportSurface =
  | { runtime: "browser"; surface: BrowserSurface }
  | { runtime: "worker"; surface: WorkerSurface };

function browserErrorTags(event: ErrorReport, surface: BrowserSurface) {
  const exceptions = event.exception?.values;
  const captureSource =
    browserCaptureSources.get(exceptions?.at(-1)?.mechanism?.type ?? "") ??
    browserCaptureSources.get(exceptions?.[0]?.mechanism?.type ?? "");
  const entry = event.tags?.account_entry;
  const accountEntry =
    surface === "buyer_account" && typeof entry === "string" && approvedAccountEntries.has(entry)
      ? entry
      : undefined;
  return {
    ...(captureSource ? { capture_source: captureSource } : {}),
    ...(accountEntry ? { account_entry: accountEntry } : {}),
  };
}

function stackStatus(kept: number, received: number) {
  return kept ? "first_party" : received ? "filtered" : "missing";
}

export function errorReport({ runtime, surface }: ReportSurface) {
  const asset = runtime === "browser" ? browserAsset : workerAsset;
  const safePath = (path?: string) => {
    const clean = path?.split(/[?#]/, 1)[0];
    return clean && clean.length <= 200 && asset.test(clean) ? clean : undefined;
  };
  const pathKey = (path: string) =>
    runtime === "browser" ? path.slice(path.indexOf("/assets/")) : path;

  return (event: ErrorReport, hint: { attachments?: unknown[] }) => {
    hint.attachments = [];
    const exceptions = event.exception?.values;
    if (!exceptions?.length) return null;
    const incomingFrames = exceptions.flatMap(({ stacktrace }) => stacktrace?.frames ?? []);
    const ownPaths = new Set<string>();
    const values = exceptions.map(({ type, stacktrace, mechanism }) => ({
      type: type && errorTypes.has(type) ? type : "Error",
      value: "Unexpected application error",
      ...(mechanism?.handled === undefined
        ? {}
        : { mechanism: { type: "generic", handled: mechanism.handled } }),
      stacktrace: {
        frames:
          stacktrace?.frames?.flatMap((frame) => {
            const filename = safePath(frame.filename);
            const absPath = safePath(frame.abs_path);
            if (filename) ownPaths.add(pathKey(filename));
            if (absPath) ownPaths.add(pathKey(absPath));
            return filename || absPath
              ? [
                  {
                    ...(filename ? { filename } : {}),
                    ...(absPath ? { abs_path: absPath } : {}),
                    ...(frame.lineno === undefined ? {} : { lineno: frame.lineno }),
                    ...(frame.colno === undefined ? {} : { colno: frame.colno }),
                    ...(frame.in_app === undefined ? {} : { in_app: frame.in_app }),
                  },
                ]
              : [];
          }) ?? [],
      },
    }));
    if (
      runtime === "browser" &&
      !ownPaths.size &&
      incomingFrames.length &&
      incomingFrames.every((frame) => extensionSource.test(frame.abs_path ?? frame.filename ?? ""))
    )
      return null;

    const operation =
      runtime === "worker" && event.tags?.operation === "download" ? "download" : undefined;
    const stage =
      operation && typeof event.tags?.stage === "string" && downloadStages.has(event.tags.stage)
        ? event.tags.stage
        : undefined;
    const handler =
      surface === "worker_http" &&
      typeof event.tags?.handler === "string" &&
      handlerNames.has(event.tags.handler)
        ? event.tags.handler
        : undefined;
    const browserTags = runtime === "browser" ? browserErrorTags(event, surface) : {};
    // Sentry prepends linked causes, including the React component stack.
    const original = exceptions.at(-1);
    const exceptionStackStatus =
      browserTags.capture_source === "react_caught" ||
      browserTags.capture_source === "react_uncaught"
        ? original?.mechanism?.synthetic
          ? "missing"
          : stackStatus(
              values.at(-1)?.stacktrace.frames.length ?? 0,
              original?.stacktrace?.frames?.length ?? 0,
            )
        : undefined;
    const overallStackStatus = stackStatus(ownPaths.size, incomingFrames.length);

    return {
      type: undefined,
      ...(event.event_id === undefined ? {} : { event_id: event.event_id }),
      ...(event.timestamp === undefined ? {} : { timestamp: event.timestamp }),
      platform: "javascript",
      level: "error" as const,
      environment: event.environment === "staging" ? "staging" : "production",
      ...(event.release && /^[0-9a-f]{7,40}$/i.test(event.release)
        ? { release: event.release }
        : {}),
      tags: {
        runtime,
        surface,
        stack_status: overallStackStatus,
        ...(exceptionStackStatus ? { exception_stack_status: exceptionStackStatus } : {}),
        ...(operation ? { operation } : {}),
        ...(stage ? { stage } : {}),
        ...(handler ? { handler } : {}),
        ...browserTags,
      },
      ...(!ownPaths.size
        ? {
            fingerprint: [
              "ownkey-no-stack",
              surface,
              overallStackStatus,
              operation ?? "unclassified",
              stage ?? "unknown",
              values.at(-1)?.type ?? "Error",
              ...(handler ? [handler] : []),
              ...Object.values(browserTags),
            ],
          }
        : {}),
      exception: { values },
      debug_meta: {
        images:
          event.debug_meta?.images?.flatMap((image) => {
            const codeFile = safePath(image.code_file);
            return image.type === "sourcemap" &&
              codeFile &&
              ownPaths.has(pathKey(codeFile)) &&
              /^[0-9a-f-]{36}$/i.test(image.debug_id)
              ? [{ type: "sourcemap" as const, code_file: codeFile, debug_id: image.debug_id }]
              : [];
          }) ?? [],
      },
    };
  };
}
