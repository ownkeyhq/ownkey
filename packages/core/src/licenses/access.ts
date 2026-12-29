import { and, DrizzleQueryError, eq, type SQL, sql } from "drizzle-orm";
import {
  paymentCancellationKey,
  refundCancellationEvent,
  refundCancellationKey,
} from "../billing/refund-cancellation";
import {
  connections,
  externalRefs,
  licensePeriods,
  licenses,
  payments,
  planGrants,
  plans,
  products,
  providerEvents,
  refunds,
  subscriptions,
} from "../db/schema";
import type { Db, OpContext } from "../ops/context";
import { confirmedRenewalRef } from "../providers/paddle-classic/refs";
import { livePeriods, paidUntilOf } from "./ledger";

export function normalizeKey(key: string): string {
  return key.replace(/\s+/g, "").toUpperCase();
}

export type LicenseState = "valid" | "expired" | "disabled";
/** `test`: only time bought through a sandbox connection is left on the license. */
export type FileState = LicenseState | "test";

const cutoff = sql`${connections.closesAt} IS NOT NULL
  AND ${subscriptions.currentPeriodEnd} IS NOT NULL
  AND julianday(${connections.closesAt}) < julianday(${subscriptions.currentPeriodEnd})`;

function retryingAt(now: string) {
  return sql`${subscriptions.status} = 'past_due' AND NOT (
    ${connections.provider} = 'lemonsqueezy'
    AND ${connections.state} = 'closed'
    AND julianday(${connections.closesAt}) < julianday(${now})
    AND ${cutoff}
  )`;
}

function hasSubscription(condition: SQL) {
  return sql`EXISTS (
    SELECT 1 FROM ${subscriptions}
    JOIN ${connections} ON ${connections.id} = ${subscriptions.connectionId}
      AND ${connections.sellerId} = ${subscriptions.sellerId}
    WHERE ${subscriptions.licenseId} = ${licenses.id}
      AND ${subscriptions.sellerId} = ${licenses.sellerId}
      AND (${condition})
  )`;
}

export function pastDueAt(now: string) {
  return hasSubscription(retryingAt(now));
}

// Older schemas resolve the unqualified column to the zero in the enclosing SELECT.
const graceBlocked = sql`(SELECT (
  SELECT grace_blocked FROM subscriptions snapshot WHERE snapshot.id = ${subscriptions.id}
) FROM (SELECT 0 AS grace_blocked))`;
const graceSnapshotAt = sql`(SELECT (
  SELECT grace_snapshot_at FROM subscriptions snapshot WHERE snapshot.id = ${subscriptions.id}
) FROM (SELECT NULL AS grace_snapshot_at))`;

function hasGraceSubscription(condition: SQL, paidUntil: SQL) {
  // A refund cancellation may already be queued while the provider still reports an active subscription.
  return hasSubscription(sql`(${condition}) AND NOT ${graceBlocked} AND NOT EXISTS (
    SELECT 1 FROM ${payments}
    JOIN ${refunds} ON ${refunds.paymentId} = ${payments.id}
      AND ${refunds.sellerId} = ${payments.sellerId}
    LEFT JOIN ${providerEvents} ON ${providerEvents.connectionId} = ${refunds.connectionId}
      AND ${providerEvents.sellerId} = ${refunds.sellerId}
      AND ${providerEvents.externalEventId} IN (${refundCancellationKey} || ${refunds.externalRefundId},
        ${paymentCancellationKey} || ${payments.externalPaymentId})
      AND ${providerEvents.type} = ${refundCancellationEvent}
    LEFT JOIN ${licensePeriods} ON ${licensePeriods.paymentId} = ${payments.id}
      AND ${licensePeriods.sellerId} = ${payments.sellerId}
    WHERE ${payments.licenseId} = ${licenses.id}
      AND ${payments.sellerId} = ${licenses.sellerId}
      AND ${refunds.connectionId} = ${subscriptions.connectionId}
      AND ((${payments.connectionId} = ${subscriptions.connectionId} AND (
        ${payments.externalSubscriptionId} = ${subscriptions.externalSubscriptionId}
        OR (${payments.externalSubscriptionId} IS NULL AND ${subscriptions.externalOrderId} IN
          (${payments.externalOrderId}, ${payments.externalPaymentId}))
      )) OR EXISTS (
        SELECT 1 FROM ${externalRefs}
        WHERE ${externalRefs.sellerId} = ${licenses.sellerId}
          AND ${externalRefs.connectionId} = ${subscriptions.connectionId}
          AND ${externalRefs.kind} = ${confirmedRenewalRef}
          AND ${externalRefs.externalId} = ${payments.id}
          AND ${externalRefs.targetId} = ${payments.id}
      ))
      AND (
        (${providerEvents.id} IS NOT NULL AND (
          ${providerEvents.status} = 'pending'
          OR coalesce(julianday(${graceSnapshotAt}), 0) <=
            julianday(coalesce(${providerEvents.processedAt}, ${providerEvents.updatedAt}))
        ))
        OR (${providerEvents.id} IS NULL
          AND coalesce(julianday(${graceSnapshotAt}), 0) <= julianday(${licensePeriods.voidedAt})
          AND NOT EXISTS (
            SELECT 1 FROM license_periods restored
            JOIN payments renewal ON renewal.id = restored.payment_id
              AND renewal.seller_id = restored.seller_id
            WHERE restored.license_id = ${licenses.id} AND restored.seller_id = ${licenses.sellerId}
              AND restored.voided_at IS NULL AND restored.ends_at = ${paidUntil}
              AND renewal.kind = 'renewal' AND julianday(renewal.paid_at) > julianday(${licensePeriods.voidedAt})
          )
          AND (
            julianday(${licensePeriods.endsAt}) > julianday(${paidUntil})
            OR (${licensePeriods.endsAt} IS NULL
              AND julianday(${licensePeriods.startsAt}) >= julianday(${paidUntil}))
          ))
      )
  )`);
}

