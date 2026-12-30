import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { trialLicensesFull } from "../billing/trial-limits";
import { enqueueEmails } from "../emails/service";
import { newId } from "../ids";
import { accessUntilAt, normalizeKey } from "../licenses/access";
import { siteActivation } from "../licenses/activations";
import { addIntervalSql, isoOf } from "../licenses/dates";
import { newLicenseKey } from "../licenses/keys";
import { blockingReversals, paidUntilFromPeriods, statement } from "../licenses/ledger";
import { withOffSpan } from "../licenses/off-spans";
import type { OpContext } from "../ops/context";
import { defineOp } from "../ops/registry";
import { nowIso } from "../ops/shared";
import { automationSuspended, execute, licenseSnapshot } from "./commands";
import { activationOut, customerOut, licenseOut } from "./records";

const id = z.string().trim().min(1).max(80);
const externalId = z.string().trim().min(1).max(255);
const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const occurred = z.iso.datetime({ offset: true }).pipe(z.string().overwrite(isoOf).length(24));
const product = { brand_id: id, product_id: id };
const change = { operation_id: externalId, occurred_at: occurred };
const accessChange = z.strictObject({ license_id: id, ...change });
const issue = z
  .strictObject({
    ...product,
    plan_id: id,
    source: externalId.toLowerCase(),
    store_id: externalId,
    order_id: externalId,
    line_id: externalId,
    subscription_id: externalId.optional(),
    occurred_at: occurred,
    customer_id: id.optional(),
    email: email.optional(),
    send_email: z.boolean().default(false),
  })
  .refine((i) => !!i.customer_id !== !!i.email, "Provide either a customer ID or an email.");
const renew = z.strictObject({ license_id: id, invoice_id: externalId, occurred_at: occurred });

function addCustomer(sellerId: string, customerId: string, address: string, now: string, won: SQL) {
  return sql`INSERT INTO customers (id, seller_id, email, created_at, updated_at)
    SELECT ${customerId}, ${sellerId}, ${address}, ${now}, ${now} WHERE ${won}
    ON CONFLICT (seller_id, email) DO NOTHING`;
}

// A closed store can be reconnected and deliver its orders again. Don't trust
// the Zap's source label to distinguish those orders from native payments.
function nativeBilling(sellerId: string, brand: SQL, plan: SQL, store: SQL) {
  return sql`EXISTS (SELECT 1 FROM connections c WHERE c.seller_id = ${sellerId}
    AND ((c.state <> 'closed' AND c.brand_id = ${brand}) OR c.external_store_id = ${store}
      OR c.id = ${store} OR EXISTS (SELECT 1 FROM provider_prices pp
        WHERE pp.connection_id = c.id AND pp.plan_id = ${plan} AND pp.seller_id = c.seller_id)))`;
}

