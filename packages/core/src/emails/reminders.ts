import { and, eq, gte, isNotNull, isNull, lt, ne, type SQL, sql } from "drizzle-orm";
import {
  cancellationHoldUntil,
  eligibleAtCutoff,
  type RenewalSubscription,
  subscriptionRenewability,
} from "../billing/checkouts";
import { eddLicenseBinding } from "../billing/import-bindings";
import {
  activations,
  brands,
  connections,
  customers,
  licenses,
  plans,
  products,
  subscriptions,
} from "../db/schema";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { withProductFields } from "../ops/shared";
import { hasReminderOptOut } from "./opt-out";

const schedule = [
  ["license_expired_30", 30],
  ["license_expired", 1],
  ["renew_reminder_1", -1],
  ["renew_reminder_7", -7],
  ["renew_reminder_30", -30],
] as const;
export const noticeTemplates = [
  ...schedule.map(([template]) => template),
  "renew_reminder",
  "subscription_canceled",
] as const;
export type LicenseNotice = (typeof noticeTemplates)[number];
export function isLicenseNotice(template: string): template is LicenseNotice {
  return noticeTemplates.some((notice) => notice === template);
}
export const noticeSql = sql.join(
  noticeTemplates.map((template) => sql`${template}`),
  sql`, `,
);
const dayMs = 86_400_000;
const batchSize = 100;

function dayOf(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

export function noticeKey(template: LicenseNotice, licenseId: string, paidUntil: string): string {
  return `${template}:${licenseId}:${paidUntil}`;
}

async function renewablePeriods(
  ctx: OpContext,
  now: Date,
  filters: SQL[],
  {
    cancelingSubscription,
    productLogoUrl = sql<string | null>`null`,
  }: {
    cancelingSubscription?: string;
    productLogoUrl?: SQL<string | null>;
  } = {},
) {
  const rows = await ctx.db
    .select({
      id: licenses.id,
      sellerId: licenses.sellerId,
      paidUntil: licenses.paidUntil,
      supportUntil: licenses.supportUntil,
      keySuffix: sql<string>`substr(${licenses.key}, -4)`,
      limit: licenses.activationLimit,
      customerId: customers.id,
      to: customers.email,
      brandId: brands.id,
      productName: products.name,
      productLogoUrl,
      plan: {
        name: plans.name,
        interval: plans.interval,
        intervalCount: plans.intervalCount,
        downloads: plans.downloads,
        amount: plans.renewalAmount,
        currency: plans.currency,
      },
      amount: licenses.lockedRenewalAmount,
      currency: licenses.lockedRenewalCurrency,
      subscription: {
        id: subscriptions.id,
        status: subscriptions.status,
        cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        providerUpdatedAt: subscriptions.providerUpdatedAt,
      },
      connection: {
        provider: connections.provider,
        closesAt: connections.closesAt,
        state: connections.state,
      },
    })
    .from(licenses)
    .innerJoin(plans, and(eq(plans.id, licenses.planId), eq(plans.sellerId, licenses.sellerId)))
    .innerJoin(
      customers,
      and(eq(customers.id, licenses.customerId), eq(customers.sellerId, licenses.sellerId)),
    )
    .innerJoin(
      products,
      and(eq(products.id, licenses.productId), eq(products.sellerId, licenses.sellerId)),
    )
    .innerJoin(brands, and(eq(brands.id, products.brandId), eq(brands.sellerId, licenses.sellerId)))
    .leftJoin(
      subscriptions,
      and(eq(subscriptions.licenseId, licenses.id), eq(subscriptions.sellerId, licenses.sellerId)),
    )
    .leftJoin(
      connections,
      and(
        eq(connections.id, subscriptions.connectionId),
        eq(connections.sellerId, licenses.sellerId),
      ),
    )
    .where(
      and(
        ...filters,
        ne(licenses.source, "trial"),
        ne(licenses.source, "automation"),
        isNull(licenses.disabledAt),
        isNotNull(plans.interval),
        eq(eddLicenseBinding(ctx.db, licenses.sellerId), 0),
      ),
    );

  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = grouped.get(row.id) ?? [];
    group.push(row);
    grouped.set(row.id, group);
  }
  return Array.from(grouped.values()).flatMap(([first, ...rest]) => {
    if (!first?.paidUntil || first.plan.interval === null) return [];
    const subs: (RenewalSubscription &
      Pick<typeof subscriptions.$inferSelect, "providerUpdatedAt">)[] = [];
    for (const row of [first, ...rest]) {
      if (row.subscription === null || row.subscription.id === cancelingSubscription) continue;
      if (row.connection === null) return [];
      subs.push({ ...row.subscription, ...row.connection });
    }
    if (!subscriptionRenewability(subs, now).renewable) return [];
    const closing = subs.find(
      (sub) =>
        ((sub.status === "active" && !sub.cancelAtPeriodEnd) || sub.status === "past_due") &&
        eligibleAtCutoff(sub),
    );
    return [
      {
        ...first,
        paidUntil: first.paidUntil,
        interval: first.plan.interval,
        closing,
        cancellationHoldUntil: subs.reduce(
          (until, sub) => Math.max(until, cancellationHoldUntil(sub)),
          0,
        ),
        canceled: subs.some(
          (sub) => sub.cancelAtPeriodEnd || sub.status === "canceled" || sub.status === "ended",
        ),
      },
    ];
  });
}

