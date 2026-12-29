import { type SQL, sql } from "drizzle-orm";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import { hasColumn } from "../db/migrated";
import { newId } from "../ids";
import type { ProviderMoney } from "../providers/money";
import { confirmedRenewalRef } from "../providers/paddle-classic/refs";
import { addIntervalSql, type Interval } from "./dates";

export type Statement = D1PreparedStatement;

const dialect = new SQLiteAsyncDialect();

export function statement(d1: D1Database, query: SQL): Statement {
  const { sql: text, params } = dialect.sqlToQuery(query);
  return d1.prepare(text).bind(...params);
}

export function importedPaymentCutoff(licenseId: SQL, requireUnlinkedPeriod = false): SQL {
  const periodMatch = requireUnlinkedPeriod
    ? sql`AND ip.license_id = ${licenseId} AND ip.payment_id IS NULL`
    : sql``;
  // SQLite resolves the outer NULL when the EDD coverage column has not been migrated yet.
  return sql`(SELECT (
    SELECT coalesce(edd_payment_covered_through, ip.created_at) FROM license_periods ip
    WHERE ip.id = 'per_' || substr(${licenseId}, 5) ${periodMatch}
  ) FROM (SELECT NULL AS edd_payment_covered_through))`;
}

const ledgerPayment = (alias: string) => {
  const payment = sql.raw(alias);
  const cutoff = importedPaymentCutoff(sql`${payment}.license_id`);
  // An import from a sandbox store covers no live payment.
  const testImport = isTestPayment(
    sql`(SELECT payment_id FROM license_periods WHERE id = 'per_' || substr(${payment}.license_id, 5))`,
  );
  return sql`${payment}.kind IN ('new', 'renewal') AND NOT ${isTrialPayment(payment)} AND (
    (${payment}.imported_at IS NULL AND NOT (coalesce(${cutoff} >= ${payment}.paid_at, 0)
      AND ${testImport} <= ${isTestPayment(sql`${payment}.id`)}))
    OR (${payment}.imported_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM subscriptions s JOIN external_refs r ON r.connection_id = s.connection_id
      WHERE s.license_id = ${payment}.license_id AND s.seller_id = ${payment}.seller_id
        AND r.kind = ${confirmedRenewalRef} AND r.external_id = ${payment}.id
        AND r.target_id = ${payment}.id AND r.seller_id = s.seller_id
        AND NOT coalesce(${cutoff} >= coalesce(r.note, ${payment}.paid_at), 0)
    ))
  )`;
};

/** A free trial's order: its period ends with the trial, not after one plan interval. */
export function isTrialPayment(payment: SQL): SQL {
  return sql`(${payment}.amount = 0 AND ${payment}.imported_at IS NULL AND EXISTS (
    SELECT 1 FROM license_periods trial WHERE trial.payment_id = ${payment}.id
      AND trial.interval IS NULL AND trial.ends_at IS NOT NULL))`;
}

export function fullyRefunded(paymentId: SQL): SQL {
  return sql`(EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = ${paymentId}) AND (SELECT sum(r.amount) FROM refunds r WHERE r.payment_id = ${paymentId}) >= (SELECT refund_base.amount FROM payments refund_base WHERE refund_base.id = ${paymentId}))`;
}

function reversedAt(paymentId: SQL): SQL {
  return sql`(SELECT min(coalesce(refund_at, chargeback_at), coalesce(chargeback_at, refund_at))
    FROM (
      SELECT CASE WHEN sum(r.amount)
        >= (SELECT amount FROM payments WHERE id = ${paymentId})
        THEN max(CASE WHEN r.amount > 0 THEN r.refunded_at END) END AS refund_at,
        min(CASE WHEN r.kind = 'chargeback' AND EXISTS (SELECT 1 FROM external_refs x
          WHERE x.target_id = r.id AND x.seller_id = r.seller_id AND x.kind = 'chargeback_period')
          THEN r.refunded_at END) AS chargeback_at
      FROM refunds r WHERE r.payment_id = ${paymentId}
    ))`;
}