async function createLicense(ctx: OpContext, input: z.output<typeof issue>) {
  const { sellerId } = ctx.auth;
  const { brand_id, product_id, plan_id, source, store_id, order_id, line_id, occurred_at } = input;
  const now = nowIso(ctx);
  const licenseId = newId("lic");
  const emailId = newId("eml");
  const customer = input.email
    ? sql`(SELECT id FROM customers WHERE seller_id = ${sellerId} AND email = ${input.email})`
    : sql`${input.customer_id}`;
  const prefix = await statement(
    ctx.d1,
    sql`SELECT key_prefix FROM products
    WHERE id = ${product_id} AND seller_id = ${sellerId}`,
  ).first<string>("key_prefix");
  const key = newLicenseKey(prefix);
  const end = addIntervalSql(sql`${occurred_at}`, sql`pl.interval`, sql`pl.interval_count`);
  const support = addIntervalSql(
    sql`${occurred_at}`,
    sql`pl.support_interval`,
    sql`coalesce(pl.support_interval_count, 1)`,
  );
  const native = nativeBilling(sellerId, sql`${brand_id}`, sql`${plan_id}`, sql`${store_id}`);
  const catalog = sql`FROM plans pl JOIN products p ON p.id = pl.product_id AND p.seller_id = pl.seller_id
    JOIN brands b ON b.id = p.brand_id AND b.seller_id = p.seller_id
    WHERE pl.id = ${plan_id} AND pl.seller_id = ${sellerId} AND p.id = ${product_id} AND b.id = ${brand_id}
      AND NOT p.sales_only AND p.key_prefix IS ${prefix}
      AND (pl.interval IS NULL OR ${end} IS NOT NULL)`;
  return execute(ctx, {
    action: "issue",
    reference: ["order", source, store_id, order_id, line_id],
    target: licenseId,
    now,
    input,
    output: licenseOut,
    refusal: sql`CASE
      WHEN NOT EXISTS (SELECT 1 ${catalog}) THEN 'invalid_catalog'
      WHEN ${input.customer_id ?? null} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM customers
        WHERE seller_id = ${sellerId} AND id = ${input.customer_id ?? null}) THEN 'not_found'
      WHEN ${native} OR EXISTS (SELECT 1 FROM licenses WHERE seller_id = ${sellerId}
        AND external_order_id = ${order_id}) THEN 'native_source'
      WHEN ${trialLicensesFull(sellerId)} THEN 'trial_license_limit'
      ELSE '' END`,
    writes: (won) => [
      ...(input.email ? [addCustomer(sellerId, newId("cus"), input.email, now, won)] : []),
      sql`INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id,
          paid_until, support_until, activation_limit, locked_renewal_amount, locked_renewal_currency,
          source, created_at, updated_at)
        SELECT ${licenseId}, pl.seller_id, ${key}, ${normalizeKey(key)}, p.id, pl.id, ${customer},
          ${end}, ${support}, pl.activation_limit, pl.renewal_amount, pl.currency,
          'automation', ${now}, ${now} ${catalog} AND ${won}`,
      sql`INSERT INTO license_periods (id, seller_id, license_id, starts_at, ends_at, interval,
          interval_count, created_at, updated_at)
        SELECT ${newId("per")}, l.seller_id, l.id, ${occurred_at}, l.paid_until, pl.interval,
          pl.interval_count, ${now}, ${now} FROM licenses l JOIN plans pl ON pl.id = l.plan_id
        WHERE l.id = ${licenseId} AND l.seller_id = ${sellerId}`,
      sql`INSERT INTO automation_orders (id, seller_id, source, store_id, order_id, line_id,
          subscription_id, license_id, created_at, updated_at)
        SELECT ${newId("aor")}, ${sellerId}, ${source}, ${store_id}, ${order_id},
          ${line_id}, ${input.subscription_id ?? null}, ${licenseId}, ${now}, ${now} WHERE ${won}`,
      ...(input.send_email
        ? [
            sql`INSERT INTO emails (id, seller_id, customer_id, template, "to",
          status, dedupe_key, brand_id, license_id, created_at, updated_at)
        SELECT ${emailId}, l.seller_id, c.id, 'license_issued', c.email, 'queued',
          'license_issued:' || l.id, ${brand_id}, l.id, ${now}, ${now}
        FROM licenses l JOIN customers c ON c.id = l.customer_id AND c.seller_id = l.seller_id
        WHERE l.id = ${licenseId} AND l.seller_id = ${sellerId}`,
          ]
        : []),
    ],
    response: licenseSnapshot(sellerId, licenseId, now),
    onCommit() {
      // The existing stale-email sweep republishes a failed initial enqueue.
      if (input.send_email) ctx.waitUntil(enqueueEmails(ctx, [emailId]).catch(() => undefined));
    },
  });
}

function stale(sellerId: string, target: string, at: string, actions: SQL) {
  return sql`EXISTS (SELECT 1 FROM automation_commands prev
    WHERE prev.seller_id = ${sellerId} AND prev.target_id = ${target}
      AND prev.action IN (${actions}) AND prev.occurred_at >= ${at})`;
}