function dayStart(time: number): string {
  return `${dayOf(time)}T00:00:00.000Z`;
}

export function otherNoticeDelivery(now: Date, claimStaleMs?: number) {
  const since = dayStart(now.getTime());
  return sql`other.seller_id = emails.seller_id AND other.license_id = emails.license_id
    AND other.id <> emails.id AND other.template IN (${noticeSql})
    AND (other.sent_at >= ${since} ${
      claimStaleMs === undefined
        ? sql``
        : sql`OR (other.status = 'sending' AND other.updated_at >= ${new Date(now.getTime() - claimStaleMs).toISOString()})`
    })`;
}

type Period = Awaited<ReturnType<typeof renewablePeriods>>[number];

function noticeInsert(
  ctx: OpContext,
  now: Date,
  period: Period,
  template: LicenseNotice,
  guard: SQL = sql`1`,
  dueDay?: string,
) {
  const { sellerId, id, paidUntil } = period;
  const dedupe = noticeKey(template, id, paidUntil);
  const timestamp = now.toISOString();
  const occupied = sql`EXISTS (SELECT 1 FROM emails e
    WHERE e.seller_id = l.seller_id AND e.license_id = l.id
      AND e.template IN (${noticeSql})
      AND (e.sent_at >= ${dayStart(now.getTime())}
        OR (e.status IN ('queued', 'sending') AND e.created_at >= ${dayStart(now.getTime())})))`;
  const cancellationKey = noticeKey("subscription_canceled", id, paidUntil);
  const legacyKey = noticeKey("renew_reminder", id, paidUntil);
  return statement(
    ctx.d1,
    sql`
    INSERT INTO emails (id, seller_id, customer_id, brand_id, license_id, template, "to",
                        status, dedupe_key, created_at, updated_at)
    SELECT ${newId("eml")}, l.seller_id, c.id, b.id, l.id, ${template}, c.email,
           ${template === "subscription_canceled" ? sql`CASE WHEN ${occupied} THEN 'skipped' ELSE 'queued' END` : sql`'queued'`},
           ${dedupe}, ${timestamp}, ${timestamp}
    FROM licenses l
    JOIN customers c ON c.id = l.customer_id AND c.seller_id = l.seller_id
    JOIN products p ON p.id = l.product_id AND p.seller_id = l.seller_id
    JOIN brands b ON b.id = p.brand_id AND b.seller_id = l.seller_id
    WHERE l.seller_id = ${sellerId} AND l.id = ${id} AND l.paid_until = ${paidUntil}
      AND l.disabled_at IS NULL AND l.reminders_opted_out_at IS NULL AND (${guard})
      ${template === "subscription_canceled" ? sql`` : sql`AND NOT ${occupied}`}
      ${
        template === "renew_reminder_30"
          ? sql`AND NOT EXISTS (
        SELECT 1 FROM emails e WHERE e.seller_id = l.seller_id AND e.dedupe_key = ${legacyKey}
      )`
          : sql``
      }
      ${
        dueDay === undefined
          ? sql``
          : sql`AND NOT EXISTS (
        SELECT 1 FROM emails e WHERE e.seller_id = l.seller_id AND e.dedupe_key = ${cancellationKey}
          AND substr(e.created_at, 1, 10) > ${dueDay}
      )`
      }
    ON CONFLICT (seller_id, dedupe_key) DO NOTHING
    RETURNING id AS noticeEmailId, status AS noticeStatus
  `,
  );
}

function applicableTime(template: LicenseNotice, paidUntil: number, now: number) {
  if (template === "subscription_canceled") return dayOf(paidUntil) >= dayOf(now);
  return template.startsWith("license_expired") ? paidUntil <= now : paidUntil > now;
}

