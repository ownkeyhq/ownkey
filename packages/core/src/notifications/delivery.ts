import { and, eq, getTableColumns, gt, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { subscriptionRenewability } from "../billing/checkouts";
import {
  connections,
  notifications,
  pushSubscriptions,
  sellerUsers,
  subscriptions,
} from "../db/schema";
import { statement } from "../licenses/ledger";
import { salesOnlyPlanId } from "../licenses/sales-only";
import { log } from "../log";
import type { Db, OpContext } from "../ops/context";
import { lemonSqueezyAdapter } from "../providers/lemonsqueezy/adapter";
import { type PushResult, type PushTarget, sendPush, type VapidKeys, vapidKeys } from "./web-push";

type NotificationKind = (typeof notifications.$inferSelect)["kind"];

export type PushMessage = { notificationId: string; deviceId?: string };

export type PushContext = Pick<OpContext, "db" | "d1" | "fetch" | "now" | "appOrigin"> & {
  vapidPrivateKey?: string | undefined;
};

export class RetryPush extends Error {}

export function isPushMessage(body: unknown): body is PushMessage {
  if (typeof body !== "object" || body === null) return false;
  const message = body as Record<string, unknown>;
  return (
    typeof message.notificationId === "string" &&
    (message.deviceId === undefined || typeof message.deviceId === "string")
  );
}

const eventSetting = {
  sale: "notifySales",
  renewal: "notifyRenewals",
  refund: "notifyRefunds",
  chargeback: "notifyRefunds",
  subscription_canceled: "notifySubscriptions",
  renewal_failed: "notifySubscriptions",
} as const satisfies Record<NotificationKind, keyof typeof sellerUsers.$inferSelect>;

const titles: Record<NotificationKind, string> = {
  sale: "New sale",
  renewal: "Renewal",
  refund: "Refund",
  chargeback: "Chargeback",
  subscription_canceled: "Subscription canceled",
  renewal_failed: "Renewal failed",
};

export interface NotificationView {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  url: string;
  amount: number | null;
  currency: string | null;
  created_at: string;
  read_at: string | null;
}

interface ViewRow {
  id: string;
  kind: NotificationKind;
  amount: number | null;
  currency: string | null;
  created_at: string;
  read_at: string | null;
  payment_id: string | null;
  license_id: string | null;
  customer_id: string | null;
  customer_email: string | null;
  customer_name: string | null;
  product_name: string | null;
  plan_name: string | null;
}

function formatAmount(amount: number | null, currency: string | null): string | null {
  if (amount === null || currency === null) return null;
  try {
    const formatter = new Intl.NumberFormat("en", { style: "currency", currency });
    const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
    return formatter.format(amount / 10 ** digits);
  } catch {
    return null;
  }
}

function viewOf(row: ViewRow, surface: "dashboard" | "push"): NotificationView {
  const forPush = surface === "push";
  const subscriptionStatus = row.kind === "subscription_canceled" || row.kind === "renewal_failed";
  const amount = forPush && subscriptionStatus ? null : formatAmount(row.amount, row.currency);
  const event = titles[row.kind];
  const amountFirst = forPush && (row.kind === "sale" || row.kind === "renewal");
  const title = (amountFirst ? [amount, event] : [event, amount]).filter(Boolean).join(" · ");
  const customer = forPush
    ? row.customer_name?.trim() || row.customer_email
    : (row.customer_email ?? row.customer_name);
  const product = [row.product_name, row.plan_name].filter(Boolean).join(" - ");
  const url = row.payment_id
    ? `/payments/${row.payment_id}`
    : row.license_id
      ? `/licenses/${row.license_id}`
      : row.customer_id
        ? `/customers/${row.customer_id}`
        : "/overview";
  return {
    id: row.id,
    kind: row.kind,
    title,
    body: [product, customer].filter(Boolean).join(" · "),
    url,
    amount: row.amount,
    currency: row.currency,
    created_at: row.created_at,
    read_at: row.read_at,
  };
}

export async function notificationViews(
  d1: D1Database,
  where: { sellerId: string; userId: string; before?: string | undefined; ids?: string[] },
  limit: number,
  surface: "dashboard" | "push" = "dashboard",
): Promise<NotificationView[]> {
  const cursor =
    where.before === undefined
      ? sql`1`
      : sql`(n.created_at, n.id) < (SELECT c.created_at, c.id FROM notifications c
          WHERE c.seller_id = ${where.sellerId} AND c.user_id = ${where.userId} AND c.id = ${where.before})`;
  const only =
    where.ids === undefined
      ? sql`1`
      : sql`n.id IN (${sql.join(
          where.ids.map((id) => sql`${id}`),
          sql`, `,
        )})`;
  const { results } = await statement(
    d1,
    sql`SELECT n.id, n.kind, n.amount, n.currency, n.created_at, n.read_at,
        p.id AS payment_id, l.id AS license_id, c.id AS customer_id,
        c.email AS customer_email, c.name AS customer_name, pr.name AS product_name, pl.name AS plan_name
      FROM notifications n
      LEFT JOIN refunds r ON r.id = n.subject_id AND r.seller_id = n.seller_id
      LEFT JOIN subscriptions sub ON sub.id = n.subject_id AND sub.seller_id = n.seller_id
      LEFT JOIN payments p ON p.id = coalesce(r.payment_id, n.subject_id) AND p.seller_id = n.seller_id
      LEFT JOIN licenses l ON l.id = coalesce(p.license_id, sub.license_id) AND l.seller_id = n.seller_id
      LEFT JOIN payments sale ON sale.id = coalesce(p.id, (
        SELECT last.id FROM payments last
        WHERE sub.license_id IS NULL AND last.connection_id = sub.connection_id
          AND last.external_subscription_id = sub.external_subscription_id
          AND ${salesOnlyPlanId("last")} IS NOT NULL
        ORDER BY last.paid_at DESC, last.id DESC LIMIT 1
      )) AND sale.seller_id = n.seller_id
      LEFT JOIN customers c ON c.id = coalesce(sale.customer_id, l.customer_id) AND c.seller_id = n.seller_id
      LEFT JOIN plans pl ON pl.id = coalesce(l.plan_id, ${salesOnlyPlanId("sale")}) AND pl.seller_id = n.seller_id
        AND pl.product_id = coalesce(l.product_id, pl.product_id)
      LEFT JOIN products pr ON pr.id = coalesce(l.product_id, pl.product_id) AND pr.seller_id = n.seller_id
      WHERE n.seller_id = ${where.sellerId} AND n.user_id = ${where.userId} AND ${cursor} AND ${only}
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ${limit}`,
  ).all<ViewRow>();
  return results.map((row) => viewOf(row, surface));
}

export async function pushKeys(ctx: PushContext): Promise<VapidKeys | null> {
  return ctx.vapidPrivateKey ? vapidKeys(ctx.vapidPrivateKey) : null;
}

function pushPayload(view: NotificationView) {
  return { title: view.title, body: view.body, url: view.url, tag: view.id };
}

export async function pushTo(
  ctx: PushContext,
  keys: VapidKeys,
  device: PushTarget & { id: string },
  message: object,
): Promise<{ result: PushResult; status: number }> {
  let sent: { result: PushResult; status: number };
  try {
    sent = await sendPush(ctx.fetch, device, message, keys, ctx.appOrigin, ctx.now());
  } catch (error) {
    log("warn", "push could not be encrypted for a device", { error });
    return { result: "rejected", status: 0 };
  }
  if (sent.result === "gone") {
    await ctx.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.id));
  }
  if (sent.result === "rejected") {
    log("warn", "push service rejected a notification", { status: sent.status });
  }
  return sent;
}

