import { errorReport } from "@ownkey/core/telemetry";
import { withSentry } from "@sentry/cloudflare";
import { app } from "./app";
import type { AppEnv } from "./context";
import { queue, scheduled } from "./queues";

export { D1BackupWorkflow } from "./backup";

type ReportedInvocation<Result> = Pick<Env, "SENTRY_DSN" | "ENVIRONMENT" | "COMMIT_SHA"> & {
  run: () => Result | Promise<Result>;
};

const reports = withSentry(
  (invocation: ReportedInvocation<Response> | ReportedInvocation<void>) => ({
    dsn: invocation.SENTRY_DSN,
    environment: invocation.ENVIRONMENT,
    release: invocation.COMMIT_SHA,
    defaultIntegrations: [],
    sendClientReports: false,
    beforeSendLog: () => null,
    beforeSendMetric: () => null,
    beforeSendTransaction: () => null,
    tracePropagationTargets: [],
    beforeSend: errorReport("worker"),
  }),
  {
    fetch(_request: Request, invocation: ReportedInvocation<Response>, _ctx: ExecutionContext) {
      return invocation.run();
    },
    queue(_batch: MessageBatch, invocation: ReportedInvocation<void>, _ctx: ExecutionContext) {
      return invocation.run();
    },
    scheduled(
      _controller: ScheduledController,
      invocation: ReportedInvocation<void>,
      _ctx: ExecutionContext,
    ) {
      return invocation.run();
    },
  },
);

function reportedInvocation<Result>(
  env: Env,
  run: ReportedInvocation<Result>["run"],
): ReportedInvocation<Result> {
  // withSentry proxies Cloudflare bindings it sees in env.
  return {
    SENTRY_DSN: env.SENTRY_DSN,
    ENVIRONMENT: env.ENVIRONMENT,
    COMMIT_SHA: env.COMMIT_SHA,
    run,
  };
}

export default {
  fetch(request: Request, env: AppEnv["Bindings"], ctx: ExecutionContext) {
    const run = () => app.fetch(request, env, ctx);
    return env.SENTRY_DSN ? reports.fetch(request, reportedInvocation(env, run), ctx) : run();
  },
  queue(batch, env, ctx) {
    const run = () => queue(batch, env, ctx);
    return env.SENTRY_DSN ? reports.queue(batch, reportedInvocation(env, run), ctx) : run();
  },
  scheduled(controller, env, ctx?: ExecutionContext) {
    const run = () => scheduled(controller, env, ctx);
    return env.SENTRY_DSN && ctx
      ? reports.scheduled(controller, reportedInvocation(env, run), ctx)
      : run();
  },
} satisfies ExportedHandler<Env>;