function renewLicense(ctx: OpContext, input: z.output<typeof renew>) {
  const { sellerId } = ctx.auth;
  const { license_id, invoice_id, occurred_at } = input;
  const now = nowIso(ctx);
  const start = sql`max(${occurred_at}, l.paid_until)`;
  const end = addIntervalSql(start, sql`pl.interval`, sql`pl.interval_count`);
  const native = nativeBilling(sellerId, sql`p.brand_id`, sql`pl.id`, sql`o.store_id`);
  return execute(ctx, {
    action: "renew",
    reference: ["invoice", invoice_id],
    target: license_id,
    now,
    input,
    output: licenseOut,
    refusal: sql`coalesce((SELECT CASE
      WHEN l.disabled_at IS NOT NULL OR l.paid_until IS NULL OR l.source = 'trial'
        OR ${end} IS NULL OR EXISTS (SELECT 1 FROM subscriptions WHERE license_id = l.id)
        OR EXISTS (SELECT 1 FROM checkouts WHERE license_id = l.id AND status = 'open') THEN 'not_renewable'
      WHEN o.id IS NULL OR l.source <> 'automation' OR ${native}
        OR EXISTS (SELECT 1 FROM payments WHERE license_id = l.id) THEN 'native_source'
      WHEN o.subscription_id = ${invoice_id} OR o.order_id = ${invoice_id} THEN 'reference_conflict'
      WHEN ${stale(sellerId, license_id, occurred_at, sql`'issue', 'renew'`)} THEN 'stale_command'
      ELSE '' END FROM licenses l JOIN plans pl ON pl.id = l.plan_id AND pl.seller_id = l.seller_id
      JOIN products p ON p.id = l.product_id AND p.seller_id = l.seller_id
      LEFT JOIN automation_orders o ON o.license_id = l.id AND o.seller_id = l.seller_id
      WHERE l.seller_id = ${sellerId} AND l.id = ${license_id}), 'not_found')`,
    writes: (won) => [
      sql`INSERT INTO license_periods (id, seller_id, license_id, starts_at, ends_at, interval,
          interval_count, created_at, updated_at)
        SELECT ${newId("per")}, l.seller_id, l.id, ${start}, ${end}, pl.interval,
          pl.interval_count, ${now}, ${now} FROM licenses l JOIN plans pl ON pl.id = l.plan_id
        WHERE l.seller_id = ${sellerId} AND l.id = ${license_id} AND ${won}`,
      sql`UPDATE licenses SET paid_until = ${paidUntilFromPeriods()}, updated_at = ${now}
        WHERE seller_id = ${sellerId} AND id = ${license_id} AND ${won}`,
    ],
    response: licenseSnapshot(sellerId, license_id, now),
  });
}

function changeAccess(
  ctx: OpContext,
  input: z.output<typeof accessChange>,
  action: "suspend" | "reinstate",
) {
  const { sellerId } = ctx.auth;
  const { license_id, operation_id, occurred_at } = input;
  const now = nowIso(ctx);
  const { chargeback, purchaseRefunded } = blockingReversals();
  // Do not set enabled_at: that would forgive earlier reversals.
  const until = accessUntilAt(now);
  const refusal =
    action === "suspend"
      ? sql`WHEN disabled_at IS NOT NULL AND NOT ${automationSuspended} THEN 'not_suspended'`
      : sql`WHEN NOT ${automationSuspended} OR ${chargeback} OR ${purchaseRefunded}
        OR coalesce(${until} <= ${now}, 0) THEN 'not_suspended'`;
  const update =
    action === "suspend"
      ? sql`disabled_at = coalesce(disabled_at, ${now})`
      : sql`disabled_at = NULL, disabled_spans = ${withOffSpan(sql`disabled_spans`, sql`disabled_at`, now)}`;
  return execute(ctx, {
    action,
    reference: ["change", operation_id],
    target: license_id,
    now,
    input,
    output: licenseOut,
    refusal: sql`coalesce((SELECT CASE WHEN enabled_at >= ${occurred_at}
      OR ${stale(sellerId, license_id, occurred_at, sql`'issue', 'suspend', 'reinstate'`)} THEN 'stale_command'
      ${refusal} ELSE '' END FROM licenses WHERE seller_id = ${sellerId} AND id = ${license_id}), 'not_found')`,
    writes: (won) => [
      sql`UPDATE licenses SET ${update}, updated_at = ${now}
      WHERE seller_id = ${sellerId} AND id = ${license_id} AND ${won}`,
    ],
    response: licenseSnapshot(sellerId, license_id, now),
  });
}

