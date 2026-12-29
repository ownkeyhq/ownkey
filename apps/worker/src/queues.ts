import {
  adapterFor,
  applyRefundCancellation,
  applyUsageLimits,
  dailyUsageHour,
  deliverAutomation,
  deliverEmail,
  deliverPush,
  deliverSignupLink,
  enqueueEmails,
  isPushMessage,
  log,
  type MailMessage,
  mailingOptInEvent,
  markDeadEmails,
  PermanentError,
  PermanentMailError,
  PolarHostedBilling,
  type PushMessage,
  parseDeliveryEvent,
  pollPolarDisputes,
  pruneSignupLinks,
  queueAutomation,
  queuePendingPushes,
  reconcileLemonSqueezy,
  reconcilePolarPaymentMoney,
  recordDeliveryEvent,
  refundCancellationEvent,
  refundCancellationKey,
  requeueStaleEmails,
  scheduleAutomation,
  sendDueLicenseNotices,
  sendMailingOptIns,
  statement,
  sweepEddSnapshots,
  sweepSellerExports,
  sweepStorageReservations,
} from "@ownkey/core";
import { connectionColumns, connections, providerEvents } from "@ownkey/core/db/schema";
import { and, eq, exists, lt, ne, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { checkOperationalAlerts, observeOperationalSignal } from "./alerts";
import { backgroundContext } from "./background";
import { backupCron, scheduleBackup } from "./backup";
import {
  hostedPolarOf,
  mailOf,
  sandboxProvidersOnly,
  signupEnabled,
  type WorkerBindings,
} from "./context";

type EventMessage = { eventId: string };

const pendingAfterMs = 10 * 60 * 1000;
const bodyKeptMs = 90 * 24 * 60 * 60 * 1000;
const dailyCron = `0 ${dailyUsageHour} * * *`;
// Below the email queue's max_retries, so a push that keeps failing never reaches the email
// dead-letter queue and its operator alert.
const pushAttempts = 5;

function isEventMessage(body: unknown): body is EventMessage {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { eventId?: unknown }).eventId === "string"
  );
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function failed(env: Env, eventId: string, error: string, now: string) {
  return statement(
    env.DB,
    sql`UPDATE provider_events
      SET status = 'failed', error = ${error}, attempts = attempts + 1, updated_at = ${now}
      WHERE id = ${eventId} AND status <> 'processed'`,
  );
}

function pushQueue(env: Env) {
  return env.EMAIL_QUEUE as Queue<PushMessage>;
}

// A push that cannot be queued must not fail the provider event that recorded it.
async function queuePushes(env: Env, sellerId: string | null, olderThanMs = 0) {
  try {
    await queuePendingPushes(drizzle(env.DB), pushQueue(env), sellerId, new Date(), olderThanMs);
  } catch (error) {
    log("warn", "queueing pushes failed", { error });
  }
}

async function applyEvent(env: Env, eventId: string, waitUntil: (p: Promise<unknown>) => void) {
  const db = drizzle(env.DB);
  const [row] = await db
    .select({ event: providerEvents, connection: connectionColumns })
    .from(providerEvents)
    .innerJoin(connections, eq(connections.id, providerEvents.connectionId))
    .where(
      and(
        eq(providerEvents.id, eventId),
        sandboxProvidersOnly(env) ? eq(connections.mode, "sandbox") : undefined,
      ),
    )
    .limit(1);
  if (!row || row.event.status === "processed") return;
  const now = new Date().toISOString();
  const processed = (condition: SQL = sql`1`, at = now) =>
    statement(
      env.DB,
      sql`UPDATE provider_events
        SET status = 'processed', processed_at = ${at}, attempts = attempts + 1, error = NULL, updated_at = ${at}
        WHERE id = ${eventId} AND status <> 'processed' AND (${condition})`,
    );
  const ctx = backgroundContext(env, row.connection.sellerId, waitUntil);
  if (
    row.event.type === refundCancellationEvent &&
    row.event.externalEventId.startsWith(refundCancellationKey)
  ) {
    await applyRefundCancellation(ctx, row.connection, row.event.body);
    await processed(sql`1`, new Date().toISOString()).run();
    return;
  }
  // A replay lands here too. The scheduled job sends it.
  if (row.event.type === mailingOptInEvent) return;
  const { webhook } = adapterFor(row.connection);
  if (!webhook) throw new PermanentError("the connection does not support provider webhooks");
  await webhook.apply(ctx, row.connection, row.event.body, {
    processed,
    failed: (error) => failed(env, eventId, error, now),
    status: async () =>
      (
        await db
          .select({ status: providerEvents.status })
          .from(providerEvents)
          .where(eq(providerEvents.id, eventId))
          .get()
      )?.status,
  });
  await queuePushes(env, row.connection.sellerId);
  waitUntil(
    queueAutomation(ctx, row.connection.sellerId).catch(() =>
      log("warn", "Automation queue unavailable"),
    ),
  );
}

