import { type BrowserSurface, errorReport } from "@ownkey/core/telemetry";
import { captureReactException, dedupeIntegration, getClient, init } from "@sentry/react";
import type { RootOptions } from "react-dom/client";

const dsn = import.meta.env.VITE_SENTRY_DSN;
const environment = import.meta.env.VITE_SENTRY_ENVIRONMENT;
const isEnabled = Boolean(dsn) && (environment === "production" || environment === "staging");
export function startTelemetry(surface: BrowserSurface): RootOptions | undefined {
  if (!isEnabled) return;
  const reportBrowserError = errorReport({ runtime: "browser", surface });
  const dedupe = dedupeIntegration();
  init({
    dsn,
    enabled: isEnabled,
    environment,
    release: import.meta.env.VITE_SENTRY_RELEASE,
    ...(surface === "buyer_account"
      ? { initialScope: { tags: { account_entry: "startup" } } }
      : {}),
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    tracePropagationTargets: [],
    sendClientReports: false,
    beforeSendLog: () => null,
    beforeSendMetric: () => null,
    integrations: (defaults) =>
      defaults.filter(({ name }) => name !== "BrowserSession" && name !== dedupe.name),
    beforeSendTransaction: () => null,
    // The SDK attaches wrapped callback mechanisms after its integration processors run.
    async beforeSend(event, hint) {
      const report = reportBrowserError(event, hint);
      const client = getClient();
      if (!report || !client) return report;

      const context = [report.tags.capture_source, report.tags.account_entry].filter(
        (value) => value !== undefined,
      );
      const candidate = context.length
        ? { ...event, fingerprint: [...(event.fingerprint ?? []), ...context] }
        : event;
      const processed = await dedupe.processEvent?.(candidate, hint, client);
      return processed === null ? null : report;
    },
  });

  return {
    onCaughtError: (error, info) => {
      captureReactException(
        error,
        { componentStack: info.componentStack ?? null },
        {
          mechanism: { type: "auto.function.react.caught", handled: true },
        },
      );
    },
    onUncaughtError: (error, info) => {
      captureReactException(
        error,
        { componentStack: info.componentStack ?? null },
        {
          mechanism: { type: "auto.function.react.uncaught", handled: false },
        },
      );
    },
  };
}