const lemonCancellationAt = sql<
  string | null
>`CASE WHEN ${notifications.kind} = 'subscription_canceled' AND EXISTS (
  SELECT 1 FROM subscriptions sub JOIN connections con
    ON con.id = sub.connection_id AND con.seller_id = sub.seller_id
  WHERE sub.id = notifications.subject_id AND sub.seller_id = notifications.seller_id
    AND con.provider = 'lemonsqueezy'
) THEN substr(${notifications.dedupeKey}, length('subscription_canceled:' || ${notifications.subjectId} || ':') + 1) END`;

const { cancelHoldMs } = lemonSqueezyAdapter.subscriptionRules;

function cancellationHoldCutoff(now: Date, extraMs = 0): string {
  return new Date(now.getTime() - cancelHoldMs - extraMs).toISOString();
}

function pushDue(now: Date) {
  return sql`coalesce(${lemonCancellationAt} <= ${cancellationHoldCutoff(now)}, 1)`;
}

async function cancellationStillApplies(ctx: PushContext, row: typeof notifications.$inferSelect) {
  const canceled = alias(subscriptions, "canceled");
  const source = alias(connections, "source");
  const superseded = sql`EXISTS (
    SELECT 1 FROM notifications later
    WHERE later.user_id = ${row.userId} AND later.seller_id = ${row.sellerId}
      AND later.kind = ${row.kind} AND later.subject_id = ${row.subjectId}
      AND later.dedupe_key > ${row.dedupeKey}
  )`.mapWith(Boolean);
  const subs = await ctx.db
    .select({
      status: subscriptions.status,
      cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
      provider: connections.provider,
      closesAt: connections.closesAt,
      state: connections.state,
      superseded,
    })
    .from(canceled)
    .innerJoin(
      source,
      and(eq(source.id, canceled.connectionId), eq(source.sellerId, canceled.sellerId)),
    )
    .innerJoin(
      subscriptions,
      and(
        eq(subscriptions.sellerId, canceled.sellerId),
        or(eq(subscriptions.id, canceled.id), eq(subscriptions.licenseId, canceled.licenseId)),
      ),
    )
    .innerJoin(
      connections,
      and(
        eq(connections.id, subscriptions.connectionId),
        eq(connections.sellerId, subscriptions.sellerId),
      ),
    )
    .where(
      and(
        eq(canceled.id, row.subjectId),
        eq(canceled.sellerId, row.sellerId),
        eq(source.provider, "lemonsqueezy"),
      ),
    );
  return !subs[0]?.superseded && subscriptionRenewability(subs, ctx.now()).renewable;
}

