import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { requireLicenseRoom } from "../../billing/trial-limits";
import { externalRefs, importRuns, licenses, providerPrices, subscriptions } from "../../db/schema";
import { newId } from "../../ids";
import { isoOf } from "../../licenses/dates";
import {
  hasPaymentMoneyColumns,
  hasPaymentReceiptColumn,
  type Statement,
  statement,
} from "../../licenses/ledger";
import {
  lemonInstanceIdsAvailable,
  recordLemonInstanceIds,
} from "../../licenses/lemon-instance-ids";
import { graceSnapshotColumns } from "../../licenses/subscription-grace";
import { Refusal } from "../../ops/registry";
import { chunks } from "../../ops/shared";
import { normalizeSiteUrl, siteKind } from "../../sites/patterns";
import { fetchStore } from "./catalog";
import type { LsResource } from "./client";
import { planOfVariant } from "./events";
import type { Counts, Report, Session } from "./import";
import {
  email,
  invoiceRecords,
  licenseRecords,
  lsCustomer,
  lsInvoice,
  lsLicenseKey,
  lsOrder,
  lsSubscription,
  orderRecords,
  type PlanRow,
  type Scope,
  subscriptionRecords,
  upsertCustomer,
} from "./records";

const orderItemRef = "lemonsqueezy.order_item";
const statementsPerBatch = 150;

interface Cursor {
  phase: string;
  next: string | null;
}

type Run = typeof importRuns.$inferSelect;

function bump(counts: Counts, name: string, by = 1) {
  counts[name] = (counts[name] ?? 0) + by;
}

function scopeOf(s: Session): Scope {
  const now = s.ctx.now().toISOString();
  return {
    d1: s.ctx.d1,
    sellerId: s.ctx.auth.sellerId,
    connectionId: s.connection.id,
    now,
    importedAt: now,
  };
}

async function runBatches(s: Session, records: Statement[][]) {
  let batch: Statement[] = [];
  for (const record of records) {
    if (batch.length > 0 && batch.length + record.length > statementsPerBatch) {
      await s.ctx.d1.batch(batch);
      batch = [];
    }
    batch.push(...record);
  }
  if (batch.length > 0) await s.ctx.d1.batch(batch);
}

function note(report: Report, resource: string, id: string, reason: string) {
  report.notes ??= [];
  if (report.notes.length < 200) report.notes.push({ resource, id, reason });
}

async function saveCursor(s: Session, run: Run, cursor: Cursor | null) {
  await s.ctx.db
    .update(importRuns)
    .set({
      cursor: cursor === null ? null : JSON.stringify(cursor),
      updatedAt: s.ctx.now().toISOString(),
    })
    .where(eq(importRuns.id, run.id));
}

async function paged(
  s: Session,
  run: Run,
  phases: { name: string; first: string; page: (rows: LsResource[]) => Promise<void> }[],
): Promise<boolean> {
  let cursor: Cursor | null = run.cursor ? (JSON.parse(run.cursor) as Cursor) : null;
  let index = cursor === null ? 0 : phases.findIndex((p) => p.name === cursor?.phase);
  if (index < 0) index = 0;
  for (; index < phases.length; index++) {
    const phase = phases[index] as (typeof phases)[number];
    const following = phases[index + 1];
    let next: string | null = cursor?.phase === phase.name ? cursor.next : phase.first;
    const visited = new Set<string>();
    while (next !== null) {
      if (Date.now() > s.deadline) return false;
      visited.add(next);
      const page: { data: LsResource[]; links?: { next?: string | null } } =
        await s.client.get(next);
      const followingPage = page.links?.next ?? null;
      if (followingPage !== null && visited.has(followingPage)) {
        s.advanced = false;
        return false;
      }
      await phase.page(page.data);
      next = followingPage;
      const checkpoint =
        next !== null
          ? { phase: phase.name, next }
          : following
            ? { phase: following.name, next: following.first }
            : null;
      await saveCursor(s, run, checkpoint);
      s.advanced = true;
    }
    cursor = null;
  }
  return true;
}

function attrs(row: LsResource): Record<string, unknown> {
  return { ...row.attributes, id: row.id };
}

const storeFilter = (s: Session, resource: string) =>
  `/v1/${resource}?filter[store_id]=${s.connection.externalStoreId ?? ""}&page[size]=100`;