async function consumeEvents(batch: MessageBatch, env: Env, ctx: ExecutionContext): Promise<void> {
  const db = drizzle(env.DB);
  for (const message of batch.messages) {
    if (!isEventMessage(message.body)) {
      log("error", "malformed event message", { queue: batch.queue, messageId: message.id });
      message.ack();
      continue;
    }
    const { eventId } = message.body;
    if (eventId.startsWith("whd_")) {
      try {
        await deliverAutomation(
          backgroundContext(env, "", (p) => ctx.waitUntil(p)),
          eventId,
        );
      } catch {
        // The outbox lease expires even if the consumer loses its D1 connection.
        log("warn", "Automation delivery interrupted", { eventId });
      }
      message.ack();
      continue;
    }
    try {
      await applyEvent(env, eventId, (p) => ctx.waitUntil(p));
      message.ack();
    } catch (error) {
      const now = new Date().toISOString();
      if (error instanceof PermanentError) {
        await failed(env, eventId, messageOf(error), now).run();
        message.ack();
        continue;
      }
      log("warn", "event apply failed", { eventId, error });
      await db
        .update(providerEvents)
        .set({
          attempts: sql`${providerEvents.attempts} + 1`,
          error: messageOf(error),
          updatedAt: now,
        })
        .where(and(eq(providerEvents.id, eventId), ne(providerEvents.status, "processed")));
      message.retry({ delaySeconds: Math.min(30 * 2 ** (message.attempts - 1), 900) });
    }
  }
}

async function consumeDeadEvents(batch: MessageBatch, env: Env): Promise<void> {
  const db = drizzle(env.DB);
  const sandboxConnection = db
    .select({ id: connections.id })
    .from(connections)
    .where(and(eq(connections.id, providerEvents.connectionId), eq(connections.mode, "sandbox")));
  for (const message of batch.messages) {
    if (!isEventMessage(message.body)) {
      log("error", "malformed dead-lettered event message", {
        queue: batch.queue,
        messageId: message.id,
      });
      message.ack();
      continue;
    }
    await db
      .update(providerEvents)
      .set({
        status: "failed",
        error: sql`coalesce(${providerEvents.error}, 'dead-lettered')`,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(providerEvents.id, message.body.eventId),
          ne(providerEvents.status, "processed"),
          sandboxProvidersOnly(env) ? exists(sandboxConnection) : undefined,
        ),
      );
    message.ack();
  }
}

function isMailMessage(body: unknown): body is MailMessage {
  if (typeof body !== "object" || body === null) return false;
  const message = body as Record<string, unknown>;
  if ("signupId" in message) {
    return typeof message.signupId === "string" && typeof message.sealedLink === "string";
  }
  return (
    typeof message.emailId === "string" &&
    (message.sealedLink === undefined || typeof message.sealedLink === "string")
  );
}

