import { type BrowserSurface, browserErrorTags, errorReport } from "@ownkey/core/telemetry";
import { captureReactException, init } from "@sentry/react";
import type { RootOptions } from "react-dom/client";

const dsn = import.meta.env.VITE_SENTRY_DSN;
const environment = import.meta.env.VITE_SENTRY_ENVIRONMENT;
const isEnabled = Boolean(dsn) && (environment === "production" || environment === "staging");
export function startTelemetry(surface: BrowserSurface): RootOptions | undefined {
  if (!isEnabled) return;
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
    integrations: (defaults) => [
      {
        name: "OwnKeyBrowserErrorFingerprint",
        processEvent(event) {
          if (event.exception?.values?.length) {
            const context = Object.values(browserErrorTags(event, surface));
            if (context.length) event.fingerprint = [...(event.fingerprint ?? []), ...context];
          }
          return event;
        },
      },
      ...defaults.filter((integration) => integration.name !== "BrowserSession"),
    ],
    beforeSendTransaction: () => null,
    beforeSend: errorReport({ runtime: "browser", surface }),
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
