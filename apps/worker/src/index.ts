import { errorReport, type WorkerSurface } from "@ownkey/core/telemetry";
import { linkedErrorsIntegration, setTag, withSentry } from "@sentry/cloudflare";
import { getPath } from "hono/utils/url";
import { app } from "./app";
import type { AppEnv } from "./context";
import { withReadRetry } from "./d1-read-retry";
import { queue, scheduled } from "./queues";

export { D1BackupWorkflow } from "./backup";
export { EmailBudget, EmailQuota } from "./email-budget";

type ReportedInvocation<Result> = Pick<Env, "SENTRY_DSN" | "ENVIRONMENT" | "COMMIT_SHA"> & {
  run: () => Result | Promise<Result>;
  surface: WorkerSurface;
};

// The SDK builds its client from the first invocation in an isolate and reuses it for the rest,
// so anything that differs between invocations goes on the scope.
const reports = withSentry(
  (invocation: ReportedInvocation<Response> | ReportedInvocation<void>) => ({
    dsn: invocation.SENTRY_DSN,
    environment: invocation.ENVIRONMENT,
    release: invocation.COMMIT_SHA,
    defaultIntegrations: [linkedErrorsIntegration()],
    // The Cloudflare SDK counts discarded events but never sends the counts.
    sendClientReports: false,
    beforeSendLog: () => null,
    beforeSendMetric: () => null,
    beforeSendTransaction: () => null,
    tracePropagationTargets: [],
    beforeSend: errorReport({ runtime: "worker" }),
  }),
  {
    fetch(_request: Request, invocation: ReportedInvocation<Response>, _ctx: ExecutionContext) {
      setTag("surface", invocation.surface);
      return invocation.run();
    },
    queue(_batch: MessageBatch, invocation: ReportedInvocation<void>, _ctx: ExecutionContext) {
      setTag("surface", invocation.surface);
      return invocation.run();
    },
    scheduled(
      _controller: ScheduledController,
      invocation: ReportedInvocation<void>,
      _ctx: ExecutionContext,
    ) {
      setTag("surface", invocation.surface);
      return invocation.run();
    },
  },
);

function reportedInvocation<Result>(
  env: Env,
  surface: WorkerSurface,
  run: ReportedInvocation<Result>["run"],
): ReportedInvocation<Result> {
  // withSentry proxies Cloudflare bindings it sees in env.
  return {
    SENTRY_DSN: env.SENTRY_DSN,
    ENVIRONMENT: env.ENVIRONMENT,
    COMMIT_SHA: env.COMMIT_SHA,
    surface,
    run,
  };
}

async function recordLegacyWordPressMinute(bucket: R2Bucket, key: string): Promise<void> {
  if (await bucket.head(key).catch(() => null)) return;
  try {
    await bucket.put(key, "", { onlyIf: { etagDoesNotMatch: "*" } });
  } catch {
    // R2 can throttle concurrent writes to the same minute even when another write succeeds.
    if (!(await bucket.head(key))) throw new Error("Legacy WordPress usage marker unavailable");
  }
}

export default {
  fetch(request: Request, env: AppEnv["Bindings"], ctx: ExecutionContext) {
    if (env.ENVIRONMENT === "production") {
      const path = getPath(request);
      if (path === "/wp/v1" || path.startsWith("/wp/v1/")) {
        const { hostname } = new URL(request.url);
        if (hostname === "api.ownkey.dev" || hostname === "app.ownkey.dev") {
          const minute = new Date().toISOString().slice(0, 16);
          const key = `ops/legacy-wordpress/${hostname}/${minute}`;
          ctx.waitUntil(
            recordLegacyWordPressMinute(env.FILES, key).catch(() =>
              recordLegacyWordPressMinute(env.D1_BACKUPS, key),
            ),
          );
        }
      }
    }
    const run = () => app.fetch(request, { ...env, DB: withReadRetry(env.DB) }, ctx);
    return env.SENTRY_DSN
      ? reports.fetch(request, reportedInvocation(env, "worker_http", run), ctx)
      : run();
  },
  queue(batch, env, ctx) {
    const run = () => queue(batch, env, ctx);
    return env.SENTRY_DSN
      ? reports.queue(batch, reportedInvocation(env, "worker_queue", run), ctx)
      : run();
  },
  scheduled(controller, env, ctx?: ExecutionContext) {
    const run = () => scheduled(controller, env, ctx);
    return env.SENTRY_DSN && ctx
      ? reports.scheduled(controller, reportedInvocation(env, "worker_scheduled", run), ctx)
      : run();
  },
} satisfies ExportedHandler<Env>;