async function consumeEmails(
  batch: MessageBatch,
  env: WorkerBindings,
  ctx: ExecutionContext,
): Promise<void> {
  for (const message of batch.messages) {
    if (isPushMessage(message.body)) {
      try {
        await deliverPush(
          backgroundContext(env, "", (p) => ctx.waitUntil(p)),
          pushQueue(env),
          message.body,
        );
        message.ack();
      } catch (error) {
        log("warn", "push delivery failed", { error, attempts: message.attempts });
        if (message.attempts >= pushAttempts) message.ack();
        else message.retry({ delaySeconds: Math.min(60 * 2 ** (message.attempts - 1), 1800) });
      }
      continue;
    }
    if (!isMailMessage(message.body)) {
      log("error", "malformed email message", { queue: batch.queue, messageId: message.id });
      message.ack();
      continue;
    }
    if (!env.EMAIL) {
      message.ack();
      continue;
    }
    const mail = message.body;
    try {
      if ("signupId" in mail) {
        if (signupEnabled(env)) {
          await deliverSignupLink(
            {
              d1: env.DB,
              now: () => new Date(),
              linkKey: env.CREDENTIALS_KEY ?? "",
              ...mailOf(env),
            },
            mail,
          );
        }
      } else {
        await deliverEmail(
          backgroundContext(env, "", (p) => ctx.waitUntil(p)),
          mail,
        );
      }
      message.ack();
    } catch (error) {
      if (error instanceof PermanentMailError) {
        message.ack();
        continue;
      }
      // Keep the 1, 3 and 7 minute retries. Signup can then retry at 10:30 and 14:00 before expiry.
      const maxDelay = "signupId" in mail && message.attempts >= 4 ? 210 : 1800;
      message.retry({ delaySeconds: Math.min(60 * 2 ** (message.attempts - 1), maxDelay) });
    }
  }
}

async function consumeDeadEmails(batch: MessageBatch, env: Env, ctx: ExecutionContext) {
  const ids = batch.messages.flatMap((m) =>
    isMailMessage(m.body) && "emailId" in m.body ? [m.body.emailId] : [],
  );
  await markDeadEmails(
    backgroundContext(env, "", (p) => ctx.waitUntil(p)),
    ids,
  );
  for (const message of batch.messages) message.ack();
}

async function consumeDeliveryEvents(batch: MessageBatch, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const event = parseDeliveryEvent(message.body);
    if (event === null) {
      log("error", "malformed email delivery event", { queue: batch.queue, messageId: message.id });
      message.ack();
      continue;
    }
    try {
      await recordDeliveryEvent(env.DB, event);
      message.ack();
    } catch (error) {
      log("warn", "email delivery event was not recorded", { error, attempts: message.attempts });
      message.retry({ delaySeconds: Math.min(60 * 2 ** (message.attempts - 1), 1800) });
    }
  }
}

export async function queue(batch: MessageBatch, env: Env, ctx: ExecutionContext): Promise<void> {
  const consumers: Record<
    string,
    (batch: MessageBatch, env: WorkerBindings, ctx: ExecutionContext) => Promise<void>
  > = {
    [`ownkey-events-${env.ENVIRONMENT}`]: consumeEvents,
    [`ownkey-events-dlq-${env.ENVIRONMENT}`]: consumeDeadEvents,
    [`ownkey-email-${env.ENVIRONMENT}`]: consumeEmails,
    [`ownkey-email-dlq-${env.ENVIRONMENT}`]: consumeDeadEmails,
    [`ownkey-email-events-${env.ENVIRONMENT}`]: consumeDeliveryEvents,
  };
  const consume = consumers[batch.queue];
  if (consume === undefined) throw new Error(`no consumer for queue ${batch.queue}`);
  const deadLetter =
    consume === consumeDeadEvents
      ? "provider_dlq"
      : consume === consumeDeadEmails
        ? "email_dlq"
        : null;
  if (deadLetter && batch.messages.length > 0) {
    ctx.waitUntil(observeOperationalSignal(env, deadLetter));
  }
  await consume(batch, env, ctx);
}

async function reconcile(env: WorkerBindings, ctx?: ExecutionContext): Promise<void> {
  if (env.EMAIL) {
    const requeued = await requeueStaleEmails(
      backgroundContext(env, "", (p) => ctx?.waitUntil(p)),
      pendingAfterMs,
    );
    if (requeued > 0) log("info", "re-enqueued queued emails", { count: requeued });
  }
  await queuePushes(env, null, pendingAfterMs);
  const db = drizzle(env.DB);
  const now = Date.now();
  const stale = await db
    .select({ id: providerEvents.id })
    .from(providerEvents)
    .innerJoin(connections, eq(connections.id, providerEvents.connectionId))
    .where(
      and(
        eq(providerEvents.status, "pending"),
        eq(providerEvents.attempts, 0),
        ne(providerEvents.type, mailingOptInEvent),
        sandboxProvidersOnly(env) ? eq(connections.mode, "sandbox") : undefined,
        lt(providerEvents.receivedAt, new Date(now - pendingAfterMs).toISOString()),
      ),
    )
    .limit(100);
  if (stale.length > 0) {
    await env.EVENTS.sendBatch(stale.map((row) => ({ body: { eventId: row.id } })));
    log("info", "re-enqueued pending events", { count: stale.length });
  }
  await db
    .update(providerEvents)
    .set({ body: null, updatedAt: new Date(now).toISOString() })
    .where(
      and(
        eq(providerEvents.status, "processed"),
        lt(providerEvents.receivedAt, new Date(now - bodyKeptMs).toISOString()),
        sql`${providerEvents.body} IS NOT NULL`,
      ),
    );
  await pruneSignupLinks(env.DB, new Date(now));
}

