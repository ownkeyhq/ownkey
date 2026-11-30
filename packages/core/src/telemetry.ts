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

const browserAsset =
  /^(?:https:\/\/(?:(?:app|api)(?:-staging)?\.ownkey\.dev))?\/assets\/[a-zA-Z0-9_./-]+\.js$/;
const workerAsset = /^(?:app:\/\/\/)?(?:worker|index)\.js$/;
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

export function errorReport(runtime: "browser" | "worker") {
  const asset = runtime === "browser" ? browserAsset : workerAsset;
  const safePath = (path?: string) =>
    path && path.length <= 200 && asset.test(path) ? path : undefined;

  return (event: ErrorReport, hint: { attachments?: unknown[] }) => {
    hint.attachments = [];
    const exceptions = event.exception?.values;
    if (!exceptions?.length) return null;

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
      tags: { runtime },
      exception: {
        values: exceptions.map(({ type, stacktrace, mechanism }) => ({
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
        })),
      },
      debug_meta: {
        images:
          event.debug_meta?.images?.flatMap((image) => {
            const codeFile = safePath(image.code_file);
            return image.type === "sourcemap" && codeFile && /^[0-9a-f-]{36}$/i.test(image.debug_id)
              ? [{ type: "sourcemap" as const, code_file: codeFile, debug_id: image.debug_id }]
              : [];
          }) ?? [],
      },
    };
  };
}
