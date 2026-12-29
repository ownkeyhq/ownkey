import { log, salesOnlyPlanId, sendMail } from "@ownkey/core";
import { checkouts, connections, payments, providerEvents, refunds } from "@ownkey/core/db/schema";
import { and, count, eq, exists, gte, inArray, isNull, lt, notExists, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { type BackupEnv, backupEnabled, backupId } from "./backup";
import type { WorkerBindings } from "./context";
import { emailQuota } from "./email-budget";

const emailAlerts = {
  email_70: "The shared Cloudflare email budget reached 70% (1,400 reservations in 24 hours).",
  email_90: "The shared Cloudflare email budget reached 90% (1,800 reservations in 24 hours).",
  email_spike: "The shared Cloudflare email budget saw 100 reservations in ten minutes.",
};

type DeadLetter = "provider_dlq" | "email_dlq";
type ObservedSignal = DeadLetter | "d1_backup_failed";
type Alert =
  | ObservedSignal
  | keyof typeof emailAlerts
  | "provider_events_failed"
  | "paid_checkout_without_access"
  | "worker_errors"
  | "delivery_usage";

type AlertEnv = Pick<
  WorkerBindings,
  "DB" | "EMAIL" | "EMAIL_FROM" | "EMAIL_QUOTA" | "ENVIRONMENT" | "FILES" | "D1_BACKUP_VERSION"
> & {
  ALERTS_EMAIL_TO?: string;
  ALERTS_PROVIDER_DLQ?: Pick<Queue, "metrics">;
  ALERTS_EMAIL_DLQ?: Pick<Queue, "metrics">;
  ALERTS_CF_ACCOUNT_ID?: string;
  ALERTS_CF_WORKER_NAME?: string;
  ALERTS_CF_ANALYTICS_TOKEN?: string;
};

const minute = 60_000;
// Cloudflare Cron Trigger changes can take up to 15 minutes to propagate.
const cronGrace = 15 * minute;
const cooldown = 60 * minute;
const lookback = 24 * cooldown;
// Provider queue retries can run for three minutes before dead-lettering.
const paidAccessGrace = 15 * minute;
const prefix = "ops/alerts/";
const expectedBackupKey = `${prefix}expected/d1_backup_failed`;
const settings = z.object({
  to: z.email(),
  from: z.email(),
  environment: z.enum(["staging", "production"]),
  accountTag: z.string().regex(/^[a-f0-9]{32}$/i),
  scriptName: z.string().trim().min(1),
  token: z.string().trim().min(1),
});
type AlertSettings = z.infer<typeof settings>;

function alertConfiguration(env: AlertEnv) {
  const {
    ALERTS_EMAIL_TO: to,
    ALERTS_CF_ACCOUNT_ID: accountTag,
    ALERTS_CF_WORKER_NAME: scriptName,
    ALERTS_CF_ANALYTICS_TOKEN: token,
    ALERTS_PROVIDER_DLQ: providerDlq,
    ALERTS_EMAIL_DLQ: emailDlq,
    EMAIL: mailer,
  } = env;
  if (!to || !providerDlq || !emailDlq || !mailer) return;
  const result = settings.safeParse({
    to,
    from: env.EMAIL_FROM,
    environment: env.ENVIRONMENT,
    accountTag,
    scriptName,
    token,
  });
  if (result.success) return { ...result.data, providerDlq, emailDlq, mailer };
}

const checkpoint = z.object({
  sentThrough: z.int().nonnegative(),
  leaseUntil: z.int().nonnegative(),
  failures: z.int().nonnegative().optional(),
  incidentOpen: z.boolean().optional(),
  lastOpenedAt: z.int().nonnegative().optional(),
});
type Checkpoint = z.infer<typeof checkpoint>;

const metric = z.number().nonnegative();
const analytics = z.object({
  errors: z.array(z.unknown()).max(0).nullish(),
  data: z.object({
    viewer: z.object({
      accounts: z.tuple([
        z.object({
          workersInvocationsAdaptive: z
            .array(z.object({ sum: z.object({ requests: metric, errors: metric }) }))
            .max(1),
        }),
      ]),
    }),
  }),
});

const workerMetricsQuery = `query WorkerErrors(
  $accountTag: string!, $scriptName: string!, $start: Time!, $end: Time!
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(
        limit: 1
        filter: { scriptName: $scriptName, datetime_geq: $start, datetime_leq: $end }
      ) { sum { requests errors } }
    }
  }
}`;

async function workerErrors(
  { accountTag, scriptName, token }: AlertSettings,
  tick: number,
): Promise<string | null> {
  const end = tick - 5 * minute;
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      query: workerMetricsQuery,
      variables: {
        accountTag,
        scriptName,
        start: new Date(end - 30 * minute).toISOString(),
        end: new Date(end).toISOString(),
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Analytics request failed");
  const { data } = analytics.parse(await response.json());
  const totals = data.viewer.accounts[0].workersInvocationsAdaptive[0]?.sum;
  if (!totals) return null;
  const { errors, requests } = totals;
  if (errors > requests) throw new Error("Invalid invocation totals");
  return errors >= 5 && errors * 20 >= requests
    ? `Cloudflare reported ${errors} Worker runtime errors across ${requests} invocations in 30 minutes.`
    : null;
}

async function deliveryUsage({ accountTag, environment, token }: AlertSettings) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountTag}/analytics_engine/sql`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: `SELECT 1 AS exceeded, toStartOfMonth(timestamp) AS usage_month
        FROM ownkey_delivery_${environment}
        WHERE timestamp >= toStartOfMonth(now() - INTERVAL '1' DAY)
        GROUP BY index1, usage_month
        HAVING argMax(double2, timestamp) > 0
          AND sumIf(_sample_interval, blob2 = 'GET' AND double1 IN (200.0, 206.0))
            >= argMax(double2, timestamp)
        LIMIT 1
        FORMAT JSON`,
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw new Error("Delivery usage query failed");
  const { data } = z
    .object({ data: z.array(z.object({ exceeded: z.literal(1) })).max(1) })
    .parse(await response.json());
  return data.length
    ? "A hosted seller reached the monthly download request alert threshold. Review release delivery usage in Cloudflare."
    : null;
}

async function failedEvents(db: D1Database, since: number, tick: number): Promise<string | null> {
  const [row] = await drizzle(db)
    .select({ total: count() })
    .from(providerEvents)
    .where(
      and(
        eq(providerEvents.status, "failed"),
        gte(providerEvents.updatedAt, new Date(since).toISOString()),
        lt(providerEvents.updatedAt, new Date(tick).toISOString()),
      ),
    );
  return row?.total
    ? `Found ${row.total} failed provider ${row.total === 1 ? "event" : "events"}. Review Events in Ownkey.`
    : null;
}

export async function observeOperationalSignal(
  env: AlertEnv,
  source: ObservedSignal,
): Promise<void> {
  if (!alertConfiguration(env)) return;
  try {
    await env.FILES.put(`${prefix}observed/${source}`, "");
  } catch {
    log("error", "operational_alert_observation_failed", { source });
  }
}

async function backupFailed(
  env: AlertEnv & BackupEnv,
  since: number,
  tick: number,
  today: Date,
): Promise<string | null> {
  const text = "The daily D1 backup failed. Review the backup Workflow and private R2 bucket.";
  const observation = await env.FILES.head(`${prefix}observed/d1_backup_failed`);
  const seen = observation?.uploaded.getTime();
  if (seen !== undefined && seen >= since && seen < tick) return text;

  const scheduled = new Date(today);
  if (scheduled.getTime() >= tick) scheduled.setUTCDate(scheduled.getUTCDate() - 1);
  const scheduledTime = scheduled.getTime();
  if (scheduledTime < since) return null;

  try {
    const instance = await env.D1_BACKUP_WORKFLOW.get(
      backupId(scheduled.toISOString().slice(0, 10)),
    );
    const { status } = await instance.status();
    return status === "errored" || status === "terminated" ? text : null;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("instance.not_found")) throw error;
    if (scheduledTime + cronGrace > tick) return null;
    const uploaded = Date.parse(env.D1_BACKUP_VERSION.timestamp);
    if (uploaded + cronGrace <= scheduledTime) return text;
    const expected = await env.FILES.get(expectedBackupKey);
    return (await expected?.text()) === scheduled.toISOString() ? text : null;
  }
}

async function rememberExpectedBackup(env: AlertEnv, tick: number, today: Date): Promise<void> {
  const scheduled = today.getTime();
  const uploaded = Date.parse(env.D1_BACKUP_VERSION.timestamp);
  if (!(tick >= scheduled - cronGrace && tick < scheduled && uploaded + cronGrace <= scheduled)) {
    return;
  }
  try {
    await env.FILES.put(expectedBackupKey, today.toISOString());
  } catch {
    log("error", "operational_alert_observation_failed", { source: "d1_backup_failed" });
  }
}

async function deadLetters(
  env: AlertEnv,
  source: DeadLetter,
  binding: Pick<Queue, "metrics">,
  since: number,
  tick: number,
): Promise<string | null> {
  const [observation, metrics] = await Promise.allSettled([
    env.FILES.head(`${prefix}observed/${source}`),
    binding.metrics(),
  ]);
  if (observation.status === "rejected" || metrics.status === "rejected") {
    log("error", "operational_alert_dlq_check_failed", { source });
  }
  const seen =
    observation.status === "fulfilled" ? observation.value?.uploaded.getTime() : undefined;
  const backlog = metrics.status === "fulfilled" ? metrics.value.backlogCount : undefined;
  const recentlyObserved = seen !== undefined && seen >= since && seen < tick;
  if (!recentlyObserved && !(backlog !== undefined && backlog > 0)) return null;
  const queue = source === "provider_dlq" ? "provider event" : "email";
  return `The ${queue} dead-letter queue contains or recently received messages. Review Queues in Cloudflare.`;
}

function writeCheckpoint(bucket: R2Bucket, key: string, state: Checkpoint, etag?: string) {
  return bucket.put(key, JSON.stringify({ ...state, revision: crypto.randomUUID() }), {
    onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
  });
}

async function paidCheckoutWithoutAccess(
  db: D1Database,
  environment: AlertSettings["environment"],
  tick: number,
): Promise<string | null> {
  const orm = drizzle(db);
  const mode = environment === "production" ? "live" : "sandbox";
  const before = new Date(tick - paidAccessGrace).toISOString();
  const text =
    "A confirmed Ownkey checkout still has no license. Review paid checkouts and provider events.";
  const fullyRefunded = orm
    .select({ payment: refunds.paymentId })
    .from(refunds)
    .where(eq(refunds.paymentId, payments.id))
    .groupBy(refunds.paymentId)
    .having(sql`sum(${refunds.amount}) >= ${payments.amount}`);

  const [missing] = await orm
    .select({ found: sql<number>`1` })
    .from(payments)
    .innerJoin(checkouts, eq(payments.checkoutId, checkouts.id))
    .innerJoin(connections, eq(payments.connectionId, connections.id))
    .where(
      and(
        eq(connections.mode, mode),
        eq(connections.provider, "polar"),
        eq(payments.kind, "new"),
        eq(checkouts.kind, "new"),
        eq(checkouts.status, "paid"),
        isNull(payments.licenseId),
        isNull(salesOnlyPlanId()),
        isNull(checkouts.licenseId),
        lt(payments.paidAt, before),
        notExists(fullyRefunded),
      ),
    )
    .limit(1);
  if (missing) return text;

  const body = sql`case when json_valid(${providerEvents.body}) then ${providerEvents.body} end`;
  const localId = sql<string | null>`json_extract(${body}, '$.data.metadata.ownkey_checkout_id')`;
  const providerId = sql<string | null>`json_extract(${body}, '$.data.checkout_id')`;
  const orderId = sql<string | null>`json_extract(${body}, '$.data.id')`;
  const recordedPayment = orm
    .select({ found: sql<number>`1` })
    .from(payments)
    .where(
      and(
        eq(payments.connectionId, providerEvents.connectionId),
        eq(payments.externalPaymentId, orderId),
      ),
    );
  const eligibleCheckouts = () => orm.select({ found: sql<number>`1` }).from(checkouts);
  const matchingCheckout = and(
    eq(checkouts.connectionId, providerEvents.connectionId),
    eq(checkouts.sellerId, providerEvents.sellerId),
    eq(checkouts.kind, "new"),
    isNull(checkouts.licenseId),
  );
  const refundEvent = alias(providerEvents, "refund_event");
  const refundBody = sql`case when json_valid(${refundEvent.body}) then ${refundEvent.body} end`;
  const providerRefund = orm
    .select({ found: sql<number>`1` })
    .from(refundEvent)
    .where(
      and(
        eq(refundEvent.connectionId, providerEvents.connectionId),
        eq(refundEvent.type, "order.refunded"),
        sql`json_extract(${refundBody}, '$.data.id') = ${orderId}`,
        sql`json_type(${refundBody}, '$.data.refunded_amount') = 'integer'`,
        sql`json_type(${refundBody}, '$.data.net_amount') = 'integer'`,
        sql`json_extract(${refundBody}, '$.data.refunded_amount') > 0`,
        sql`json_extract(${refundBody}, '$.data.refunded_amount') >= json_extract(${refundBody}, '$.data.net_amount')`,
      ),
    );
  const [unprocessed] = await orm
    .select({ found: sql<number>`1` })
    .from(providerEvents)
    .innerJoin(connections, eq(providerEvents.connectionId, connections.id))
    .where(
      and(
        eq(connections.mode, mode),
        eq(connections.provider, "polar"),
        eq(providerEvents.type, "order.paid"),
        inArray(providerEvents.status, ["pending", "failed"]),
        lt(providerEvents.receivedAt, before),
        or(
          exists(
            eligibleCheckouts().where(
              and(
                eq(checkouts.id, localId),
                matchingCheckout,
                or(isNull(providerId), eq(checkouts.externalCheckoutId, providerId)),
              ),
            ),
          ),
          and(
            isNull(localId),
            exists(
              eligibleCheckouts().where(
                and(eq(checkouts.externalCheckoutId, providerId), matchingCheckout),
              ),
            ),
          ),
        ),
        sql`json_type(${body}, '$.data.paid') = 'true'`,
        sql`json_extract(${body}, '$.data.billing_reason') in ('purchase', 'subscription_create')`,
        sql`json_type(${body}, '$.data.id') = 'text' and length(${orderId}) > 0`,
        notExists(recordedPayment),
        notExists(providerRefund),
      ),
    )
    .limit(1);
  return unprocessed ? text : null;
}

async function alert(
  env: AlertEnv,
  { to, from, environment, mailer }: AlertSettings & { mailer: SendEmail },
  source: Alert,
  tick: number,
  now: number,
  sample: (since: number) => Promise<string | null>,
  recoveryMessage?: string,
) {
  try {
    const key = `${prefix}checkpoint/${source}`;
    const stored = await env.FILES.get(key);
    const state = stored
      ? checkpoint.parse(await stored.json())
      : { sentThrough: 0, leaseUntil: 0 };
    if (state.leaseUntil > now) return;
    if (!recoveryMessage && state.sentThrough && tick < state.sentThrough + cooldown) return;
    if (recoveryMessage && tick <= state.sentThrough) return;

    const text = await sample(Math.max(state.sentThrough, tick - lookback));
    const incidentOpen = text !== null;
    if (
      recoveryMessage &&
      incidentOpen &&
      state.lastOpenedAt &&
      tick < state.lastOpenedAt + cooldown
    ) {
      return;
    }
    const message = recoveryMessage && !incidentOpen && state.incidentOpen ? recoveryMessage : text;
    if (!message || (recoveryMessage && incidentOpen === Boolean(state.incidentOpen))) return;
    // Cron invocations have a 15-minute wall time limit, shorter than the lease.
    const claim = await writeCheckpoint(
      env.FILES,
      key,
      { ...state, leaseUntil: now + cooldown },
      stored?.etag,
    );
    if (!claim) return;

    try {
      log("warn", "operational_alert", { source, text: message });
      const sent = await sendMail(mailer, env.EMAIL_QUOTA.getByName("operators").reserveAlert(), {
        to,
        from,
        subject: `Ownkey ${environment} alert`,
        text: message,
      });
      if (!sent) throw new Error("email capacity unavailable");
    } catch {
      log("error", "operational_alert_delivery_failed", { source });
      // Back off per signal, but keep sampling the 30-minute runtime error window.
      const failures = (state.failures ?? 0) + 1;
      const retryAt =
        source === "worker_errors"
          ? tick + 30 * minute
          : now + Math.min(2 ** (failures - 3), 4) * cooldown;
      const leaseUntil = failures < 3 ? 0 : retryAt;
      await writeCheckpoint(env.FILES, key, { ...state, failures, leaseUntil }, claim.etag);
      return;
    }
    await writeCheckpoint(
      env.FILES,
      key,
      {
        sentThrough: tick,
        leaseUntil: 0,
        incidentOpen: recoveryMessage ? incidentOpen : undefined,
        lastOpenedAt: recoveryMessage && incidentOpen ? tick : state.lastOpenedAt,
      },
      claim.etag,
    );
  } catch {
    log("error", "operational_alert_check_failed", { source });
  }
}

export async function checkOperationalAlerts(
  env: AlertEnv & BackupEnv,
  tick: number,
  now = Date.now(),
) {
  const config = alertConfiguration(env);
  if (!config) return;
  const backupToday = new Date(tick);
  backupToday.setUTCHours(3, 5, 0, 0);
  await Promise.all([
    (async () => {
      const crossings = await emailQuota(env).crossings();
      await Promise.all(
        (Object.keys(emailAlerts) as (keyof typeof emailAlerts)[]).map(async (source) => {
          const at = crossings[source];
          if (at === undefined) return;
          // A delayed Cron can already see a newer crossing. Cover it in this checkpoint.
          await alert(env, config, source, Math.max(tick, at + 1), now, async (since) =>
            at >= since ? emailAlerts[source] : null,
          );
        }),
      );
    })().catch(() => log("error", "email_budget_check_failed")),
    alert(env, config, "provider_events_failed", tick, now, (since) =>
      failedEvents(env.DB, since, tick),
    ),
    alert(
      env,
      config,
      "paid_checkout_without_access",
      tick,
      now,
      () => paidCheckoutWithoutAccess(env.DB, config.environment, tick),
      "No confirmed Ownkey checkouts are waiting for a license past the grace period.",
    ),
    alert(env, config, "provider_dlq", tick, now, (since) =>
      deadLetters(env, "provider_dlq", config.providerDlq, since, tick),
    ),
    alert(env, config, "email_dlq", tick, now, (since) =>
      deadLetters(env, "email_dlq", config.emailDlq, since, tick),
    ),
    alert(env, config, "worker_errors", tick, now, () => workerErrors(config, tick)),
    ...(tick % (24 * cooldown) === 20 * minute
      ? [alert(env, config, "delivery_usage", tick, now, () => deliveryUsage(config))]
      : []),
    ...(backupEnabled(env)
      ? [
          rememberExpectedBackup(env, tick, backupToday),
          alert(env, config, "d1_backup_failed", tick, now, (since) =>
            backupFailed(env, since, tick, backupToday),
          ),
        ]
      : []),
  ]);
}