async function recordDailyUsage(db: D1Database, scheduledTime: number): Promise<void> {
  const now = new Date(scheduledTime).toISOString();
  const day = now.slice(0, 10);
  await statement(
    db,
    sql`INSERT INTO usage_daily (id, seller_id, date, valid_licenses)
      SELECT COALESCE(
        (SELECT u.id FROM usage_daily u WHERE u.seller_id = s.id AND u.date = ${day} LIMIT 1),
        'usd_' || s.id || '_' || ${day}
      ), s.id, ${day}, count(l.id)
      FROM sellers s
      LEFT JOIN licenses l ON l.seller_id = s.id
        AND l.source <> 'trial'
        AND l.disabled_at IS NULL
        AND (l.paid_until IS NULL OR julianday(l.paid_until) > julianday(${now}))
      GROUP BY s.id
      ON CONFLICT (id) DO UPDATE SET
        valid_licenses = excluded.valid_licenses,
        updated_at = excluded.updated_at`,
  ).run();
}

export async function scheduled(
  controller: ScheduledController,
  env: WorkerBindings,
  ctx?: ExecutionContext,
): Promise<void> {
  const providerMode = sandboxProvidersOnly(env) ? "sandbox" : undefined;
  if (controller.cron === dailyCron) {
    const results = await Promise.allSettled([
      ...(env.EMAIL
        ? [
            Promise.resolve().then(() =>
              sendDueLicenseNotices(
                backgroundContext(env, "", (p) => ctx?.waitUntil(p)),
                controller.scheduledTime,
              ),
            ),
          ]
        : []),
      (async () => {
        await recordDailyUsage(env.DB, controller.scheduledTime);
        const config = hostedPolarOf(env);
        const ids = await applyUsageLimits(
          env.DB,
          controller.scheduledTime,
          config ? new PolarHostedBilling(config, (input, init) => fetch(input, init)) : undefined,
        );
        if (env.EMAIL) await enqueueEmails(mailOf(env), ids);
      })(),
      Promise.resolve().then(() =>
        reconcileLemonSqueezy(
          backgroundContext(env, "", (p) => ctx?.waitUntil(p)),
          controller.scheduledTime,
          providerMode,
        ),
      ),
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    return;
  }
  if (controller.cron === backupCron) {
    try {
      await scheduleBackup(controller, env);
    } catch (error) {
      await observeOperationalSignal(env, "d1_backup_failed");
      throw error;
    }
    return;
  }
  const [alerts, ...results] = await Promise.allSettled([
    checkOperationalAlerts(env, controller.scheduledTime),
    reconcile(env, ctx),
    Promise.resolve().then(() =>
      scheduleAutomation(
        backgroundContext(env, "", (p) => ctx?.waitUntil(p)),
        controller.scheduledTime,
      ),
    ),
    Promise.resolve().then(() =>
      pollPolarDisputes(
        backgroundContext(env, "", (p) => ctx?.waitUntil(p)),
        providerMode,
      ),
    ),
    Promise.resolve().then(() =>
      reconcilePolarPaymentMoney(
        backgroundContext(env, "", (p) => ctx?.waitUntil(p)),
        providerMode,
      ).catch(() => log("warn", "Polar payment money job failed")),
    ),
    ...(providerMode === undefined
      ? [
          Promise.resolve().then(() =>
            sendMailingOptIns(backgroundContext(env, "", (p) => ctx?.waitUntil(p))),
          ),
        ]
      : []),
    sweepStorageReservations(env.DB, env.FILES),
    sweepEddSnapshots({ db: drizzle(env.DB), files: env.FILES }, new Date()),
    sweepSellerExports(env.FILES, new Date(controller.scheduledTime)),
  ]);
  if (alerts.status === "rejected") log("error", "operational_alert_job_failed");
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}
