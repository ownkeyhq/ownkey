import { and, eq, gte, isNotNull, isNull, lt, type SQL, sql } from "drizzle-orm";
import {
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
import type { OpContext } from "../ops/context";

export type LicenseNotice = "renew_reminder" | "license_expired";
const dayMs = 86_400_000;
const batchSize = 100;

function dayOf(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

export function noticeKey(template: LicenseNotice, licenseId: string, paidUntil: string): string {
  return `${template}:${licenseId}:${paidUntil}`;
}

async function renewablePeriods(ctx: OpContext, now: Date, ...filters: SQL[]) {
  const rows = await ctx.db
    .select({
      id: licenses.id,
      sellerId: licenses.sellerId,
      paidUntil: licenses.paidUntil,
      keySuffix: sql<string>`substr(${licenses.key}, -4)`,
      limit: licenses.activationLimit,
      customerId: customers.id,
      to: customers.email,
      brandId: brands.id,
      productName: products.name,
      plan: {
        name: plans.name,
        interval: plans.interval,
        intervalCount: plans.intervalCount,
        amount: plans.renewalAmount,
        currency: plans.currency,
      },
      amount: licenses.lockedRenewalAmount,
      currency: licenses.lockedRenewalCurrency,
      subscription: {
        status: subscriptions.status,
        cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        paymentMethod: subscriptions.paymentMethod,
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
    const subs: RenewalSubscription[] = [];
    for (const row of [first, ...rest]) {
      if (row.subscription === null) continue;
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
        canceled: subs.some(
          (sub) => sub.cancelAtPeriodEnd || sub.status === "canceled" || sub.status === "ended",
        ),
      },
    ];
  });
}

export async function queueDueLicenseNotices(
  ctx: OpContext,
  scheduledTime: number,
  enqueue: (ids: string[]) => Promise<void>,
): Promise<void> {
  const now = ctx.now();
  const timestamp = now.toISOString();
  const insert = ctx.d1.prepare(
    `INSERT INTO emails (id, seller_id, customer_id, brand_id, license_id, template, "to", status,
                         dedupe_key, created_at, updated_at)
     SELECT ?, l.seller_id, c.id, b.id, l.id, ?, c.email, 'queued', ?, ?, ?
     FROM licenses l
     JOIN customers c ON c.id = l.customer_id AND c.seller_id = l.seller_id
     JOIN products p ON p.id = l.product_id AND p.seller_id = l.seller_id
     JOIN brands b ON b.id = p.brand_id AND b.seller_id = l.seller_id
     WHERE l.seller_id = ? AND l.id = ? AND l.paid_until = ? AND l.disabled_at IS NULL
     ON CONFLICT (seller_id, dedupe_key) DO NOTHING RETURNING id`,
  );
  const windows = [
    ["renew_reminder", 27, 31],
    ["license_expired", -3, 0],
  ] as const;
  const ids: string[] = [];
  for (const [template, startDay, endDayExclusive] of windows) {
    const periods = await renewablePeriods(
      ctx,
      now,
      gte(licenses.paidUntil, dayOf(scheduledTime + startDay * dayMs)),
      lt(licenses.paidUntil, dayOf(scheduledTime + endDayExclusive * dayMs)),
    );
    for (let start = 0; start < periods.length; start += batchSize) {
      const batch = periods.slice(start, start + batchSize);
      const inserted = await ctx.d1.batch<{ id: string }>(
        batch.map((period) =>
          insert.bind(
            newId("eml"),
            template,
            noticeKey(template, period.id, period.paidUntil),
            timestamp,
            timestamp,
            period.sellerId,
            period.id,
            period.paidUntil,
          ),
        ),
      );
      ids.push(...inserted.flatMap(({ results }) => results.map(({ id }) => id)));
    }
  }
  for (let start = 0; start < ids.length; start += batchSize) {
    await enqueue(ids.slice(start, start + batchSize));
  }
}

export async function currentNoticePeriod(
  ctx: OpContext,
  sellerId: string,
  licenseId: string,
  template: LicenseNotice,
) {
  const now = ctx.now();
  const [period] = await renewablePeriods(
    ctx,
    now,
    eq(licenses.id, licenseId),
    eq(licenses.sellerId, sellerId),
  );
  if (!period) return undefined;
  const paidUntil = Date.parse(period.paidUntil);
  if (template === "renew_reminder" ? paidUntil > now.getTime() : paidUntil <= now.getTime()) {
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
