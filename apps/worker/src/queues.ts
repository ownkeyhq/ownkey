import {
  afterPolarOrder,
  applyPaddleClassicAlert,
  applyPolarEvent,
  applyWebhook,
  deliverEmail,
  deliverSignupLink,
  enqueueEmails,
  insertedNoticeIds,
  lemonSqueezyFor,
  log,
  type MailMessage,
  markDeadEmails,
  type NoticeInsertRow,
  PermanentError,
  PermanentMailError,
  parsePaddleClassicAlert,
  parsePolarWebhook,
  parseWebhook,
  pruneSignupLinks,
  reconcileLemonSqueezy,
  requeueStaleEmails,
  sendDueLicenseNotices,
  statement,
  sweepEddSnapshots,
  sweepStorageReservations,
} from "@ownkey/core";
import { connectionColumns, connections, providerEvents } from "@ownkey/core/db/schema";
import { and, eq, lt, ne, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { checkOperationalAlerts, observeOperationalSignal } from "./alerts";
import { backgroundContext } from "./background";
import { backupCron, scheduleBackup } from "./backup";
import { mailOf, signupEnabled } from "./context";

type EventMessage = { eventId: string };

const pendingAfterMs = 10 * 60 * 1000;
const bodyKeptMs = 90 * 24 * 60 * 60 * 1000;
const dailyCron = "0 3 * * *";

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

async function applyEvent(env: Env, eventId: string, waitUntil: (p: Promise<unknown>) => void) {
  const db = drizzle(env.DB);
  const [row] = await db
    .select({ event: providerEvents, connection: connectionColumns })
    .from(providerEvents)
    .innerJoin(connections, eq(connections.id, providerEvents.connectionId))
    .where(eq(providerEvents.id, eventId))
    .limit(1);
  if (!row || row.event.status === "processed") return;
  const now = new Date().toISOString();
  const processed = (condition: SQL = sql`1`) =>
    statement(
      env.DB,
      sql`UPDATE provider_events
        SET status = 'processed', processed_at = ${now}, attempts = attempts + 1, error = NULL, updated_at = ${now}
        WHERE id = ${eventId} AND status <> 'processed' AND (${condition})`,
    );
  const ctx = backgroundContext(env, row.connection.sellerId, waitUntil);
  if (row.connection.provider === "paddle_classic") {
    const event = parsePaddleClassicAlert(JSON.parse(row.event.body ?? "null"));
    if (!event) throw new PermanentError("the stored body is not a Paddle Classic alert");
    const { statements, renewalPersisted, adjustmentAllowed } = await applyPaddleClassicAlert(
      ctx,
      row.connection,
      event,
    );
    const completed = adjustmentAllowed ?? renewalPersisted;
    const results = await env.DB.batch<NoticeInsertRow>([...statements, processed(completed)]);
    await enqueueEmails(ctx, insertedNoticeIds(results));
    if (completed && !results.at(-1)?.meta.changes) {
      const [current] = await db
        .select({ status: providerEvents.status })
        .from(providerEvents)
        .where(eq(providerEvents.id, eventId))
        .limit(1);
      if (current?.status !== "processed") {
        if (adjustmentAllowed) {
          throw new PermanentError("Paddle Classic adjustment needs historical reconciliation");
        }
        throw new Error("Paddle Classic renewal is waiting for its payment to be recorded");
      }
    }
    return;
  }
  if (row.connection.provider === "polar") {
    const event = parsePolarWebhook(row.event.body ?? "");
    if (event === null) throw new PermanentError("the stored body is not a Polar webhook");
    const applied = await applyPolarEvent(ctx, row.connection, event);
    if (!applied.followUp) {
      const completed = applied.failure
        ? failed(env, eventId, applied.failure, now)
        : processed(applied.processedWhen);
      const results = await env.DB.batch<NoticeInsertRow>([...applied.statements, completed]);
      await enqueueEmails(ctx, insertedNoticeIds(results));
      if (applied.processedWhen && !results.at(-1)?.meta.changes) {
        const current = await db
          .select({ status: providerEvents.status })
          .from(providerEvents)
          .where(eq(providerEvents.id, eventId))
          .get();
        if (current?.status !== "processed") {
          throw new Error("Polar migration match changed before linking");
        }
      }
      return;
    }
    if (applied.statements.length > 0) await env.DB.batch(applied.statements);
    await afterPolarOrder(ctx, row.connection, applied.followUp);
    await processed().run();
    return;
  }
  if (row.connection.provider !== "lemonsqueezy") {
    throw new PermanentError("the connection does not support provider webhooks");
  }
  const event = parseWebhook(row.event.body ?? "");
  if (event === null) throw new PermanentError("the stored body is not a Lemon Squeezy webhook");
  const statements = await applyWebhook(
    ctx,
    row.connection,
    () => lemonSqueezyFor(ctx, row.connection),
    event,
  );
  const results = await env.DB.batch<NoticeInsertRow>([...statements, processed()]);
  await enqueueEmails(ctx, insertedNoticeIds(results));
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
        and(eq(providerEvents.id, message.body.eventId), ne(providerEvents.status, "processed")),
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

async function consumeEmails(batch: MessageBatch, env: Env, ctx: ExecutionContext): Promise<void> {
  for (const message of batch.messages) {
    if (!isMailMessage(message.body)) {
      log("error", "malformed email message", { queue: batch.queue, messageId: message.id });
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
      message.retry({ delaySeconds: Math.min(60 * 2 ** (message.attempts - 1), 1800) });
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

export async function queue(batch: MessageBatch, env: Env, ctx: ExecutionContext): Promise<void> {
  const consumers: Record<
    string,
    (batch: MessageBatch, env: Env, ctx: ExecutionContext) => Promise<void>
  > = {
    [`ownkey-events-${env.ENVIRONMENT}`]: consumeEvents,
    [`ownkey-events-dlq-${env.ENVIRONMENT}`]: consumeDeadEvents,
    [`ownkey-email-${env.ENVIRONMENT}`]: consumeEmails,
    [`ownkey-email-dlq-${env.ENVIRONMENT}`]: consumeDeadEmails,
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

async function reconcile(env: Env, ctx?: ExecutionContext): Promise<void> {
  const requeued = await requeueStaleEmails(
    backgroundContext(env, "", (p) => ctx?.waitUntil(p)),
    pendingAfterMs,
  );
  if (requeued > 0) log("info", "re-enqueued queued emails", { count: requeued });
  const db = drizzle(env.DB);
  const now = Date.now();
  const stale = await db
    .select({ id: providerEvents.id })
    .from(providerEvents)
    .where(
      and(
        eq(providerEvents.status, "pending"),
        eq(providerEvents.attempts, 0),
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
  env: Env,
  ctx?: ExecutionContext,
): Promise<void> {
  if (controller.cron === dailyCron) {
    const results = await Promise.allSettled([
      Promise.resolve().then(() =>
        sendDueLicenseNotices(
          backgroundContext(env, "", (p) => ctx?.waitUntil(p)),
          controller.scheduledTime,
        ),
      ),
      recordDailyUsage(env.DB, controller.scheduledTime),
      Promise.resolve().then(() =>
        reconcileLemonSqueezy(
          backgroundContext(env, "", (p) => ctx?.waitUntil(p)),
          controller.scheduledTime,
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
    sweepStorageReservations(env.DB, env.FILES),
    sweepEddSnapshots({ db: drizzle(env.DB), files: env.FILES }, new Date()),
  ]);
  if (alerts.status === "rejected") log("error", "operational_alert_job_failed");
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}
