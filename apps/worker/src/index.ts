import { errorReport } from "@ownkey/core/telemetry";
import { withSentry } from "@sentry/cloudflare";
import { app } from "./app";
import { queue, scheduled } from "./queues";

export { D1BackupWorkflow } from "./backup";

export default withSentry(
  (env: Env) => ({
    dsn: env.SENTRY_DSN,
    enabled: Boolean(env.SENTRY_DSN),
    environment: env.ENVIRONMENT,
    release: env.COMMIT_SHA,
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
    tracesSampleRate: 0,
    beforeSend: errorReport("worker"),
  }),
  {
    fetch: app.fetch,
    queue,
    scheduled,
  } satisfies ExportedHandler<Env>,
);