export async function queueDueLicenseNotices(
  ctx: OpContext,
  scheduledTime: number,
  enqueue: (ids: string[]) => Promise<void>,
): Promise<void> {
  if (!(await hasReminderOptOut(ctx.d1))) return;
  const now = ctx.now();
  const ids: string[] = [];
  for (const [template, offset] of schedule) {
    const periods = await renewablePeriods(ctx, now, [
      gte(licenses.paidUntil, dayOf(scheduledTime - (offset + 3) * dayMs)),
      lt(licenses.paidUntil, dayOf(scheduledTime + (1 - offset) * dayMs)),
    ]);
    const statements = periods.flatMap((period) => {
      const end = Date.parse(period.paidUntil);
      if (!applicableTime(template, end, now.getTime())) return [];
      return [noticeInsert(ctx, now, period, template, sql`1`, dayOf(end + offset * dayMs))];
    });
    for (let start = 0; start < statements.length; start += batchSize) {
      const results = await ctx.d1.batch<NoticeInsertRow>(
        statements.slice(start, start + batchSize),
      );
      ids.push(...insertedNoticeIds(results));
    }
  }
  for (let start = 0; start < ids.length; start += batchSize) {
    await enqueue(ids.slice(start, start + batchSize));
  }
}

export type NoticeInsertRow = { noticeEmailId?: string; noticeStatus?: string };

export function insertedNoticeIds(results: D1Result<NoticeInsertRow>[]) {
  return results.flatMap(({ results: rows }) =>
    rows.flatMap((row) =>
      row.noticeEmailId && row.noticeStatus === "queued" ? [row.noticeEmailId] : [],
    ),
  );
}

export async function cancellationNotice(
  ctx: OpContext,
  connectionId: string,
  externalId: string,
  snapshotAt: string,
  terminalAtSameTime = false,
  applicable = sql`1`,
) {
  const acceptsSnapshot = (version: SQL) =>
    sql`(${version} IS NULL OR ${version} < ${snapshotAt}
      OR (${terminalAtSameTime ? 1 : 0} AND ${version} = ${snapshotAt}))`;
  const [subscription] = await ctx.db
    .select({
      id: subscriptions.id,
      licenseId: subscriptions.licenseId,
    })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.connectionId, connectionId),
        eq(subscriptions.externalSubscriptionId, externalId),
        eq(subscriptions.cancelAtPeriodEnd, false),
        sql`${subscriptions.status} NOT IN ('canceled', 'ended')`,
        acceptsSnapshot(sql`${subscriptions.providerUpdatedAt}`),
      ),
    );
  if (!subscription?.licenseId || !(await hasReminderOptOut(ctx.d1))) return [];
  const now = ctx.now();
  const [period] = await renewablePeriods(
    ctx,
    now,
    [eq(licenses.id, subscription.licenseId), eq(licenses.sellerId, ctx.auth.sellerId)],
    { cancelingSubscription: subscription.id },
  );
  if (!period) return [];
  const today = Date.parse(dayOf(now.getTime()));
  const end = Date.parse(dayOf(Date.parse(period.paidUntil)));
  if (end < today || end >= today + 30 * dayMs) return [];
  return [
    noticeInsert(
      ctx,
      now,
      period,
      "subscription_canceled",
      sql`EXISTS (
    SELECT 1 FROM subscriptions s WHERE s.id = ${subscription.id}
      AND s.license_id = l.id AND s.cancel_at_period_end = 0 AND s.status NOT IN ('canceled', 'ended')
      AND ${acceptsSnapshot(sql`s.provider_updated_at`)} AND ${applicable}
  )`,
    ),
  ];
}

export async function currentNoticePeriod(
  ctx: OpContext,
  sellerId: string,
  licenseId: string,
  template: LicenseNotice,
  queuedAt: string,
) {
  const now = ctx.now();
  const hasColumn = await hasReminderOptOut(ctx.d1);
  const filters = [
    eq(licenses.id, licenseId),
    eq(licenses.sellerId, sellerId),
    ...(hasColumn ? [sql`licenses.reminders_opted_out_at IS NULL`] : []),
  ];
  const [period] = await withProductFields(({ logoUrl }) =>
    renewablePeriods(ctx, now, filters, { productLogoUrl: logoUrl }),
  );
  if (
    period &&
    (template === "subscription_canceled"
      ? period.canceled &&
        (period.cancellationHoldUntil > Date.parse(queuedAt) ||
          applicableTime(template, Date.parse(period.paidUntil), now.getTime()))
      : applicableTime(template, Date.parse(period.paidUntil), now.getTime()))
  ) {
    return period;
  }
}

export function productionSites(ctx: OpContext, sellerId: string, licenseId: string) {
  return ctx.db.$count(
    activations,
    and(
      eq(activations.sellerId, sellerId),
      eq(activations.licenseId, licenseId),
      eq(activations.kind, "production"),
      isNull(activations.deactivatedAt),
    ),
  );
}
