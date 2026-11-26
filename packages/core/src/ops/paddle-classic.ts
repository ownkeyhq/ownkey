import { isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { eddLicenseBinding } from "../billing/import-bindings";
import { connections, historicalPaddleAdjustments, subscriptions } from "../db/schema";
import { newId } from "../ids";
import {
  hasPaymentMoneyColumns,
  hasPaymentReceiptColumn,
  settle,
  statement,
} from "../licenses/ledger";
import { eddLicenseRef, selectEddSources } from "../providers/edd/connection";
import { eddOrderLicenseRef } from "../providers/edd/write-history";
import {
  classicOneOffOrderId,
  classicOrderId,
  classicSubscriptionId,
} from "../providers/paddle-classic/events";
import {
  hasHistoricalPaddleAdjustments,
  historicalPaddleOrderConflict,
} from "../providers/paddle-classic/history";
import {
  confirmedRenewalRef,
  hasOneOffOrder,
  initialOrderRef,
  oneOffOrderRef,
  oneOffReceiptRef,
  renewalOrderRef,
  renewalPaymentRef,
  taxOrderRef,
} from "../providers/paddle-classic/refs";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { findPaymentConnection, id, isoTime, nowIso } from "./shared";

const replacementRenewal = "replacement_renewal";
const anchorPaymentKinds = {
  initial_purchase: "new",
  [replacementRenewal]: "renewal",
  replacement_upgrade: "upgrade",
} as const;

async function liveClassicConnection(ctx: OpContext, connectionId: string) {
  const connection = await findPaymentConnection(ctx, connectionId);
  if (
    connection.provider !== "paddle_classic" ||
    connection.mode !== "live" ||
    connection.state === "closed"
  ) {
    throw new Refusal("invalid_input", "A live, open Paddle Classic connection is required", 400);
  }
  return connection;
}

const orderRefs = sql`${initialOrderRef}, ${renewalOrderRef}, ${oneOffOrderRef}, ${taxOrderRef}`;

const historicalOrder = {
  connection: id("connection"),
  license: id("license"),
  order_id: classicOrderId,
  amount: z.int().nonnegative(),
  tax_amount: z.int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  paid_at: isoTime,
};

export const paddleClassicOps = [
  defineOp({
    name: "connections.importPaddleClassicPayment",
    summary: "Import a verified Paddle Classic subscription payment as history on an EDD license.",
    scope: "admin",
    input: z.object({
      ...historicalOrder,
      subscription_id: classicSubscriptionId,
      subscription_payment_id: classicSubscriptionId,
    }),
    output: z.object({ payment: id("payment") }),
    http: {
      method: "POST",
      path: "/v1/connections/{connection}/paddle-classic/historical-payments",
    },
    handler: async (ctx, input) => {
      const { id: connection, sellerId } = await liveClassicConnection(ctx, input.connection);
      const now = nowIso(ctx);
      const paidAt = new Date(input.paid_at).toISOString();
      const {
        order_id: order,
        subscription_payment_id: external,
        subscription_id: subscription,
        license,
        amount,
        tax_amount: tax,
        currency,
      } = input;
      const payment = newId("pay");
      if (!(await hasPaymentMoneyColumns(ctx.d1))) {
        throw new Refusal("unavailable", "Payment tax storage is unavailable", 503);
      }
      const conflict = await historicalPaddleOrderConflict(
        ctx.d1,
        sellerId,
        connection,
        order,
        payment,
      );
      const [, matched] = await ctx.d1.batch<{ id: string }>([
        statement(
          ctx.d1,
          sql`
          INSERT INTO payments (id, seller_id, connection_id, license_id, customer_id, kind,
            external_payment_id, external_order_id, external_subscription_id, amount, tax_amount,
            currency, paid_at, imported_at, created_at, updated_at)
          SELECT ${payment}, ${sellerId}, ${connection}, l.id, l.customer_id, 'renewal',
            ${external}, ${order}, ${subscription}, ${amount}, ${tax}, ${currency}, ${paidAt},
            ${now}, ${now}, ${now}
          FROM licenses l
          JOIN customers buyer ON buyer.id = l.customer_id AND buyer.seller_id = l.seller_id
          JOIN connections con ON con.id = ${connection} AND con.state <> 'closed'
          WHERE l.id = ${license} AND l.seller_id = ${sellerId} AND l.source = 'edd'
            AND ${paidAt} <= ${now} AND NOT ${conflict}
            AND NOT EXISTS (
              SELECT 1 FROM subscriptions s WHERE s.connection_id = ${connection}
                AND (s.external_order_id = ${order}
                  OR (s.external_subscription_id = ${subscription} AND s.license_id IS NOT l.id))
            )
            AND NOT EXISTS (
              SELECT 1 FROM payments p WHERE p.connection_id = ${connection}
                AND (p.external_order_id = ${order}
                  OR (p.external_subscription_id = ${subscription} AND p.license_id IS NOT l.id))
            )
            AND NOT EXISTS (
              SELECT 1 FROM external_refs r WHERE r.connection_id = ${connection}
                AND ((r.kind IN (${orderRefs}) AND r.external_id = ${order})
                  OR (r.kind = ${renewalPaymentRef} AND r.external_id = ${external}))
            )
          ON CONFLICT (connection_id, external_payment_id) DO NOTHING`,
        ),
        statement(
          ctx.d1,
          sql`SELECT id FROM payments
          WHERE connection_id = ${connection} AND seller_id = ${sellerId} AND license_id = ${license}
            AND external_payment_id = ${external} AND external_order_id = ${order}
            AND external_subscription_id = ${subscription} AND imported_at IS NOT NULL
            AND amount = ${amount} AND tax_amount = ${tax} AND currency = ${currency} AND paid_at = ${paidAt}`,
        ),
      ]);
      const row = matched?.results[0];
      if (!row)
        throw new Refusal("conflict", "The historical Classic payment evidence conflicts", 409);
      return { payment: row.id };
    },
  }),
  defineOp({
    name: "connections.fillPaddleClassicPaymentTax",
    summary: "Fill missing tax on an EDD payment from its verified Paddle Classic order.",
    scope: "admin",
    input: z.object({ ...historicalOrder, payment: id("payment") }),
    output: z.object({ payment: id("payment") }),
    http: {
      method: "POST",
      path: "/v1/connections/{connection}/paddle-classic/historical-payment-tax",
    },
    handler: async (ctx, input) => {
      const { id: connection, sellerId } = await liveClassicConnection(ctx, input.connection);
      const now = nowIso(ctx);
      const { payment, license, order_id: order, amount, tax_amount: tax, currency } = input;
      const paidAt = new Date(input.paid_at).toISOString();
      const note = JSON.stringify({ paidAt, tax });
      const gross = amount + tax;
      const grossNote = JSON.stringify({ paidAt, tax, gross });
      if (!(await hasPaymentMoneyColumns(ctx.d1))) {
        throw new Refusal("unavailable", "Payment tax storage is unavailable", 503);
      }
      const conflict = await historicalPaddleOrderConflict(
        ctx.d1,
        sellerId,
        connection,
        order,
        payment,
      );
      const exact = sql`SELECT 1 FROM external_refs WHERE connection_id = ${connection}
        AND kind = ${taxOrderRef} AND external_id = ${order} AND target_id = ${payment}
        AND note IN (${note}, ${grossNote})`;
      const archived = (await hasHistoricalPaddleAdjustments(ctx.d1))
        ? sql`coalesce((SELECT sum(h.amount) FROM historical_paddle_adjustments h
            WHERE h.payment_id = p.id), 0)`
        : sql`0`;
      const liveRefunds = sql`(SELECT sum(r.amount) FROM refunds r WHERE r.payment_id = ${payment})`;
      const refundsExceed = sql`(p.amount <> ${amount} AND
        coalesce(${liveRefunds}, 0) + ${archived} > ${amount})`;
      const grossCorrectionRef = newId("xrf");
      const candidate = sql`
        SELECT p.id FROM payments p
        JOIN licenses l ON l.id = p.license_id AND l.seller_id = p.seller_id AND l.customer_id = p.customer_id
        JOIN products product ON product.id = l.product_id AND product.seller_id = l.seller_id
        JOIN connections src ON src.id = p.connection_id AND src.seller_id = p.seller_id
        JOIN connections con ON con.id = ${connection} AND con.state <> 'closed'
        WHERE p.id = ${payment} AND p.seller_id = ${sellerId} AND l.id = ${license} AND l.source = 'edd'
          AND src.provider = 'edd' AND src.mode = 'live' AND src.brand_id = product.brand_id
          AND p.imported_at IS NOT NULL AND p.external_payment_id = 'edd-order:' || p.external_order_id
          AND p.amount IN (${amount}, ${gross}) AND p.currency = ${currency}
          AND ${paidAt} <= ${now} AND abs(unixepoch(p.paid_at) - unixepoch(${paidAt})) <= 172800
          AND NOT ${conflict}
          AND NOT EXISTS (
            SELECT 1 FROM payments native WHERE native.connection_id = ${connection}
              AND native.external_order_id = ${order}
          )
          AND NOT EXISTS (
            SELECT 1 FROM external_refs r WHERE r.connection_id = ${connection}
              AND r.kind IN (${orderRefs})
              AND ((r.external_id = ${order} AND r.target_id IS NOT p.id)
                OR (r.target_id = p.id AND r.external_id <> ${order})
                OR (r.kind = ${taxOrderRef} AND r.external_id = ${order}
                  AND r.note IS NOT ${note} AND r.note IS NOT ${grossNote}))
          )`;
      const [blocked, , , matched] = await ctx.d1.batch<{ id: string }>([
        statement(
          ctx.d1,
          sql`SELECT p.id FROM payments p
          WHERE p.id = (${candidate}) AND p.tax_amount IS NULL AND ${refundsExceed}`,
        ),
        statement(
          ctx.d1,
          sql`
          INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id, note, created_at, updated_at)
          SELECT CASE WHEN p.amount <> ${amount} THEN ${grossCorrectionRef} ELSE ${newId("xrf")} END,
            ${sellerId}, ${connection}, ${taxOrderRef}, ${order}, p.id,
            CASE WHEN p.amount <> ${amount} THEN ${grossNote} ELSE ${note} END, ${now}, ${now}
          FROM payments p WHERE p.id = (${candidate}) AND p.tax_amount IS NULL AND NOT ${refundsExceed}
          ON CONFLICT (connection_id, kind, external_id) DO NOTHING`,
        ),
        statement(
          ctx.d1,
          sql`UPDATE payments AS p SET amount = ${amount}, tax_amount = ${tax}, updated_at = ${now}
          WHERE p.id = (${candidate}) AND p.tax_amount IS NULL AND NOT ${refundsExceed}
            AND EXISTS (${exact})`,
        ),
        statement(
          ctx.d1,
          sql`SELECT id FROM payments
          WHERE id = (${candidate}) AND amount = ${amount} AND tax_amount = ${tax} AND EXISTS (${exact})`,
        ),
        ...settle(
          ctx.d1,
          sql`CASE WHEN ${liveRefunds} = ${amount}
            AND EXISTS (SELECT 1 FROM external_refs WHERE id = ${grossCorrectionRef})
            THEN ${license} END`,
          now,
        ),
      ]);
      if (blocked?.results[0]) {
        throw new Refusal(
          "refunds_exceed_corrected_amount",
          "Recorded refunds exceed the corrected pre-tax payment amount",
          409,
        );
      }
      if (!matched?.results[0]) {
        throw new Refusal("conflict", "The Classic order or EDD tax evidence conflicts", 409);
      }
      return { payment };
    },
  }),
  defineOp({
    name: "connections.importPaddleClassicAdjustment",
    summary:
      "Record a verified historical Paddle Classic adjustment without changing license access.",
    scope: "admin",
    input: z.object({
      connection: id("connection"),
      payment: id("payment"),
      edd_order_id: z
        .string()
        .regex(/^[1-9][0-9]*$/)
        .max(32)
        .optional(),
      order_id: z.union([classicOrderId, classicOneOffOrderId]),
      adjustment_id: classicSubscriptionId,
      kind: z.enum(["refund", "chargeback"]),
      amount: z.int().positive().describe("Verified pre-tax amount in minor units"),
      tax_amount: z.int().nonnegative().optional(),
      currency: z.string().regex(/^[A-Z]{3}$/),
      refunded_at: isoTime,
    }),
    output: z.object({ adjustment: id("refund") }),
    http: {
      method: "POST",
      path: "/v1/connections/{connection}/paddle-classic/historical-adjustments",
    },
    handler: async (ctx, input) => {
      const {
        id: connection,
        sellerId,
        provider,
        mode,
      } = await findPaymentConnection(ctx, input.connection);
      if (provider !== "paddle_classic" || mode !== "live") {
        throw new Refusal(
          "invalid_input",
          "A live-mode Paddle Classic connection is required",
          400,
        );
      }
      const { payment, order_id: order, adjustment_id: adjustment, kind, amount, currency } = input;
      const tax = input.tax_amount ?? null;
      const refundedAt = new Date(input.refunded_at).toISOString();
      const now = nowIso(ctx);
      const archive = historicalPaddleAdjustments;
      if (!(await hasHistoricalPaddleAdjustments(ctx.d1))) {
        throw new Refusal("unavailable", "Historical adjustment storage is unavailable", 503);
      }
      const [, matched] = await ctx.d1.batch<{ id: string }>([
        statement(
          ctx.d1,
          sql`
            INSERT INTO ${archive} (id, seller_id, payment_id, connection_id, external_refund_id,
              external_order_id, kind, amount, currency, tax_amount, refunded_at, created_at, updated_at)
            SELECT ${newId("ref")}, p.seller_id, p.id, ${connection}, ${adjustment}, ${order},
              ${kind}, ${amount}, ${currency}, ${tax}, ${refundedAt}, ${now}, ${now}
            FROM payments p
            JOIN connections src ON src.id = p.connection_id AND src.seller_id = p.seller_id
            JOIN customers buyer ON buyer.id = p.customer_id AND buyer.seller_id = p.seller_id
            WHERE p.id = ${payment} AND p.seller_id = ${sellerId}
              AND src.mode = 'live' AND (
                (src.provider = 'edd' AND (
                  p.license_id IS NULL OR EXISTS (
                    SELECT 1 FROM licenses l JOIN products product ON product.id = l.product_id
                    WHERE l.id = p.license_id AND l.seller_id = p.seller_id
                      AND l.customer_id = buyer.id AND l.source = 'edd'
                      AND product.seller_id = p.seller_id AND product.brand_id = src.brand_id
                  )
                ) AND p.external_order_id = ${input.edd_order_id ?? null}
                  AND p.external_payment_id = 'edd-order:' || p.external_order_id
                ) OR (
                  ${input.edd_order_id ?? null} IS NULL AND p.connection_id = ${connection}
                  AND src.provider = 'paddle_classic' AND p.external_order_id = ${order}
                  AND p.external_subscription_id IS NOT NULL AND p.kind = 'renewal'
                )
              )
              AND p.imported_at IS NOT NULL AND p.currency = ${currency}
              AND ${refundedAt} BETWEEN p.paid_at AND p.imported_at AND ${refundedAt} <= ${now}
              AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id)
              AND NOT EXISTS (
                SELECT 1 FROM payments native JOIN connections c ON c.id = native.connection_id
                WHERE native.seller_id = p.seller_id AND c.seller_id = p.seller_id
                  AND c.provider = 'paddle_classic' AND c.mode = 'live'
                  AND native.external_order_id = ${order} AND native.id <> p.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM external_refs ref JOIN connections c ON c.id = ref.connection_id
                WHERE ref.seller_id = p.seller_id AND c.seller_id = p.seller_id
                  AND c.provider = 'paddle_classic' AND c.mode = 'live'
                  AND ref.kind IN (${initialOrderRef}, ${renewalOrderRef}, ${oneOffOrderRef}, ${taxOrderRef})
                  AND (
                    (ref.external_id = ${order} AND
                      (ref.connection_id <> ${connection} OR ref.target_id IS NOT p.id))
                    OR (ref.target_id = p.id AND
                      (ref.connection_id <> ${connection} OR ref.external_id <> ${order}))
                  )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${archive} h
                WHERE h.seller_id = p.seller_id AND (
                  (h.external_order_id = ${order} AND
                    (h.connection_id <> ${connection} OR h.payment_id <> p.id))
                  OR (h.payment_id = p.id AND
                    (h.connection_id <> ${connection} OR h.external_order_id <> ${order}))
                  OR (h.connection_id = ${connection} AND h.external_refund_id = ${adjustment}
                    AND h.kind <> ${kind})
                )
              )
              AND ${amount} <= p.amount - coalesce((
                SELECT sum(h.amount) FROM ${archive} h WHERE h.payment_id = p.id
              ), 0)
            ON CONFLICT (connection_id, kind, external_refund_id) DO NOTHING`,
        ),
        statement(
          ctx.d1,
          sql`SELECT h.id FROM ${archive} h JOIN payments p ON p.id = h.payment_id
            WHERE h.seller_id = ${sellerId} AND h.connection_id = ${connection} AND h.kind = ${kind}
              AND h.external_refund_id = ${adjustment} AND h.external_order_id = ${order}
              AND h.payment_id = ${payment} AND (
                p.external_order_id = ${input.edd_order_id ?? null}
                OR (${input.edd_order_id ?? null} IS NULL AND p.connection_id = ${connection}
                  AND p.external_order_id = ${order} AND p.imported_at IS NOT NULL)
              )
              AND h.amount = ${amount} AND h.currency = ${currency} AND h.tax_amount IS ${tax}
              AND h.refunded_at = ${refundedAt}`,
        ),
      ]);
      const row = matched?.results[0];
      if (!row) {
        throw new Refusal(
          "conflict",
          "The historical adjustment or EDD payment evidence conflicts",
          409,
        );
      }
      return { adjustment: row.id };
    },
  }),
  defineOp({
    name: "connections.bindPaddleClassicSubscription",
    summary:
      "Bind a verified Paddle Classic subscription and initial order to its imported EDD payment. Supply the verified current recurring amount before tax in minor units and its currency, or omit both if the price is unknown.",
    scope: "admin",
    input: z
      .object({
        connection: id("connection"),
        license: id("license"),
        imported_payment: id("payment"),
        anchor_mode: z
          .enum(["initial_purchase", replacementRenewal, "replacement_upgrade"])
          .optional()
          .describe(
            "Defaults to initial_purchase. Use replacement_renewal or replacement_upgrade when the initial Classic charge was imported as the corresponding verified EDD renewal or upgrade on the existing license.",
          ),
        subscription_id: classicSubscriptionId,
        order_id: classicOrderId,
        recurring_amount: z.int().nonnegative().optional(),
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .optional(),
        status: z.enum(subscriptions.status.enumValues),
        observed_at: isoTime,
        current_period_end: isoTime.nullable().describe("Use null for a paused profile"),
      })
      .refine(
        (input) => (input.recurring_amount === undefined) === (input.currency === undefined),
        {
          message: "Supply both recurring_amount and currency, or omit both",
        },
      )
      .meta({
        dependentRequired: { recurring_amount: ["currency"], currency: ["recurring_amount"] },
      }),
    output: z.object({ subscription: id("subscription") }),
    http: { method: "POST", path: "/v1/connections/{connection}/paddle-classic/subscriptions" },
    handler: async (ctx, input) => {
      const connection = await liveClassicConnection(ctx, input.connection);
      const { sellerId } = connection;
      const now = nowIso(ctx);
      const anchorMode = input.anchor_mode ?? "initial_purchase";
      const replacement = anchorMode !== "initial_purchase";
      const note = replacement ? anchorMode : null;
      const paymentKind = anchorPaymentKinds[anchorMode];
      const amount = input.recurring_amount ?? null;
      const currency = input.currency ?? null;
      const checkedAt = new Date(input.observed_at).toISOString();
      const end =
        input.status === "paused" || input.current_period_end === null
          ? null
          : new Date(input.current_period_end).toISOString();
      if (checkedAt > now)
        throw new Refusal("invalid_input", "Observation time is in the future", 400);
      const subscription = newId("sub");
      const bound = sql`SELECT id FROM subscriptions WHERE connection_id = ${connection.id}
        AND external_subscription_id = ${input.subscription_id} AND license_id = ${input.license}
        AND external_order_id = ${input.order_id}`;
      const alias = sql`SELECT 1 FROM external_refs WHERE connection_id = ${connection.id}
        AND kind = ${initialOrderRef} AND external_id = ${input.order_id}
        AND target_id = ${input.imported_payment} AND note IS ${note}`;
      const oneOffOrder = hasOneOffOrder(connection.id, input.order_id, input.imported_payment);
      const historicalConflict = await historicalPaddleOrderConflict(
        ctx.d1,
        sellerId,
        connection.id,
        input.order_id,
        input.imported_payment,
      );
      const replacementEvidence = replacement
        ? sql`AND src.external_store_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM external_refs source_license
          WHERE source_license.connection_id = src.id AND source_license.kind = ${eddLicenseRef}
            AND source_license.seller_id = ${sellerId} AND source_license.target_id = licenses.id
            AND (licenses.external_license_id IS NULL OR licenses.external_license_id = source_license.external_id)
            AND (
              SELECT count(*) = 1 AND max(r.seller_id = ${sellerId} AND r.target_id = licenses.id
                AND r.external_id = p.external_order_id || ':' || source_license.external_id)
              FROM external_refs r
              WHERE r.connection_id = src.id AND r.kind = ${eddOrderLicenseRef}
                AND r.external_id >= p.external_order_id || ':'
                AND r.external_id < p.external_order_id || ';'
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM external_refs r WHERE r.connection_id = ${connection.id} AND (
            (r.kind IN (${initialOrderRef}, ${renewalOrderRef}) AND r.external_id = ${input.order_id})
            OR (r.kind = ${renewalPaymentRef} AND r.target_id = p.id)
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM payments native WHERE native.connection_id = ${connection.id}
            AND native.external_order_id = ${input.order_id}
        )`
        : sql``;
      const anchorPayment = sql`
        SELECT 1 FROM payments p JOIN connections src ON src.id = p.connection_id
        WHERE p.id = ${input.imported_payment} AND p.seller_id = ${sellerId}
          AND p.customer_id = licenses.customer_id AND p.imported_at IS NOT NULL
          AND p.kind = ${paymentKind}
          AND src.provider = 'edd' AND src.mode = 'live' AND src.seller_id = ${sellerId}
          AND src.brand_id = product.brand_id
          AND p.license_id = licenses.id AND p.external_payment_id = 'edd-order:' || p.external_order_id
          ${replacementEvidence}`;
      const [, , , read] = await ctx.d1.batch<{ id: string }>([
        statement(
          ctx.d1,
          sql`
          INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id,
            external_order_id, status, cancel_at_period_end, amount, currency, current_period_end,
            provider_updated_at, created_at, updated_at)
          SELECT ${subscription}, ${sellerId}, licenses.id, con.id, ${input.subscription_id}, ${input.order_id},
            ${input.status}, ${input.status === "canceled" ? 1 : 0}, ${amount}, ${currency},
            ${end}, ${checkedAt}, ${now}, ${now}
          FROM licenses
          JOIN products product ON product.id = licenses.product_id AND product.seller_id = licenses.seller_id
          JOIN plans pl ON pl.id = licenses.plan_id AND pl.interval IS NOT NULL
          JOIN connections con ON con.id = ${connection.id} AND con.state <> 'closed'
          WHERE licenses.id = ${input.license} AND licenses.seller_id = ${sellerId}
            AND ${eddLicenseBinding(ctx.db, sellerId)} = 1 AND EXISTS (${anchorPayment})
            AND NOT ${oneOffOrder} AND NOT ${historicalConflict}
            AND NOT EXISTS (
              SELECT 1 FROM payments history WHERE history.connection_id = con.id
                AND history.external_order_id = ${input.order_id} AND history.imported_at IS NOT NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM subscriptions s JOIN connections c ON c.id = s.connection_id
              WHERE c.provider = 'paddle_classic' AND
                (s.license_id = licenses.id OR (s.connection_id = con.id AND s.external_order_id = ${input.order_id}))
            )
          ON CONFLICT (connection_id, external_subscription_id) DO NOTHING`,
        ),
        statement(
          ctx.d1,
          sql`
          INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id, note, created_at, updated_at)
          SELECT ${newId("xrf")}, ${sellerId}, ${connection.id}, ${initialOrderRef}, ${input.order_id},
            ${input.imported_payment}, ${note}, ${now}, ${now}
          WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ${subscription})`,
        ),
        statement(
          ctx.d1,
          sql`
          UPDATE licenses SET locked_renewal_amount = ${amount},
            locked_renewal_currency = ${currency}, updated_at = ${now}
          WHERE id = ${input.license} AND ${amount} IS NOT NULL
            AND EXISTS (SELECT 1 FROM subscriptions WHERE id = ${subscription})`,
        ),
        statement(
          ctx.d1,
          sql`SELECT id FROM (${bound}) WHERE EXISTS (${alias})
            AND NOT ${oneOffOrder} AND NOT ${historicalConflict}`,
        ),
      ]);
      const row = read?.results[0];
      if (!row)
        throw new Refusal(
          "conflict",
          replacement
            ? `The EDD replacement ${paymentKind} evidence or Paddle Classic binding does not match`
            : "The EDD purchase evidence or Paddle Classic binding does not match",
          409,
        );
      return { subscription: row.id };
    },
  }),
  defineOp({
    name: "connections.bindPaddleClassicPayment",
    summary:
      "Match a verified Classic renewal order and subscription payment to an imported EDD renewal.",
    scope: "admin",
    input: z.object({
      connection: id("connection"),
      subscription_id: classicSubscriptionId,
      imported_payment: id("payment"),
      order_id: classicOrderId,
      subscription_payment_id: classicSubscriptionId,
    }),
    output: z.object({ payment: id("payment") }),
    http: { method: "POST", path: "/v1/connections/{connection}/paddle-classic/payments" },
    handler: async (ctx, input) => {
      const { id: connectionId, sellerId } = await liveClassicConnection(ctx, input.connection);
      const now = nowIso(ctx);
      const oneOffOrder = hasOneOffOrder(connectionId, input.order_id, input.imported_payment);
      const historicalConflict = await historicalPaddleOrderConflict(
        ctx.d1,
        sellerId,
        connectionId,
        input.order_id,
        input.imported_payment,
      );
      const pair = sql`
        SELECT ${newId("xrf")} AS id, ${renewalOrderRef} AS kind, ${input.order_id} AS external_id
        UNION ALL SELECT ${newId("xrf")}, ${renewalPaymentRef}, ${input.subscription_payment_id}`;
      const [, matched] = await ctx.d1.batch<{ id: string }>([
        statement(
          ctx.d1,
          sql`
          WITH pair AS (${pair})
          INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id, created_at, updated_at)
          SELECT pair.id, p.seller_id, s.connection_id, pair.kind, pair.external_id, p.id, ${now}, ${now}
          FROM subscriptions s
          JOIN licenses l ON l.id = s.license_id AND l.seller_id = s.seller_id
          JOIN products product ON product.id = l.product_id AND product.seller_id = l.seller_id
          JOIN payments p ON p.license_id = l.id AND p.seller_id = l.seller_id
          JOIN connections src ON src.id = p.connection_id JOIN connections con ON con.id = s.connection_id
          CROSS JOIN pair
          WHERE con.state <> 'closed' AND s.connection_id = ${connectionId}
            AND s.external_subscription_id = ${input.subscription_id} AND s.seller_id = ${sellerId}
            AND p.id = ${input.imported_payment} AND p.kind = 'renewal' AND p.imported_at IS NOT NULL
            AND p.external_payment_id = 'edd-order:' || p.external_order_id
            AND src.provider = 'edd' AND src.mode = 'live' AND src.seller_id = ${sellerId}
            AND src.brand_id = product.brand_id
            AND NOT ${oneOffOrder} AND NOT ${historicalConflict}
            AND NOT EXISTS (
              SELECT 1 FROM payments existing WHERE existing.connection_id = s.connection_id
                AND (existing.external_payment_id = ${input.subscription_payment_id} OR existing.external_order_id = ${input.order_id})
            )
            AND NOT EXISTS (
              SELECT 1 FROM external_refs ref WHERE ref.connection_id = s.connection_id AND (
                (ref.kind = ${initialOrderRef} AND (
                  ref.external_id = ${input.order_id}
                  OR (ref.note = ${replacementRenewal} AND ref.target_id = p.id)
                ))
                OR EXISTS (
                  SELECT 1 FROM pair other WHERE ref.kind = other.kind AND (
                    (ref.external_id = other.external_id AND ref.target_id IS NOT p.id)
                    OR (ref.external_id <> other.external_id AND ref.target_id = p.id)
                  )
                )
              )
            )
          ON CONFLICT (connection_id, kind, external_id) DO NOTHING`,
        ),
        statement(
          ctx.d1,
          sql`
          SELECT p.id FROM payments p JOIN subscriptions s ON s.license_id = p.license_id
          WHERE p.id = ${input.imported_payment} AND p.seller_id = ${sellerId}
            AND s.seller_id = ${sellerId} AND s.connection_id = ${connectionId}
            AND s.external_subscription_id = ${input.subscription_id}
            AND NOT ${oneOffOrder} AND NOT ${historicalConflict}
            AND (SELECT count(*) FROM external_refs WHERE connection_id = s.connection_id AND target_id = p.id
              AND ((kind = ${renewalOrderRef} AND external_id = ${input.order_id})
                OR (kind = ${renewalPaymentRef} AND external_id = ${input.subscription_payment_id}))) = 2`,
        ),
      ]);
      const payment = matched?.results[0];
      if (!payment)
        throw new Refusal(
          "conflict",
          "The EDD renewal evidence or Paddle Classic payment binding does not match",
          409,
        );
      return { payment: payment.id };
    },
  }),
  defineOp({
    name: "connections.bindPaddleClassicOneOffOrder",
    summary: "Bind a verified standalone Paddle Classic order to its exact imported EDD payment.",
    scope: "admin",
    input: z.object({
      connection: id("connection"),
      license: id("license"),
      imported_payment: id("payment"),
      order_id: classicOneOffOrderId,
      order_mode: z
        .enum(["purchase", "manual_renewal"])
        .optional()
        .describe(
          "Defaults to purchase. Use manual_renewal only for a verified standalone order that EDD imported as a manual renewal.",
        ),
    }),
    output: z.object({ payment: id("payment") }),
    http: { method: "POST", path: "/v1/connections/{connection}/paddle-classic/one-off-orders" },
    handler: async (ctx, input) => {
      const { id: connectionId, sellerId } = await liveClassicConnection(ctx, input.connection);
      const now = nowIso(ctx);
      const mode = input.order_mode ?? "purchase";
      const kind = mode === "purchase" ? "new" : "renewal";
      const sources = selectEddSources(ctx.db, sellerId, isNotNull(connections.externalStoreId));
      const historicalConflict = await historicalPaddleOrderConflict(
        ctx.d1,
        sellerId,
        connectionId,
        input.order_id,
        input.imported_payment,
      );
      const exactRef = sql`r.connection_id = ${connectionId} AND r.kind = ${oneOffOrderRef}
        AND r.external_id = ${input.order_id} AND r.target_id = ${input.imported_payment}
        AND r.seller_id = ${sellerId} AND r.note IS ${mode}`;
      const candidate = sql`
        SELECT p.id FROM payments p
        JOIN licenses l ON l.id = p.license_id AND l.seller_id = p.seller_id
        JOIN customers c ON c.id = p.customer_id AND c.seller_id = p.seller_id
        JOIN products product ON product.id = l.product_id AND product.seller_id = l.seller_id
        JOIN (${sources}) src ON src.id = p.connection_id AND src.brand_id = product.brand_id
        JOIN connections con ON con.id = ${connectionId} AND con.seller_id = p.seller_id
        WHERE p.id = ${input.imported_payment} AND p.seller_id = ${sellerId}
          AND l.id = ${input.license} AND l.customer_id = c.id AND l.source = 'edd'
          AND con.provider = 'paddle_classic' AND con.mode = 'live' AND con.state <> 'closed'
          AND p.kind = ${kind} AND p.amount > 0
          AND p.checkout_id IS NULL AND p.external_subscription_id IS NULL
          AND p.imported_at = p.created_at AND p.imported_at >= p.paid_at
          AND p.external_order_id GLOB '[1-9]*' AND p.external_order_id NOT GLOB '*[^0-9]*'
          AND instr(p.external_order_id, char(0)) = 0
          AND p.external_payment_id = 'edd-order:' || p.external_order_id
          AND NOT ${historicalConflict}
          AND (
            SELECT count(*) = 1 AND max(
              source_license.seller_id = ${sellerId}
              AND source_license.external_id GLOB '[1-9]*'
              AND source_license.external_id NOT GLOB '*[^0-9]*'
              AND instr(source_license.external_id, char(0)) = 0
              AND (l.external_license_id IS NULL OR l.external_license_id = source_license.external_id)
              AND (
                SELECT count(*) = 1 AND max(r.seller_id = ${sellerId} AND r.target_id = l.id
                  AND r.external_id = p.external_order_id || ':' || source_license.external_id)
                FROM external_refs r WHERE r.connection_id = src.id AND r.kind = ${eddOrderLicenseRef}
                  AND r.external_id >= p.external_order_id || ':' AND r.external_id < p.external_order_id || ';'
              )
            )
            FROM external_refs source_license WHERE source_license.connection_id = src.id
              AND source_license.kind = ${eddLicenseRef} AND source_license.target_id = l.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM payments other WHERE other.connection_id = p.connection_id
              AND other.external_order_id = p.external_order_id AND other.id <> p.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM payments native WHERE native.connection_id = con.id
              AND (native.external_order_id = ${input.order_id}
                OR (native.external_order_id IS NULL AND native.external_payment_id = ${input.order_id}))
          )
          AND NOT EXISTS (
            SELECT 1 FROM subscriptions s WHERE s.connection_id = con.id AND s.external_order_id = ${input.order_id}
          )
          AND NOT EXISTS (
            SELECT 1 FROM external_refs r WHERE (
              (r.kind IN (${initialOrderRef}, ${renewalOrderRef}, ${oneOffOrderRef})
                AND r.connection_id = con.id AND r.external_id = ${input.order_id})
              OR (r.kind IN (${initialOrderRef}, ${renewalOrderRef}, ${renewalPaymentRef}, ${confirmedRenewalRef}, ${oneOffOrderRef})
                AND r.target_id = p.id)
            ) AND NOT (${exactRef})
          )`;
      const boundPayment = sql`SELECT id FROM (${candidate})
        WHERE EXISTS (SELECT 1 FROM external_refs r WHERE ${exactRef})`;
      const pendingReceipt = sql`seller_id = ${sellerId} AND connection_id = ${connectionId}
        AND kind = ${oneOffReceiptRef} AND external_id = ${input.order_id}`;
      const [, matched] = await ctx.d1.batch<{ id: string }>([
        statement(
          ctx.d1,
          sql`INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id, note, created_at, updated_at)
          SELECT ${newId("xrf")}, ${sellerId}, ${connectionId}, ${oneOffOrderRef}, ${input.order_id}, p.id, ${mode}, ${now}, ${now}
          FROM (${candidate}) p
          WHERE true
          ON CONFLICT (connection_id, kind, external_id) DO NOTHING`,
        ),
        statement(ctx.d1, boundPayment),
        ...((await hasPaymentReceiptColumn(ctx.d1))
          ? [
              statement(
                ctx.d1,
                sql`UPDATE payments SET receipt_url = (
                  SELECT json_extract(note, '$.url') FROM external_refs
                  WHERE ${pendingReceipt} AND json_extract(note, '$.currency') = payments.currency
                )
                WHERE id = (${boundPayment}) AND receipt_url IS NULL
                  AND EXISTS (SELECT 1 FROM external_refs WHERE ${pendingReceipt})`,
              ),
              statement(
                ctx.d1,
                sql`DELETE FROM external_refs WHERE ${pendingReceipt} AND EXISTS (${boundPayment})`,
              ),
            ]
          : []),
      ]);
      const payment = matched?.results[0];
      if (!payment)
        throw new Refusal(
          "conflict",
          "The imported EDD payment evidence or Paddle Classic one-off order binding does not match",
          409,
        );
      return { payment: payment.id };
    },
  }),
];