// Before the migration, the inner SELECT resolves grace_days to the outer zero.
const graceDays = sql`(SELECT (
  SELECT grace_days FROM plans grace_plan
  WHERE grace_plan.id = ${licenses.planId} AND grace_plan.seller_id = ${licenses.sellerId}
) FROM (SELECT 0 AS grace_days))`;
function graceDeadlineOf(paidUntil: SQL) {
  return sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${paidUntil},
    nullif(max(0, ${graceDays}), 0) || ' days')`;
}
const paidUntilColumn = sql`${licenses.paidUntil}`;
const graceDeadline = graceDeadlineOf(paidUntilColumn);

function graceEligibleAt(now: string, paidUntil = paidUntilColumn, billed = sql`1`) {
  return hasGraceSubscription(
    sql`(${retryingAt(now)} OR
      (${subscriptions.status} = 'active' AND NOT ${subscriptions.cancelAtPeriodEnd}
        AND NOT (${cutoff}))) AND ${billed}`,
    paidUntil,
  );
}

// Unlike paymentGraceUntil, a deadline must stay comparable after grace ends.
export function accessUntilAt(now: string) {
  return sql<string | null>`CASE WHEN ${licenses.source} <> 'trial' AND ${graceDeadline} IS NOT NULL
    AND ${graceEligibleAt(now)} THEN ${graceDeadline} ELSE ${licenses.paidUntil} END`;
}

function stateAt(now: string, paidUntil: SQL, graceEligible: SQL) {
  return sql<LicenseState>`CASE
    WHEN ${licenses.disabledAt} IS NOT NULL THEN 'disabled'
    WHEN julianday(${paidUntil}) > julianday(${now}) THEN 'valid'
    WHEN ${licenses.source} = 'trial' THEN 'expired'
    WHEN ${paidUntil} IS NULL THEN 'valid'
    WHEN ${graceDeadlineOf(paidUntil)} > ${now} AND ${graceEligible} THEN 'valid'
    ELSE 'expired'
  END`;
}

export function accessStateAt(now: string) {
  return stateAt(now, paidUntilColumn, graceEligibleAt(now));
}

// In production, time bought through a sandbox connection keeps the license valid but opens no
// release files. Other environments sell only through sandbox connections, so there it counts.
export function fileStateAt(now: string, { keyMode }: Pick<OpContext, "keyMode">) {
  if (keyMode !== "live") return sql<FileState>`${accessStateAt(now)}`.as("file_state");
  // The join starts at the seller's sandbox connections, so without one no payment is read.
  const testPeriods = sql`EXISTS (SELECT 1 FROM connections tc
    CROSS JOIN payments tp ON tp.connection_id = tc.id AND tp.license_id = ${licenses.id}
    CROSS JOIN license_periods p ON p.payment_id = tp.id
    WHERE tc.seller_id = ${licenses.sellerId} AND tc.mode = 'sandbox')`;
  // Time added by hand can start after the test time: it opens files from its first day.
  const started = sql`${livePeriods} AND (p.payment_id IS NOT NULL OR p.starts_at <= ${now})`;
  const paidUntil = sql`file.paid_until`;
  // D1 limits how deep one expression nests, so the date comes from a subquery.
  return sql<FileState>`(SELECT CASE
    WHEN ${licenses.disabledAt} IS NULL AND file.test
      AND NOT EXISTS (SELECT 1 FROM ${started} AND p.voided_at IS NULL) THEN 'test'
    ELSE ${stateAt(now, paidUntil, graceEligibleAt(now, paidUntil, sql`${connections.mode} <> 'sandbox'`))}
  END FROM (SELECT test, CASE WHEN test THEN ${paidUntilOf(started)}
    ELSE ${licenses.paidUntil} END AS paid_until
    FROM (SELECT ${testPeriods} AS test)) file)`.as("file_state");
}

export function paymentGraceUntil(now: string) {
  return sql<string | null>`CASE
    WHEN ${licenses.source} <> 'trial' AND ${licenses.disabledAt} IS NULL
      AND ${graceDeadline} > ${now} AND ${hasGraceSubscription(retryingAt(now), paidUntilColumn)}
      THEN ${graceDeadline}
  END`;
}

export interface LicenseForProduct {
  id: string;
  sellerId: string;
  productId: string;
  planId: string;
  source: string;
  paidUntil: string | null;
  state: LicenseState;
  fileState: FileState;
  activationLimit: number | null;
  freeSites: number;
  siteExemption: boolean;
  downloads: "while_paid" | "lifetime";
}

export interface ProductRef {
  id: string;
  sellerId: string;
  name: string;
}

export async function publicProduct(db: Db, productId: string): Promise<ProductRef | null> {
  if (!/^prd_[0-9a-z]{1,40}$/.test(productId)) return null;
  const [row] = await db
    .select({
      id: products.id,
      sellerId: products.sellerId,
      name: products.name,
    })
    .from(products)
    .where(eq(products.id, productId))
    .limit(1);
  return row ?? null;
}

export async function licenseForProduct(
  db: Db,
  product: ProductRef,
  key: string | { id: string },
  now: Date,
  environment: Pick<OpContext, "keyMode">,
): Promise<LicenseForProduct | null> {
  const normalized = typeof key === "string" ? normalizeKey(key) : key;
  if (typeof normalized === "string" && (!normalized || normalized.length > 200)) return null;
  const [row] = await db
    .select({
      id: licenses.id,
      sellerId: licenses.sellerId,
      productId: licenses.productId,
      planId: licenses.planId,
      source: licenses.source,
      paidUntil: licenses.paidUntil,
      state: accessStateAt(now.toISOString()),
      fileState: fileStateAt(now.toISOString(), environment),
      activationLimit: licenses.activationLimit,
      freeSites: sql<number>`coalesce(${licenses.freeSites}, ${plans.freeSites})`,
      siteExemption: licenses.siteExemption,
      downloads: plans.downloads,
    })
    .from(licenses)
    .innerJoin(plans, eq(plans.id, licenses.planId))
    .innerJoin(
      planGrants,
      and(eq(planGrants.planId, licenses.planId), eq(planGrants.productId, product.id)),
    )
    .where(
      and(
        eq(licenses.sellerId, product.sellerId),
        typeof normalized === "string"
          ? eq(licenses.keyNormalized, normalized)
          : eq(licenses.id, normalized.id),
      ),
    )
    .limit(1)
    .catch((error: unknown) => {
      // Drizzle includes the bound license key in its query error.
      if (error instanceof DrizzleQueryError) {
        throw new Error("License lookup failed", { cause: error.cause });
      }
      throw error;
    });
  return row ?? null;
}

export function mayDownload({
  state,
  downloads,
  source,
}: Pick<LicenseForProduct, "downloads" | "source"> & { state: FileState }) {
  return (
    state === "valid" || (state === "expired" && downloads === "lifetime" && source !== "trial")
  );
}

export function fileDenial(
  license: Pick<LicenseForProduct, "state" | "fileState" | "downloads" | "source">,
): "disabled" | "expired" | "test_purchase" | null {
  if (license.state === "disabled") return "disabled";
  if (mayDownload({ ...license, state: license.fileState })) return null;
  return mayDownload(license) ? "test_purchase" : "expired";
}