// The latest end of the periods the chain does not own (imported, manual) that existed when
// Ownkey recorded the payment, whatever their start.
function fixedEnd(licenseId: SQL, recordedAt: SQL, test: SQL): SQL {
  return sql`(SELECT max(f.ends_at) FROM license_periods f LEFT JOIN payments fp ON fp.id = f.payment_id WHERE f.license_id = ${licenseId} AND f.voided_at IS NULL AND f.ends_at IS NOT NULL AND f.created_at <= ${recordedAt} AND ${isTestPayment(sql`fp.id`)} <= ${test} AND (fp.id IS NULL OR NOT (${ledgerPayment("fp")})))`;
}

// A payment the import took over is no longer chained: its period, derived from its id, goes.
function dropUnchainedPeriods(d1: D1Database, license: SQL): Statement {
  return statement(
    d1,
    sql`DELETE FROM license_periods
      WHERE license_id = (SELECT id FROM licenses WHERE id = ${license}) AND payment_id IS NOT NULL
        AND id = 'per_' || substr(payment_id, 5)
        AND payment_id IN (SELECT p.id FROM payments p WHERE p.license_id = license_periods.license_id
          AND NOT (${ledgerPayment("p")}))`,
  );
}

export function isTestPayment(paymentId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM payments tp JOIN connections tc ON tc.id = tp.connection_id
    WHERE tp.id = ${paymentId} AND tc.mode = 'sandbox')`;
}

/** Periods paid live, added by hand or imported, as `p`. */
export const livePeriods = sql`license_periods p WHERE p.license_id = licenses.id
  AND NOT ${isTestPayment(sql`p.payment_id`)}`;

export function paidUntilOf(periods: SQL): SQL {
  return sql`CASE
    WHEN EXISTS (SELECT 1 FROM ${periods} AND p.voided_at IS NULL AND p.ends_at IS NULL) THEN NULL
    ELSE coalesce(
      (SELECT max(p.ends_at) FROM ${periods} AND p.voided_at IS NULL),
      (SELECT min(p.starts_at) FROM ${periods}),
      licenses.paid_until)
    END`;
}

export function paidUntilFromPeriods() {
  return paidUntilOf(sql`license_periods p WHERE p.license_id = licenses.id`);
}

export function blockingReversals() {
  // A test payment that is taken back leaves the time a license got without it. The import of a
  // refunded payment writes a period that names no payment, and that is test time too.
  const blocks = (payment: SQL) => sql`(NOT ${isTestPayment(payment)}
    OR NOT EXISTS (SELECT 1 FROM ${livePeriods} AND p.voided_at IS NULL
      AND NOT (p.payment_id IS NULL AND p.id = 'per_' || substr(licenses.id, 5)
        AND licenses.source = (SELECT ic.provider FROM payments ip
          JOIN connections ic ON ic.id = ip.connection_id WHERE ip.id = ${payment}))))`;
  const chargeback = sql`EXISTS (SELECT 1 FROM refunds r JOIN payments cp ON cp.id = r.payment_id WHERE cp.license_id = licenses.id AND r.kind = 'chargeback' AND r.refunded_at > coalesce(licenses.enabled_at, '') AND ${blocks(sql`cp.id`)})`;
  const purchase = sql.raw(
    "(SELECT p.id FROM payments p WHERE p.license_id = licenses.id AND p.kind = 'new' ORDER BY p.paid_at, p.id LIMIT 1)",
  );
  const purchaseRefunded = sql`(${purchase} IS NOT NULL AND ${fullyRefunded(purchase)} AND (SELECT max(r.refunded_at) FROM refunds r WHERE r.payment_id = ${purchase}) > coalesce(licenses.enabled_at, '') AND ${blocks(purchase)})`;
  return { chargeback, purchaseRefunded };
}

/** What a payment bought, when it is not the period of the license's current plan. */
export interface ChargedPeriod {
  paymentId: string | SQL;
  interval: Interval | null;
  count: number | null;
}

export function settle(
  d1: D1Database,
  license: SQL,
  now: string,
  charged?: ChargedPeriod,
): Statement[] {
  const lic = sql`(SELECT id FROM licenses WHERE id = ${license})`;
  const voidedAt = reversedAt(sql.raw("license_periods.payment_id"));
  const voidRefunded = statement(
    d1,
    sql`
    UPDATE license_periods
    SET voided_at = ${voidedAt},
        updated_at = ${now}
    WHERE license_id = ${lic} AND voided_at IS NULL AND payment_id IS NOT NULL
      AND ${voidedAt} IS NOT NULL`,
  );

  // Each payment starts at the later of its paid_at, the end of every earlier payment that was
  // still paid at that moment (refunded later, or never), and the fixed periods that existed.
  // Positions depend only on dates, never on the order events arrived in; a refund voids its
  // own period and moves no other. Time bought through a sandbox connection moves no live payment.
  const lid = sql.raw("(SELECT id FROM lic)");
  const earlier = sql`(SELECT max(json_extract(h.value, '$.e')) FROM json_each(chain.hist) h WHERE (json_extract(h.value, '$.g') IS NULL OR json_extract(h.value, '$.g') > pay.paid_at) AND json_extract(h.value, '$.t') <= pay.test)`;
  const fixed = fixedEnd(lid, sql.raw("pay.recorded_at"), sql.raw("pay.test"));
  const firstBase = sql`max(pay.paid_at, coalesce(${fixed}, pay.paid_at))`;
  const nextBase = sql`max(pay.paid_at, coalesce(${earlier}, pay.paid_at), coalesce(${fixed}, pay.paid_at))`;
  const endOf = (base: SQL) => addIntervalSql(base, sql.raw("pay.iv"), sql.raw("pay.ic"));
  const chain = statement(
    d1,
    sql`
    WITH RECURSIVE
    lic AS (
      SELECT l.id, l.seller_id, pl.interval AS iv, pl.interval_count AS ic
      FROM licenses l JOIN plans pl ON pl.id = l.plan_id WHERE l.id = ${lic}
    ),
    pay AS (
      SELECT p.id, p.paid_at, p.created_at AS recorded_at,
        row_number() OVER (ORDER BY p.paid_at, p.id) AS n,
        CASE WHEN per.id IS NOT NULL THEN per.interval
          ${charged ? sql`WHEN p.id = ${charged.paymentId} THEN ${charged.interval}` : sql``}
          ELSE lic.iv END AS iv,
        CASE WHEN per.id IS NOT NULL THEN per.interval_count
          ${charged ? sql`WHEN p.id = ${charged.paymentId} THEN ${charged.count}` : sql``}
          ELSE lic.ic END AS ic,
        coalesce(${reversedAt(sql.raw("p.id"))}, per.voided_at) AS gone,
        ${isTestPayment(sql.raw("p.id"))} AS test
      FROM payments p
      JOIN lic ON lic.id = p.license_id
      LEFT JOIN license_periods per ON per.payment_id = p.id
      WHERE ${ledgerPayment("p")}
    ),
    chain(n, id, starts, hist) AS (
      SELECT n, id, ${firstBase},
        json_array(json_object('e', ${endOf(firstBase)}, 'g', gone, 't', test))
      FROM pay WHERE n = 1
      UNION ALL
      SELECT pay.n, pay.id, ${nextBase},
        json_insert(chain.hist, '$[#]', json_object('e', ${endOf(nextBase)}, 'g', pay.gone, 't', pay.test))
      FROM chain JOIN pay ON pay.n = chain.n + 1
    )
    INSERT INTO license_periods
      (id, seller_id, license_id, payment_id, starts_at, ends_at, interval, interval_count, created_at, updated_at)
    SELECT 'per_' || substr(chain.id, 5), lic.seller_id, lic.id, chain.id, chain.starts,
      ${addIntervalSql(sql.raw("chain.starts"), sql.raw("pay.iv"), sql.raw("pay.ic"))},
      pay.iv, pay.ic, ${now}, ${now}
    FROM chain JOIN pay ON pay.n = chain.n CROSS JOIN lic
    WHERE true
    ON CONFLICT (id) DO UPDATE SET
      starts_at = excluded.starts_at,
      ends_at = excluded.ends_at,
      updated_at = excluded.updated_at
    WHERE license_periods.starts_at IS NOT excluded.starts_at
      OR license_periods.ends_at IS NOT excluded.ends_at`,
  );

  const paidUntil = paidUntilFromPeriods();
  const recompute = statement(
    d1,
    sql`
    UPDATE licenses SET paid_until = ${paidUntil}, updated_at = ${now}
    WHERE id = ${lic} AND paid_until IS NOT ${paidUntil}`,
  );

  const { chargeback, purchaseRefunded } = blockingReversals();
  const disable = statement(
    d1,
    sql`
    UPDATE licenses
    SET disabled_at = coalesce(disabled_at, ${now}),
        disabled_reason = CASE WHEN ${chargeback} THEN 'chargeback' ELSE 'refund' END,
        updated_at = ${now}
    WHERE id = ${lic} AND (
      (disabled_at IS NULL AND (${chargeback} OR ${purchaseRefunded}))
      OR (disabled_reason = 'refund' AND ${chargeback})
    )`,
  );

  return [dropUnchainedPeriods(d1, license), chain, voidRefunded, recompute, disable];
}

export interface NewPayment {
  id: string;
  sellerId: string;
  connectionId: string;
  customerId: SQL | string | null;
  license: SQL;
  /** Set for a sales-only plan, together with an empty license. */
  salesOnlyPlanId?: string | undefined;
  checkoutId?: string | null;
  externalPaymentId: string;
  externalSubscriptionId: string | null;
  externalOrderId: string | null;
  kind: "new" | "renewal" | "upgrade";
  amount: number;
  currency: string;
  money: ProviderMoney | null;
  receiptUrl?: string | undefined;
  paidAt: string;
  importedAt: string | null;
  onlyIf?: SQL;
}

export function hasPaymentMoneyColumns(d1: D1Database): Promise<boolean> {
  return hasColumn(d1, "payments", "tax_behavior");
}

export function hasPaymentReceiptColumn(d1: D1Database): Promise<boolean> {
  return hasColumn(d1, "payments", "receipt_url");
}

export function insertPayment(d1: D1Database, p: NewPayment, now: string): Statement {
  const moneyColumns =
    p.money === null ? sql`` : sql`, tax_amount, fee_amount, net_amount, tax_behavior`;
  const moneyValues =
    p.money === null
      ? sql``
      : sql`, ${p.money.taxAmount}, ${p.money.feeAmount}, ${p.money.netAmount}, ${p.money.taxBehavior}`;
  const receipt =
    p.receiptUrl === undefined
      ? { column: sql``, value: sql``, update: sql`` }
      : {
          column: sql`, receipt_url`,
          value: sql`, ${p.receiptUrl}`,
          update: sql`, receipt_url = coalesce(payments.receipt_url, excluded.receipt_url)`,
        };
  const plan =
    p.salesOnlyPlanId === undefined
      ? { column: sql``, value: sql``, update: sql`` }
      : {
          column: sql`, plan_id`,
          value: sql`, ${p.salesOnlyPlanId}`,
          update: sql`, plan_id = CASE WHEN payments.license_id IS NULL THEN coalesce(payments.plan_id, excluded.plan_id) END`,
        };
  return statement(
    d1,
    sql`
    INSERT INTO payments
      (id, seller_id, customer_id, license_id, connection_id, checkout_id, external_payment_id,
       external_subscription_id, external_order_id, kind, amount, currency, paid_at, imported_at,
       created_at, updated_at${moneyColumns}${receipt.column}${plan.column})
    SELECT ${p.id}, ${p.sellerId}, ${p.customerId}, ${p.license}, ${p.connectionId},
       ${p.checkoutId ?? null}, ${p.externalPaymentId}, ${p.externalSubscriptionId}, ${p.externalOrderId}, ${p.kind},
       ${p.amount}, ${p.currency}, ${p.paidAt}, ${p.importedAt}, ${now}, ${now}${moneyValues}${receipt.value}${plan.value}
    WHERE ${p.onlyIf ?? sql`1`}
    ON CONFLICT (connection_id, external_payment_id) DO UPDATE SET
      license_id = coalesce(payments.license_id, excluded.license_id),
      customer_id = coalesce(payments.customer_id, excluded.customer_id),
      updated_at = CASE WHEN payments.license_id IS NULL AND excluded.license_id IS NOT NULL THEN excluded.updated_at ELSE payments.updated_at END${receipt.update}${plan.update}`,
  );
}

export interface NewRefund {
  id: string;
  sellerId: string;
  connectionId: string;
  externalPaymentId: string;
  externalRefundId: string;
  kind: "refund" | "chargeback";
  amountMode?: "delta";
  refunded: number;
  providerTotal: number;
  refundedAt: string;
  evidence?: { taxAmount: number; feeAmount: number | null };
}

export function recordChargebackPeriod(d1: D1Database, refund: NewRefund): Statement[] {
  if (refund.kind !== "chargeback") return [];
  return [
    statement(
      d1,
      sql`INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id)
        SELECT ${newId("xrf")}, seller_id, connection_id, 'chargeback_period', external_refund_id, id
        FROM refunds WHERE id = ${refund.id}
        ON CONFLICT (connection_id, kind, external_id) DO NOTHING`,
    ),
  ];
}

// The refunded share is taken of the recorded payment's amount before tax. Unlike cumulative
// refund snapshots, a Polar dispute reports only the amount contested by that dispute.
export function insertRefund(d1: D1Database, r: NewRefund, now: string): Statement {
  const full = r.refunded >= r.providerTotal || r.providerTotal <= 0;
  // An initial invoice can confirm that a refund already reported by its order was full.
  const canCorrect = r.kind === "refund" && full && !r.evidence;
  const otherRefunds = canCorrect ? sql`AND x.external_refund_id <> ${r.externalRefundId}` : sql``;
  const recorded = sql`coalesce((SELECT sum(x.amount) FROM refunds x WHERE x.payment_id = p.id ${otherRefunds}), 0)`;
  const recordedRefunds = sql`coalesce((SELECT sum(x.amount) FROM refunds x WHERE x.payment_id = p.id AND x.kind = 'refund' ${otherRefunds}), 0)`;
  const share = r.evidence
    ? sql`${r.refunded}`
    : full
      ? sql`p.amount`
      : sql`min(p.amount - ${r.kind === "refund" ? 1 : 0}, cast(round(${r.refunded} * p.amount * 1.0 / ${r.providerTotal}) AS integer))`;
  const previous = r.evidence
    ? sql`0`
    : r.kind === "refund"
      ? recordedRefunds
      : r.amountMode === "delta"
        ? sql`0`
        : recorded;
  const amount = sql`min(${share} - ${previous}, p.amount - ${recorded})`;
  const conflict = canCorrect
    ? sql`DO UPDATE SET amount = excluded.amount, refunded_at = excluded.refunded_at,
      updated_at = excluded.updated_at
      WHERE refunds.payment_id = excluded.payment_id AND refunds.kind = 'refund'
        AND refunds.amount < excluded.amount`
    : sql`DO NOTHING`;
  const evidenceColumns = r.evidence ? sql`, tax_amount, fee_amount` : sql``;
  const evidenceValues = r.evidence
    ? sql`, ${r.evidence.taxAmount}, ${r.evidence.feeAmount}`
    : sql``;
  return statement(
    d1,
    sql`
    INSERT INTO refunds
      (id, seller_id, payment_id, connection_id, external_refund_id, kind, amount, currency,
       refunded_at, created_at, updated_at${evidenceColumns})
    SELECT ${r.id}, p.seller_id, p.id, p.connection_id, ${r.externalRefundId}, ${r.kind},
      max(0, ${amount}), p.currency, ${r.refundedAt}, ${now}, ${now}${evidenceValues}
    FROM payments p
    WHERE p.seller_id = ${r.sellerId} AND p.connection_id = ${r.connectionId}
      AND p.external_payment_id = ${r.externalPaymentId}
      AND (${r.kind} = 'chargeback' OR ${amount} > 0)
    ON CONFLICT (connection_id, external_refund_id) ${conflict}`,
  );
}

export function licenseOfSubscription(connectionId: string, externalSubscriptionId: string): SQL {
  return sql`(SELECT license_id FROM subscriptions WHERE connection_id = ${connectionId} AND external_subscription_id = ${externalSubscriptionId})`;
}

export function licenseOfOrder(sellerId: string, externalOrderId: string): SQL {
  return sql`(SELECT id FROM licenses WHERE seller_id = ${sellerId} AND external_order_id = ${externalOrderId} ORDER BY created_at, id LIMIT 1)`;
}