export async function runCustomers(s: Session, counts: Counts, report: Report, run: Run) {
  return paged(s, run, [
    {
      name: "customers",
      first: storeFilter(s, "customers"),
      page: async (rows) => {
        const scope = scopeOf(s);
        const out: Statement[][] = [];
        for (const row of rows) {
          const parsed = lsCustomer.safeParse(attrs(row));
          const mail = parsed.success ? email(parsed.data.email) : null;
          if (!parsed.success || mail === null) {
            note(report, "customer", row.id, parsed.success ? "no email" : "unexpected shape");
            bump(counts, "customers_skipped");
            continue;
          }
          out.push(
            upsertCustomer(scope, {
              externalId: parsed.data.id,
              email: mail,
              name: parsed.data.name,
              country: parsed.data.country,
            }),
          );
          bump(counts, "customers_seen");
        }
        await runBatches(s, out);
      },
    },
  ]);
}

async function planOfItem(
  s: Session,
  itemId: string,
  cache: Map<string, PlanRow | null>,
): Promise<PlanRow | null> {
  if (cache.has(itemId)) return cache.get(itemId) ?? null;
  const [ref] = await s.ctx.db
    .select({ variantId: externalRefs.note })
    .from(externalRefs)
    .where(
      and(
        eq(externalRefs.connectionId, s.connection.id),
        eq(externalRefs.kind, orderItemRef),
        eq(externalRefs.externalId, itemId),
      ),
    )
    .limit(1);
  let variantId = ref?.variantId ?? null;
  if (variantId === null) {
    const item = await s.client.get<{ data: { attributes: { variant_id: number } } }>(
      `/v1/order-items/${itemId}`,
    );
    variantId = String(item.data.attributes.variant_id);
  }
  const plan = await planOfVariant(s.ctx, s.connection.id, variantId);
  cache.set(itemId, plan);
  return plan;
}

export async function runPayments(s: Session, counts: Counts, report: Report, run: Run) {
  const [paymentMoneyColumns, paymentReceiptColumn] = await Promise.all([
    hasPaymentMoneyColumns(s.ctx.d1),
    hasPaymentReceiptColumn(s.ctx.d1),
  ]);
  return paged(s, run, [
    {
      name: "orders",
      first: storeFilter(s, "orders"),
      page: async (rows) => {
        const scope = { ...scopeOf(s), paymentMoneyColumns, paymentReceiptColumn };
        const out: Statement[][] = [];
        const refs: (typeof externalRefs.$inferInsert)[] = [];
        for (const row of rows) {
          const parsed = lsOrder.safeParse(attrs(row));
          if (!parsed.success) {
            note(report, "order", row.id, "unexpected shape");
            bump(counts, "orders_skipped");
            continue;
          }
          const order = parsed.data;
          const records = orderRecords(scope, order);
          if (records.length === 0) bump(counts, "orders_unpaid");
          else bump(counts, "orders_seen");
          out.push(records);
          const item = order.first_order_item;
          if (item) {
            refs.push({
              id: newId("xrf"),
              sellerId: scope.sellerId,
              connectionId: s.connection.id,
              kind: orderItemRef,
              externalId: String(item.id),
              targetId: null,
              note: String(item.variant_id),
            });
          }
        }
        for (const part of chunks(refs, 7)) {
          await s.ctx.db.insert(externalRefs).values(part).onConflictDoNothing();
        }
        await runBatches(s, out);
      },
    },
    {
      name: "invoices",
      first: storeFilter(s, "subscription-invoices"),
      page: async (rows) => {
        const scope = { ...scopeOf(s), paymentMoneyColumns, paymentReceiptColumn };
        const out: Statement[][] = [];
        for (const row of rows) {
          const parsed = lsInvoice.safeParse(attrs(row));
          if (!parsed.success) {
            note(report, "subscription-invoice", row.id, "unexpected shape");
            bump(counts, "invoices_skipped");
            continue;
          }
          // An initial invoice is the order's own money, recorded from the order.
          if (parsed.data.billing_reason === "initial") {
            bump(counts, "invoices_initial");
            continue;
          }
          const records = invoiceRecords(scope, parsed.data, null);
          bump(counts, records.length === 0 ? "invoices_unpaid" : "invoices_seen");
          out.push(records);
        }
        await runBatches(s, out);
      },
    },
  ]);
}