export const automationActions = [
  defineOp({
    name: "automation.createCustomer",
    summary: "Create a buyer by email or return the existing buyer without changing their details.",
    scope: "automation_write",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/create-customer" },
    input: z.strictObject({ email }),
    output: customerOut,
    handler: (ctx, input) => {
      const { sellerId } = ctx.auth;
      const now = nowIso(ctx);
      const customerId = newId("cus");
      const match = sql`FROM customers WHERE seller_id = ${sellerId} AND email = ${input.email}`;
      return execute(ctx, {
        action: "customer",
        reference: ["customer", input.email],
        now,
        input,
        output: customerOut,
        target: sql`coalesce((SELECT id ${match}), ${customerId})`,
        refusal: sql`''`,
        writes: (won) => [addCustomer(sellerId, customerId, input.email, now, won)],
        response: sql`SELECT json_object('id', id, 'created_at', created_at) ${match}`,
      });
    },
  }),
  defineOp({
    name: "automation.createLicense",
    summary:
      "Issue one license per external store order line, optionally emailing the buyer. No payment is recorded.",
    scope: "automation_write",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/create-license" },
    input: issue,
    output: licenseOut,
    handler: createLicense,
  }),
  defineOp({
    name: "automation.renewLicense",
    summary: "Extend an externally issued license by one plan period per distinct renewal invoice.",
    scope: "automation_write",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/renew-license" },
    input: renew,
    output: licenseOut,
    handler: renewLicense,
  }),
  defineOp({
    name: "automation.suspendLicense",
    summary: "Suspend access without changing paid time or billing.",
    scope: "automation_write",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/suspend-license" },
    input: accessChange,
    output: licenseOut,
    handler: (ctx, input) => changeAccess(ctx, input, "suspend"),
  }),
  defineOp({
    name: "automation.reinstateLicense",
    summary: "Lift an automation suspension while the license still grants access.",
    scope: "automation_write",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/reinstate-license" },
    input: accessChange,
    output: licenseOut,
    handler: (ctx, input) => changeAccess(ctx, input, "reinstate"),
  }),
  defineOp({
    name: "automation.updateLicenseLimit",
    summary: "Set a license's activation limit to a non-negative count or unlimited.",
    scope: "automation_write",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/update-license-limit" },
    input: accessChange
      .extend({
        activation_limit: z.int().min(0).max(1_000_000).optional(),
        unlimited: z.boolean().default(false),
      })
      .refine(
        (i) => i.unlimited === (i.activation_limit === undefined),
        "Choose a limit or Unlimited, not both.",
      ),
    output: licenseOut,
    handler: (ctx, input) => {
      const { sellerId } = ctx.auth;
      const { license_id, operation_id, occurred_at } = input;
      const now = nowIso(ctx);
      // A later suspension can snapshot an administrator's new limit. Compare
      // only with the last command that actually assigned a limit, including null.
      const unchanged = sql`coalesce((SELECT json_extract(c.response, '$.activation_limit') IS licenses.activation_limit
        FROM automation_commands c WHERE c.seller_id = licenses.seller_id AND c.target_id = licenses.id
          AND c.action IN ('issue', 'limit') ORDER BY c.occurred_at DESC LIMIT 1), 0)`;
      return execute(ctx, {
        action: "limit",
        reference: ["change", operation_id],
        target: license_id,
        now,
        input,
        output: licenseOut,
        refusal: sql`coalesce((SELECT CASE
          WHEN manual_limit_at >= ${occurred_at} OR ${stale(sellerId, license_id, occurred_at, sql`'issue', 'limit'`)} THEN 'stale_command'
          WHEN updated_at > ${occurred_at} AND NOT ${unchanged} THEN 'stale_command'
          ELSE '' END FROM licenses WHERE seller_id = ${sellerId} AND id = ${license_id}), 'not_found')`,
        writes: (won) => [
          sql`UPDATE licenses SET activation_limit = ${input.activation_limit ?? null}, updated_at = ${now}
          WHERE seller_id = ${sellerId} AND id = ${license_id} AND ${won}`,
        ],
        response: licenseSnapshot(sellerId, license_id, now),
      });
    },
  }),
  defineOp({
    name: "automation.deactivateSite",
    summary: "Deactivate a site on one product without affecting other sites or devices.",
    scope: "automation_write",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/deactivate-site" },
    input: z.strictObject({ activation_id: id, ...product, ...change }),
    output: activationOut,
    handler: (ctx, input) => {
      const { sellerId } = ctx.auth;
      const { activation_id, operation_id, brand_id, product_id, occurred_at } = input;
      const now = nowIso(ctx);
      const match = sql`FROM activations JOIN products p ON p.id = activations.product_id AND p.seller_id = activations.seller_id
        WHERE activations.seller_id = ${sellerId} AND activations.id = ${activation_id} AND ${siteActivation}
          AND p.id = ${product_id} AND p.brand_id = ${brand_id}`;
      return execute(ctx, {
        action: "deactivate",
        reference: ["change", operation_id],
        target: activation_id,
        now,
        input,
        output: activationOut,
        refusal: sql`coalesce((SELECT CASE WHEN activations.updated_at > ${occurred_at}
          OR ${stale(sellerId, activation_id, occurred_at, sql`'deactivate'`)} THEN 'stale_command'
          ELSE '' END ${match}), 'not_found')`,
        writes: (won) => [
          sql`UPDATE activations SET deactivated_at = ${now}, updated_at = ${now}
          WHERE seller_id = ${sellerId} AND id = ${activation_id} AND deactivated_at IS NULL AND ${won}`,
        ],
        response: sql`SELECT json_object('id', activations.id, 'brand_id', p.brand_id, 'product_id', p.id,
          'product_name', p.name, 'license_id', activations.license_id, 'kind', activations.kind,
          'active', json('false')) ${match}`,
      });
    },
  }),
];
