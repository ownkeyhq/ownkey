import { sql } from "drizzle-orm";
import { z } from "zod";
import { eddLicenseBinding } from "../billing/import-bindings";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import {
  classicOrderId,
  classicSubscriptionId,
  initialOrderRef,
} from "../providers/paddle-classic/events";
import { defineOp, Refusal } from "./registry";
import { findPaymentConnection, id, isoTime, nowIso } from "./shared";

export const paddleClassicOps = [
  defineOp({
    name: "connections.bindPaddleClassicSubscription",
    summary:
      "Bind a verified Paddle Classic subscription and its initial order to an imported EDD license and payment. Supply the current recurring price before tax from Paddle Classic, in minor units.",
    scope: "admin",
    input: z.object({
      connection: id("connection"),
      license: id("license"),
      imported_payment: id("payment"),
      subscription_id: classicSubscriptionId,
      order_id: classicOrderId,
      recurring_amount: z.int().nonnegative(),
      currency: z.string().regex(/^[A-Z]{3}$/),
      status: z.enum(["active", "past_due", "canceled", "ended"]),
      observed_at: isoTime,
      current_period_end: isoTime.nullable(),
    }),
    output: z.object({ subscription: id("subscription") }),
    http: { method: "POST", path: "/v1/connections/{connection}/paddle-classic/subscriptions" },
    handler: async (ctx, input) => {
      const connection = await findPaymentConnection(ctx, input.connection);
      if (
        connection.provider !== "paddle_classic" ||
        connection.mode !== "live" ||
        connection.state === "closed"
      ) {
        throw new Refusal(
          "invalid_input",
          "A live, open Paddle Classic connection is required",
          400,
        );
      }
      const { sellerId, brandId } = connection;
      const now = nowIso(ctx);
      const checkedAt = new Date(input.observed_at).toISOString();
      const end =
        input.current_period_end === null ? null : new Date(input.current_period_end).toISOString();
      if (checkedAt > now)
        throw new Refusal("invalid_input", "Observation time is in the future", 400);
      const subscription = newId("sub");
      const bound = sql`SELECT id FROM subscriptions WHERE connection_id = ${connection.id}
        AND external_subscription_id = ${input.subscription_id} AND license_id = ${input.license}
        AND external_order_id = ${input.order_id}`;
      const alias = sql`SELECT 1 FROM external_refs WHERE connection_id = ${connection.id}
        AND kind = ${initialOrderRef} AND external_id = ${input.order_id}
        AND target_id = ${input.imported_payment}`;
      const buyingOrder = sql`
        SELECT 1 FROM payments p JOIN connections src ON src.id = p.connection_id
        WHERE p.id = ${input.imported_payment} AND p.seller_id = ${sellerId}
          AND p.customer_id = licenses.customer_id AND p.imported_at IS NOT NULL AND p.kind = 'new'
          AND src.provider = 'edd' AND src.mode = 'live' AND src.seller_id = ${sellerId}
          AND src.brand_id = ${brandId}
          AND p.license_id = licenses.id AND p.external_payment_id = 'edd-order:' || p.external_order_id`;
      const [, , , read] = await ctx.d1.batch<{ id: string }>([
        statement(
          ctx.d1,
          sql`
          INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id,
            external_order_id, status, cancel_at_period_end, amount, currency, current_period_end,
            provider_updated_at, created_at, updated_at)
          SELECT ${subscription}, ${sellerId}, licenses.id, con.id, ${input.subscription_id}, ${input.order_id},
            ${input.status}, ${input.status === "canceled" ? 1 : 0}, ${input.recurring_amount}, ${input.currency},
            ${end}, ${checkedAt}, ${now}, ${now}
          FROM licenses
          JOIN products p ON p.id = licenses.product_id AND p.seller_id = licenses.seller_id
          JOIN plans pl ON pl.id = licenses.plan_id AND pl.interval IS NOT NULL
          JOIN connections con ON con.id = ${connection.id} AND con.state <> 'closed'
          WHERE licenses.id = ${input.license} AND licenses.seller_id = ${sellerId} AND p.brand_id = ${brandId}
            AND ${eddLicenseBinding(ctx.db, sellerId)} = 1 AND EXISTS (${buyingOrder})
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
          INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id, created_at, updated_at)
          SELECT ${newId("xrf")}, ${sellerId}, ${connection.id}, ${initialOrderRef}, ${input.order_id},
            ${input.imported_payment}, ${now}, ${now}
          WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ${subscription})`,
        ),
        statement(
          ctx.d1,
          sql`
          UPDATE licenses SET locked_renewal_amount = ${input.recurring_amount},
            locked_renewal_currency = ${input.currency}, updated_at = ${now}
          WHERE id = ${input.license} AND EXISTS (SELECT 1 FROM subscriptions WHERE id = ${subscription})`,
        ),
        statement(ctx.d1, sql`SELECT id FROM (${bound}) WHERE EXISTS (${alias})`),
      ]);
      const row = read?.results[0];
      if (!row)
        throw new Refusal(
          "conflict",
          "The EDD purchase evidence or Paddle Classic binding does not match",
          409,
        );
      return { subscription: row.id };
    },
  }),
];
