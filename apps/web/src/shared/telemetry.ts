import { errorReport } from "@ownkey/core/telemetry";
import { init, reactErrorHandler } from "@sentry/react";

const dsn = import.meta.env.VITE_SENTRY_DSN;
const environment = import.meta.env.VITE_SENTRY_ENVIRONMENT;
const isEnabled = Boolean(dsn) && (environment === "production" || environment === "staging");
init({
  dsn,
  enabled: isEnabled,
  environment,
  release: import.meta.env.VITE_SENTRY_RELEASE,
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
    defaults.filter((integration) => integration.name !== "BrowserSession"),
  beforeSendTransaction: () => null,
  beforeSend: errorReport("browser"),
});

const reportError = reactErrorHandler();
const captureRenderError = (error: unknown, info: { componentStack?: string | undefined }) =>
  reportError(error, { componentStack: info.componentStack ?? null });

export const renderErrorOptions = isEnabled
  ? {
      onCaughtError: captureRenderError,
      onUncaughtError: captureRenderError,
    }
  : undefined;