export async function runSubscriptions(s: Session, counts: Counts, report: Report, run: Run) {
  const [store, graceColumn] = await Promise.all([
    fetchStore(s.client, s.connection.externalStoreId ?? ""),
    graceSnapshotColumns(s.ctx.d1),
  ]);
  const prices = new Map<number, number | null>();
  const priceOf = async (priceId: number) => {
    if (!prices.has(priceId)) {
      const price = await s.client.get<{ data: { attributes: { unit_price: number | null } } }>(
        `/v1/prices/${priceId}`,
      );
      prices.set(priceId, price.data.attributes.unit_price);
    }
    return prices.get(priceId) ?? null;
  };
  return paged(s, run, [
    {
      name: "subscriptions",
      first: storeFilter(s, "subscriptions"),
      page: async (rows) => {
        const scope = { ...scopeOf(s), graceColumns: graceColumn };
        const out: Statement[][] = [];
        for (const row of rows) {
          const parsed = lsSubscription.safeParse(attrs(row));
          if (row.type !== "subscriptions" || !parsed.success) {
            note(report, "subscription", row.id, "unexpected shape");
            bump(counts, "subscriptions_skipped");
            continue;
          }
          const item = parsed.data.first_subscription_item;
          const unit = item ? await priceOf(item.price_id) : null;
          const amount =
            item && unit !== null
              ? { amount: unit * Math.max(1, item.quantity), currency: store.currency }
              : null;
          out.push(subscriptionRecords(scope, parsed.data, amount));
          bump(counts, "subscriptions_seen");
        }
        await runBatches(s, out);
      },
    },
  ]);
}

interface SourceEnd {
  end: string | null;
  // When Ownkey last wrote this subscription's snapshot: every payment Lemon Squeezy had applied
  // to it by then is in its end.
  readAt: string;
}

async function sourceEnds(s: Session, orderIds: string[]): Promise<Map<string, SourceEnd>> {
  const out = new Map<string, SourceEnd>();
  for (const ids of chunks(orderIds, 1)) {
    const rows = await s.ctx.db
      .select({
        orderId: subscriptions.externalOrderId,
        end: subscriptions.currentPeriodEnd,
        readAt: subscriptions.updatedAt,
      })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.connectionId, s.connection.id),
          inArray(subscriptions.externalOrderId, ids),
        ),
      );
    for (const row of rows) {
      if (row.orderId !== null) out.set(row.orderId, { end: row.end, readAt: row.readAt });
    }
  }
  return out;
}

// A key takes its dates from its subscription and its start from its payments, so the latest
// run of both parts must be done.
async function requireParts(s: Session) {
  for (const part of ["payments", "subscriptions"]) {
    const [last] = await s.ctx.db
      .select({ status: importRuns.status })
      .from(importRuns)
      .where(and(eq(importRuns.connectionId, s.connection.id), eq(importRuns.part, part)))
      .orderBy(desc(importRuns.startedAt), desc(importRuns.id))
      .limit(1);
    if (last?.status !== "done") {
      throw new Refusal(
        "conflict",
        "Run the payments and subscriptions parts before licenses",
        409,
      );
    }
  }
}