async function pushPlan(
  ctx: PushContext,
  row: typeof notifications.$inferSelect,
  deviceId?: string,
) {
  const keys = await pushKeys(ctx);
  if (keys === null) return null;
  const [member] = await ctx.db
    .select()
    .from(sellerUsers)
    .where(and(eq(sellerUsers.sellerId, row.sellerId), eq(sellerUsers.userId, row.userId)))
    .limit(1);
  if (!member?.[eventSetting[row.kind]]) return null;
  const devices = await ctx.db
    .select()
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.sellerId, row.sellerId),
        eq(pushSubscriptions.userId, row.userId),
        deviceId === undefined ? undefined : eq(pushSubscriptions.id, deviceId),
      ),
    );
  if (devices.length === 0) return null;
  if (row.kind === "subscription_canceled" && !(await cancellationStillApplies(ctx, row))) {
    return null;
  }
  const [view] = await notificationViews(
    ctx.d1,
    { sellerId: row.sellerId, userId: row.userId, ids: [row.id] },
    1,
    "push",
  );
  return view ? { keys, devices, payload: pushPayload(view) } : null;
}

// The claim makes a duplicate queue message a no-op. A failure before the first send gives the
// claim back, so the queue's retry sends it; after that, retries go to one device at a time, so a
// device that already got the push does not get it again.
export async function deliverPush(
  ctx: PushContext,
  queue: Queue<PushMessage>,
  message: PushMessage,
): Promise<void> {
  const startedAt = ctx.now();
  const now = startedAt.toISOString();
  const fanOut = message.deviceId === undefined;
  const [row] = fanOut
    ? await ctx.db
        .update(notifications)
        .set({ pushedAt: now, updatedAt: now })
        .where(
          and(
            eq(notifications.id, message.notificationId),
            isNull(notifications.pushedAt),
            pushDue(startedAt),
          ),
        )
        .returning()
    : await ctx.db
        .select({ ...getTableColumns(notifications), canceledAt: lemonCancellationAt })
        .from(notifications)
        .where(eq(notifications.id, message.notificationId))
        .limit(1);
  if (!row) return;
  if ("canceledAt" in row && typeof row.canceledAt === "string") {
    const remaining = Date.parse(row.canceledAt) + cancelHoldMs - startedAt.getTime();
    if (remaining > 0) {
      await queue.send(message, {
        delaySeconds: Math.ceil(Math.min(remaining, cancelHoldMs) / 1000),
      });
      return;
    }
  }
  let plan: Awaited<ReturnType<typeof pushPlan>>;
  try {
    plan = await pushPlan(ctx, row, message.deviceId);
  } catch (error) {
    if (fanOut) {
      await ctx.db
        .update(notifications)
        .set({ pushedAt: null })
        .where(and(eq(notifications.id, row.id), eq(notifications.pushedAt, now)));
    }
    throw error;
  }
  if (plan === null) return;
  const retry: PushMessage[] = [];
  for (const device of plan.devices) {
    const sent = await pushTo(ctx, plan.keys, device, plan.payload);
    if (sent.result === "retry") retry.push({ notificationId: row.id, deviceId: device.id });
  }
  if (retry.length === 0) return;
  if (!fanOut) throw new RetryPush("push service busy");
  try {
    await queue.sendBatch(retry.map((body) => ({ body, delaySeconds: 60 })));
  } catch (error) {
    log("warn", "push retries could not be queued", { error, devices: retry.length });
  }
}

const pendingWindowMs = 24 * 60 * 60 * 1000;

export async function queuePendingPushes(
  db: Db,
  queue: Queue<PushMessage>,
  sellerId: string | null,
  now: Date,
  olderThanMs = 0,
): Promise<number> {
  const oldestHeld = cancellationHoldCutoff(now, pendingWindowMs);
  const rows = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        sellerId === null ? undefined : eq(notifications.sellerId, sellerId),
        isNull(notifications.pushedAt),
        gt(notifications.createdAt, oldestHeld),
        pushDue(now),
        or(
          gt(notifications.createdAt, new Date(now.getTime() - pendingWindowMs).toISOString()),
          sql`${lemonCancellationAt} > ${oldestHeld}`,
        ),
        olderThanMs === 0
          ? undefined
          : sql`${notifications.createdAt} < ${new Date(now.getTime() - olderThanMs).toISOString()}`,
      ),
    )
    .limit(100);
  if (rows.length > 0) {
    await queue.sendBatch(rows.map((row) => ({ body: { notificationId: row.id } })));
  }
  return rows.length;
}
