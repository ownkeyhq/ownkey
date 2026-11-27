import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { licensePeriods, licenses, payments, plans, products, refunds } from "../db/schema";
import type { Db } from "../ops/context";
import { addInterval, type Interval } from "./dates";

const dayMs = 86_400_000;

export interface HistoryScope {
  sellerId: string;
  brand?: string | undefined;
  // UTC days, YYYY-MM-DD, inclusive.
  from: string;
  to: string;
  now: string;
}

type Span = { start: number; end: number };

const time = (iso: string | null) => (iso === null ? Number.POSITIVE_INFINITY : Date.parse(iso));

// A license is valid at instant t when it exists, is not disabled, and some coverage span holds
// t. A period counts from when it was paid or entered (so a prepaid renewal counts at once, as
// paid_until does) until its end or its void. A license whose earliest period is its imported one
// is also covered, before that period, by each imported new or renewal payment not fully refunded
// for the plan's interval. A license with no period at all is covered until its paid_until.
export async function validLicenseCounts(
  db: Db,
  { sellerId, brand, from, to, now }: HistoryScope,
): Promise<{ date: string; count: number }[]> {
  const nowMs = Date.parse(now);
  const days: string[] = [];
  for (let day = Date.parse(from); day <= Date.parse(to); day += dayMs) {
    days.push(new Date(day).toISOString().slice(0, 10));
  }
  const instants = days.map((date) => Math.min(Date.parse(`${date}T23:59:59.999Z`), nowMs));
  const first = new Date(instants[0] ?? nowMs).toISOString();
  const last = new Date(instants.at(-1) ?? nowMs).toISOString();

  const scoped = and(
    eq(licenses.sellerId, sellerId),
    lte(licenses.createdAt, last),
    or(isNull(licenses.disabledAt), gt(licenses.disabledAt, first)),
    brand === undefined ? undefined : eq(products.brandId, brand),
  );
  const productOfLicense = and(
    eq(products.id, licenses.productId),
    eq(products.sellerId, sellerId),
  );
  const imported = alias(licensePeriods, "imported");
  const coveredFrom = sql<string>`min(${licensePeriods.startsAt}, coalesce(${payments.paidAt}, ${licensePeriods.createdAt}))`;
  const refunded = sql`coalesce((SELECT sum(${refunds.amount}) FROM ${refunds} WHERE ${refunds.paymentId} = ${payments.id}), 0)`;

  const [scope, periods, importedPayments] = await db.batch([
    db
      .select({
        id: licenses.id,
        createdAt: licenses.createdAt,
        disabledAt: licenses.disabledAt,
        paidUntil: licenses.paidUntil,
        hasPeriod: sql<number>`EXISTS (SELECT 1 FROM ${licensePeriods} WHERE ${licensePeriods.licenseId} = ${licenses.id})`,
      })
      .from(licenses)
      .innerJoin(products, productOfLicense)
      .where(scoped),
    db
      .select({
        licenseId: licensePeriods.licenseId,
        start: coveredFrom,
        endsAt: licensePeriods.endsAt,
        voidedAt: licensePeriods.voidedAt,
      })
      .from(licensePeriods)
      .innerJoin(licenses, eq(licenses.id, licensePeriods.licenseId))
      .innerJoin(products, productOfLicense)
      .leftJoin(payments, eq(payments.id, licensePeriods.paymentId))
      .where(
        and(
          scoped,
          lte(coveredFrom, last),
          or(isNull(licensePeriods.endsAt), gt(licensePeriods.endsAt, first)),
          or(isNull(licensePeriods.voidedAt), gt(licensePeriods.voidedAt, first)),
        ),
      ),
    db
      .select({
        licenseId: payments.licenseId,
        paidAt: payments.paidAt,
        interval: plans.interval,
        intervalCount: plans.intervalCount,
        importedFrom: imported.startsAt,
      })
      .from(payments)
      .innerJoin(licenses, eq(licenses.id, payments.licenseId))
      .innerJoin(products, productOfLicense)
      .innerJoin(plans, eq(plans.id, licenses.planId))
      .innerJoin(
        imported,
        and(
          eq(imported.id, sql`'per_' || substr(${licenses.id}, 5)`),
          eq(imported.licenseId, licenses.id),
        ),
      )
      .where(
        and(
          scoped,
          eq(payments.sellerId, sellerId),
          sql`${payments.importedAt} IS NOT NULL`,
          sql`${payments.kind} IN ('new', 'renewal')`,
          sql`${payments.paidAt} < ${imported.startsAt}`,
          lte(payments.paidAt, last),
          gt(imported.startsAt, first),
          sql`${refunded} < ${payments.amount}`,
          sql`NOT EXISTS (SELECT 1 FROM license_periods e WHERE e.license_id = ${licenses.id} AND e.starts_at < ${imported.startsAt})`,
        ),
      ),
  ]);

  const spans = new Map<string, Span[]>();
  const add = (licenseId: string | null, start: number, end: number) => {
    if (licenseId === null || end <= start) return;
    const list = spans.get(licenseId) ?? [];
    list.push({ start, end });
    spans.set(licenseId, list);
  };
  for (const period of periods) {
    add(
      period.licenseId,
      Date.parse(period.start),
      Math.min(time(period.endsAt), time(period.voidedAt)),
    );
  }
  for (const payment of importedPayments) {
    const cutoff = Date.parse(payment.importedFrom);
    const covered =
      payment.interval === null
        ? cutoff
        : Date.parse(
            addInterval(payment.paidAt, payment.interval as Interval, payment.intervalCount),
          );
    add(payment.licenseId, Date.parse(payment.paidAt), Math.min(covered, cutoff));
  }

  const changes = new Array<number>(days.length + 1).fill(0);
  const firstAtOrAfter = (at: number) => {
    let low = 0;
    let high = instants.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((instants[middle] ?? 0) < at) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  for (const license of scope) {
    const born = Date.parse(license.createdAt);
    const gone = time(license.disabledAt);
    const own = license.hasPeriod
      ? (spans.get(license.id) ?? [])
      : [{ start: born, end: time(license.paidUntil) }];
    const merged: Span[] = [];
    for (const span of own.sort((a, b) => a.start - b.start)) {
      const start = Math.max(span.start, born);
      const end = Math.min(span.end, gone);
      if (end <= start) continue;
      const previous = merged.at(-1);
      if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
      else merged.push({ start, end });
    }
    for (const { start, end } of merged) {
      const opens = firstAtOrAfter(start);
      const closes = firstAtOrAfter(end);
      if (opens >= closes) continue;
      changes[opens] = (changes[opens] ?? 0) + 1;
      changes[closes] = (changes[closes] ?? 0) - 1;
    }
  }

  let running = 0;
  return days.map((date, index) => {
    running += changes[index] ?? 0;
    return { date, count: running };
  });
}