export async function runLicenses(s: Session, counts: Counts, report: Report, run: Run) {
  await requireParts(s);
  const plans = new Map<string, PlanRow | null>();
  return paged(s, run, [
    {
      name: "keys",
      first: storeFilter(s, "license-keys"),
      page: async (rows) => {
        await requireLicenseRoom(s.ctx);
        const scope = scopeOf(s);
        const keys = rows.flatMap((row) => {
          const parsed = lsLicenseKey.safeParse(attrs(row));
          if (parsed.success) return [parsed.data];
          note(report, "license-key", row.id, "unexpected shape");
          bump(counts, "licenses_skipped");
          return [];
        });
        const ends = await sourceEnds(
          s,
          keys.map((k) => String(k.order_id)),
        );
        const out: Statement[][] = [];
        for (const key of keys) {
          const plan = await planOfItem(s, String(key.order_item_id), plans);
          if (plan === null) {
            note(report, "license-key", key.id, "its variant has no plan in Ownkey");
            bump(counts, "licenses_unmapped");
            continue;
          }
          // Lemon Squeezy enforces a key's own expiry; a key without one follows its subscription.
          const orderId = String(key.order_id);
          const source = ends.get(orderId);
          const end = key.expires_at ?? source?.end ?? null;
          const readAt = key.expires_at === null && source ? source.readAt : scope.now;
          // An interval plan never becomes lifetime for want of a date: a subscription key with
          // no date, or with no subscription read, gets one interval from its last payment.
          const undated = end === null && plan.interval !== null;
          if (undated) {
            note(
              report,
              "license-key",
              key.id,
              "no date from its key or a subscription; one interval from its last payment",
            );
            bump(counts, "licenses_without_source_date");
          }
          out.push(
            licenseRecords(
              scope,
              key,
              plan,
              undated
                ? { fromLatestPayment: true, readAt }
                : { endsAt: end === null ? null : isoOf(end), readAt },
            ),
          );
          bump(counts, "licenses_seen");
        }
        await runBatches(s, out);
      },
    },
    {
      name: "instances",
      first: "/v1/license-key-instances?page[size]=100",
      page: async (rows) => {
        const scope = scopeOf(s);
        const hasLemonIds = await lemonInstanceIdsAvailable(s.ctx.d1);
        // The instance listing spans every store of the API key.
        const planIds = (
          await s.ctx.db
            .selectDistinct({ planId: providerPrices.planId })
            .from(providerPrices)
            .where(eq(providerPrices.connectionId, s.connection.id))
        ).map((p) => p.planId);
        const keyIds = [...new Set(rows.map((r) => String(r.attributes.license_key_id)))];
        const owned = new Map<string, { id: string; productId: string }>();
        for (const ids of chunks(keyIds, 2)) {
          const found = await s.ctx.db
            .select({
              id: licenses.id,
              productId: licenses.productId,
              external: licenses.externalLicenseId,
            })
            .from(licenses)
            .where(
              and(
                eq(licenses.sellerId, scope.sellerId),
                eq(licenses.source, "lemonsqueezy"),
                inArray(licenses.externalLicenseId, ids),
                inArray(licenses.planId, planIds),
              ),
            );
          for (const f of found) if (f.external !== null) owned.set(f.external, f);
        }
        const out: Statement[][] = [];
        for (const row of rows) {
          const a = row.attributes as {
            license_key_id: number;
            identifier: string;
            name: string | null;
            created_at: string;
            updated_at: string;
          };
          const license = owned.get(String(a.license_key_id));
          if (!license) continue;
          const siteUrl = (a.name ?? "").trim() || a.identifier;
          const normalized = normalizeSiteUrl(siteUrl);
          const activeSite = sql`license_id = ${license.id} AND product_id = ${license.productId}
            AND site_url_normalized = ${normalized} AND kind <> 'machine' AND deactivated_at IS NULL`;
          const record = [
            statement(
              s.ctx.d1,
              sql`INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url,
                  site_url_normalized, kind, first_seen_at, last_seen_at, deactivated_at, created_at, updated_at)
                SELECT ${newId("act")}, ${scope.sellerId}, ${license.id}, ${license.productId}, ${a.identifier},
                  ${siteUrl}, ${normalized}, ${siteKind(siteUrl)}, ${isoOf(a.created_at)}, ${isoOf(a.updated_at)},
                  ${
                    hasLemonIds
                      ? sql`NULL`
                      : sql`CASE WHEN EXISTS (SELECT 1 FROM activations
                    WHERE ${activeSite}) THEN ${scope.now} ELSE NULL END`
                  }, ${scope.now}, ${scope.now}
                WHERE NOT EXISTS (SELECT 1 FROM activations WHERE license_id = ${license.id} AND instance_id = ${a.identifier})
                ${
                  hasLemonIds
                    ? sql`AND NOT EXISTS (SELECT 1 FROM activations WHERE ${activeSite})
                  AND NOT EXISTS (SELECT 1 FROM lemon_instance_ids
                    WHERE license_id = ${license.id} AND instance_id = ${a.identifier})`
                    : sql``
                }
                ON CONFLICT DO NOTHING`,
            ),
          ];
          if (hasLemonIds) {
            record.push(
              recordLemonInstanceIds(
                s.ctx.d1,
                sql`SELECT ${newId("lai")}, seller_id, license_id, ${a.identifier}, id,
                  CASE WHEN deactivated_at IS NOT NULL THEN 'site' END FROM activations
                WHERE ((${activeSite}) OR (license_id = ${license.id} AND product_id = ${license.productId}
                  AND instance_id = ${a.identifier} AND site_url_normalized = ${normalized} AND kind <> 'machine'))
                  AND NOT EXISTS (SELECT 1 FROM activations canonical WHERE canonical.license_id = ${license.id}
                    AND canonical.instance_id = ${a.identifier} AND canonical.site_url_normalized <> ${normalized})
                ORDER BY deactivated_at IS NOT NULL, id LIMIT 1`,
              ),
            );
          }
          out.push(record);
          bump(counts, "activations_seen");
        }
        await runBatches(s, out);
      },
    },
  ]);
}

export async function planRecords(s: Session): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const resource of [
    "customers",
    "orders",
    "subscription-invoices",
    "subscriptions",
    "license-keys",
  ]) {
    const page = await s.client.get<{ meta?: { page?: { total?: number } } }>(
      `/v1/${resource}?filter[store_id]=${s.connection.externalStoreId ?? ""}&page[size]=1`,
    );
    out[resource] = page.meta?.page?.total ?? 0;
  }
  return out;
}
