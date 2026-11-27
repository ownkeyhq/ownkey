import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { notifications, pushSubscriptions, sellerUsers } from "../db/schema";
import { statement } from "../licenses/ledger";
import { log } from "../log";
import type { Db, OpContext } from "../ops/context";
import { type PushTarget, sendPush, type VapidKeys, vapidKeys } from "./web-push";

export type NotificationKind = (typeof notifications.$inferSelect)["kind"];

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

export const eventSetting = {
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

function viewOf(row: ViewRow): NotificationView {
  const amount = formatAmount(row.amount, row.currency);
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
    title: [titles[row.kind], amount].filter(Boolean).join(" · "),
    body: [row.product_name, row.customer_email ?? row.customer_name].filter(Boolean).join(" · "),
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
        c.email AS customer_email, c.name AS customer_name, pr.name AS product_name
      FROM notifications n
      LEFT JOIN refunds r ON r.id = n.subject_id AND r.seller_id = n.seller_id
      LEFT JOIN subscriptions sub ON sub.id = n.subject_id AND sub.seller_id = n.seller_id
      LEFT JOIN payments p ON p.id = coalesce(r.payment_id, n.subject_id) AND p.seller_id = n.seller_id
      LEFT JOIN licenses l ON l.id = coalesce(p.license_id, sub.license_id) AND l.seller_id = n.seller_id
      LEFT JOIN customers c ON c.id = coalesce(p.customer_id, l.customer_id) AND c.seller_id = n.seller_id
      LEFT JOIN products pr ON pr.id = l.product_id AND pr.seller_id = n.seller_id
      WHERE n.seller_id = ${where.sellerId} AND n.user_id = ${where.userId} AND ${cursor} AND ${only}
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ${limit}`,
  ).all<ViewRow>();
  return results.map(viewOf);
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
) {
  const sent = await sendPush(ctx.fetch, device, message, keys, ctx.appOrigin, ctx.now());
  if (sent.result === "gone") {
    await ctx.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.id));
  }
  if (sent.result === "rejected") {
    log("warn", "push service rejected a notification", { status: sent.status });
  }
  return sent;
}

// The claim makes a duplicate queue message a no-op. Retries go to one device at a time, so a
// device that already got the push does not get it again.
export async function deliverPush(
  ctx: PushContext,
  queue: Queue<PushMessage>,
  message: PushMessage,
): Promise<void> {
  const now = ctx.now().toISOString();
  const [row] =
    message.deviceId === undefined
      ? await ctx.db
          .update(notifications)
          .set({ pushedAt: now, updatedAt: now })
          .where(and(eq(notifications.id, message.notificationId), isNull(notifications.pushedAt)))
          .returning()
      : await ctx.db
          .select()
          .from(notifications)
          .where(eq(notifications.id, message.notificationId))
          .limit(1);
  if (!row) return;
  const keys = await pushKeys(ctx);
  if (keys === null) return;
  const [member] = await ctx.db
    .select()
    .from(sellerUsers)
    .where(and(eq(sellerUsers.sellerId, row.sellerId), eq(sellerUsers.userId, row.userId)))
    .limit(1);
  if (!member?.[eventSetting[row.kind]]) return;
  const devices = await ctx.db
    .select()
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.sellerId, row.sellerId),
        eq(pushSubscriptions.userId, row.userId),
        message.deviceId === undefined ? undefined : eq(pushSubscriptions.id, message.deviceId),
      ),
    );
  if (devices.length === 0) return;
  const [view] = await notificationViews(
    ctx.d1,
    { sellerId: row.sellerId, userId: row.userId, ids: [row.id] },
    1,
  );
  if (!view) return;
  const retry: PushMessage[] = [];
  for (const device of devices) {
    const sent = await pushTo(ctx, keys, device, pushPayload(view));
    if (sent.result === "retry") retry.push({ notificationId: row.id, deviceId: device.id });
  }
  if (message.deviceId !== undefined && retry.length > 0) throw new RetryPush("push service busy");
  if (retry.length > 0) {
    await queue.sendBatch(retry.map((body) => ({ body, delaySeconds: 60 })));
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
  const rows = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        sellerId === null ? undefined : eq(notifications.sellerId, sellerId),
        isNull(notifications.pushedAt),
        gt(notifications.createdAt, new Date(now.getTime() - pendingWindowMs).toISOString()),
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
