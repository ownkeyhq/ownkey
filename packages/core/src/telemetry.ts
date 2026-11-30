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
      mechanism?: { handled?: boolean };
    }[];
  };
  debug_meta?: {
    images?: { type: string; code_file?: string; debug_id: string }[];
  };
};

export type BrowserSurface = "dashboard" | "buyer_account";
export type WorkerSurface = "worker_http" | "worker_queue" | "worker_scheduled";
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
  "SentryCanaryError",
]);

type ReportSurface =
  | { runtime: "browser"; surface: BrowserSurface }
  | { runtime: "worker"; surface: WorkerSurface };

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
    const stackStatus = ownPaths.size
      ? "first_party"
      : incomingFrames.length
        ? "filtered"
        : "missing";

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
        stack_status: stackStatus,
        ...(operation ? { operation } : {}),
        ...(stage ? { stage } : {}),
      },
      ...(!ownPaths.size
        ? {
            fingerprint: [
              "ownkey-no-stack",
              surface,
              stackStatus,
              operation ?? "unclassified",
              stage ?? "unknown",
              values.at(-1)?.type ?? "Error",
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
