import { type SQL, sql } from "drizzle-orm";
import { type Statement, statement } from "../licenses/ledger";

export interface NoticeScope {
  d1: D1Database;
  connectionId: string;
  now: string;
  notices?: boolean | undefined;
}

const migrated = new WeakSet<D1Database>();

// The Worker can run before migration 0030 has reached its database.
export async function noticesReady(d1: D1Database): Promise<boolean> {
  if (migrated.has(d1)) return true;
  const found = await d1
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notifications'")
    .first();
  if (found !== null) migrated.add(d1);
  return found !== null;
}

const columns = sql`(id, seller_id, user_id, kind, subject_id, amount, currency, dedupe_key, created_at, updated_at)`;
const newNotificationId = sql`'ntf_' || lower(hex(randomblob(10)))`;

function fanOut(s: NoticeScope, select: SQL): Statement[] {
  if (s.notices !== true) return [];
  return [
    statement(
      s.d1,
      sql`INSERT INTO notifications ${columns}
        ${select}
        ON CONFLICT (user_id, dedupe_key) DO NOTHING`,
    ),
  ];
}

// A payment row counts only when this batch created it: a replayed event or an import adds nothing.
export function paymentNotice(s: NoticeScope, externalPaymentId: string): Statement[] {
  return fanOut(
    s,
    sql`SELECT ${newNotificationId}, p.seller_id, su.user_id,
        CASE p.kind WHEN 'renewal' THEN 'renewal' ELSE 'sale' END, p.id, p.amount, p.currency,
        'payment:' || p.id, ${s.now}, ${s.now}
      FROM payments p JOIN seller_users su ON su.seller_id = p.seller_id
      WHERE p.connection_id = ${s.connectionId} AND p.external_payment_id = ${externalPaymentId}
        AND p.created_at = ${s.now} AND p.imported_at IS NULL`,
  );
}

export function refundNotice(s: NoticeScope, externalRefundId: string): Statement[] {
  const notices = fanOut(
    s,
    sql`SELECT ${newNotificationId}, r.seller_id, su.user_id,
        CASE r.kind WHEN 'chargeback' THEN 'chargeback' ELSE 'refund' END, r.id, r.amount, r.currency,
        'refund:' || r.id, ${s.now}, ${s.now}
      FROM refunds r JOIN seller_users su ON su.seller_id = r.seller_id
      WHERE r.connection_id = ${s.connectionId} AND r.external_refund_id = ${externalRefundId}
        AND r.created_at = ${s.now}`,
  );
  if (s.notices !== true) return notices;
  return [
    ...notices,
    statement(
      s.d1,
      sql`UPDATE notifications
        SET amount = r.amount, updated_at = ${s.now}
        FROM refunds r
        WHERE r.connection_id = ${s.connectionId} AND r.external_refund_id = ${externalRefundId}
          AND r.updated_at = ${s.now}
          AND notifications.seller_id = r.seller_id AND notifications.dedupe_key = 'refund:' || r.id
          AND notifications.amount IS NOT r.amount`,
    ),
  ];
}

// Goes before the write that applies the snapshot, so it sees the state the snapshot changes.
// `canceled` and `failed` come from the provider's own status: a paused subscription is stored as
// past due, and an immediate cancel is stored as ended.
export function subscriptionNotices(
  s: NoticeScope,
  externalSubscriptionId: string,
  next: { canceled: boolean; failed: boolean },
  snapshotAt: string,
  applicable = sql`1`,
  refreshSameTime = sql`0`,
): Statement[] {
  const notice = (kind: "subscription_canceled" | "renewal_failed", before: SQL) =>
    fanOut(
      s,
      sql`SELECT ${newNotificationId}, sub.seller_id, su.user_id, ${kind}, sub.id, sub.amount,
          sub.currency, ${`${kind}:`} || sub.id || ':' || ${snapshotAt}, ${s.now}, ${s.now}
        FROM subscriptions sub JOIN seller_users su ON su.seller_id = sub.seller_id
        WHERE sub.connection_id = ${s.connectionId}
          AND sub.external_subscription_id = ${externalSubscriptionId}
          AND (sub.provider_updated_at IS NULL OR sub.provider_updated_at < ${snapshotAt}
            OR (sub.provider_updated_at = ${snapshotAt} AND ${refreshSameTime}))
          AND ${before} AND ${applicable}`,
    );
  const out: Statement[] = [];
  if (next.canceled) {
    out.push(
      ...notice(
        "subscription_canceled",
        sql`sub.cancel_at_period_end = 0 AND sub.status NOT IN ('canceled', 'ended')`,
      ),
    );
  }
  if (next.failed) {
    out.push(...notice("renewal_failed", sql`sub.status = 'active'`));
  }
  return out;
}
