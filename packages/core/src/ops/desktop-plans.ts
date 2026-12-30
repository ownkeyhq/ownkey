import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { requireLicenseRoom, trialLicensesFull } from "../billing/trial-limits";
import { hasTable } from "../db/migrated";
import { desktopPlans, plans, products } from "../db/schema";
import { newId } from "../ids";
import { normalizeKey } from "../licenses/access";
import { newLicenseKey } from "../licenses/keys";
import { statement } from "../licenses/ledger";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { findPlan, id, isoTime } from "./shared";

const planInput = z.object({ plan_id: id("plan") });
const policy = z.object({
  offline_days: z.int().min(0).max(30).describe("0 disables signed offline licenses"),
  features: z
    .array(
      z
        .string()
        .min(1)
        .max(64)
        .regex(/^[a-z][a-z0-9_.-]*$/),
    )
    .max(64)
    .refine((names) => new Set(names).size === names.length, "Feature names must be unique"),
});
const trialInput = planInput.extend({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  days: z.int().min(1).max(90),
});
const trial = z.object({ license_id: z.string(), key: z.string(), paid_until: isoTime });

async function requireDesktopPlans(ctx: OpContext) {
  if (!(await hasTable(ctx.d1, "desktop_plans"))) {
    throw new Refusal("desktop_unavailable", "Desktop licensing is temporarily unavailable", 503);
  }
}

async function desktopPolicy(ctx: OpContext, planId: string): Promise<z.infer<typeof policy>> {
  await requireDesktopPlans(ctx);
  const [row] = await ctx.db
    .select({ offline_days: desktopPlans.offlineDays, features: desktopPlans.features })
    .from(desktopPlans)
    .where(eq(desktopPlans.planId, planId));
  return row ? policy.parse(row) : { offline_days: 0, features: [] };
}

async function issueTrial(ctx: OpContext, input: z.output<typeof trialInput>) {
  await requireDesktopPlans(ctx);
  const { sellerId } = ctx.auth;
  const [product] = await ctx.db
    .select({ id: products.id, prefix: products.keyPrefix })
    .from(plans)
    .innerJoin(products, and(eq(products.id, plans.productId), eq(products.sellerId, sellerId)))
    .where(and(eq(plans.id, input.plan_id), eq(plans.sellerId, sellerId)));
  if (!product) throw new Refusal("not_found", `No plan "${input.plan_id}"`, 404);

  const now = ctx.now();
  const start = now.toISOString();
  const duration = input.days * 86_400_000;
  const end = new Date(+now + duration).toISOString();
  const key = newLicenseKey(product.prefix);
  const licenseId = newId("lic");
  const customer = sql`SELECT id FROM customers WHERE seller_id = ${sellerId} AND email = ${input.email}`;
  const eligible = sql`SELECT 1 FROM products WHERE id = ${product.id} AND seller_id = ${sellerId} AND NOT sales_only
    AND NOT ${trialLicensesFull(sellerId)}`;
  // Check sales-only inside the batch. Only the winner of the trial index owns licenseId,
  // so a replay cannot add a period, extend the deadline, or re-enable a disabled key.
  const result = await ctx.d1.batch<
    z.infer<typeof trial> & { plan_id: string; created_at: string }
  >([
    statement(
      ctx.d1,
      sql`INSERT INTO customers (id, seller_id, email, created_at, updated_at)
        SELECT ${newId("cus")}, ${sellerId}, ${input.email}, ${start}, ${start}
        WHERE EXISTS (${eligible}) ON CONFLICT (seller_id, email) DO NOTHING`,
    ),
    statement(
      ctx.d1,
      sql`INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id,
        customer_id, source, paid_until, activation_limit, created_at, updated_at)
        SELECT ${licenseId}, seller_id, ${key}, ${normalizeKey(key)}, product_id, id,
          (${customer}), 'trial', ${end}, activation_limit, ${start}, ${start}
        FROM plans WHERE id = ${input.plan_id} AND seller_id = ${sellerId}
          AND product_id = ${product.id} AND EXISTS (${eligible})
        ON CONFLICT (customer_id, product_id) WHERE source = 'trial' DO NOTHING`,
    ),
    statement(
      ctx.d1,
      sql`INSERT INTO license_periods (id, seller_id, license_id, starts_at, ends_at, created_at, updated_at)
        SELECT ${newId("per")}, seller_id, id, created_at, paid_until, created_at, created_at
        FROM licenses WHERE id = ${licenseId}`,
    ),
    statement(
      ctx.d1,
      sql`SELECT id AS license_id, key, plan_id, paid_until, created_at FROM licenses
        WHERE customer_id = (${customer}) AND product_id = ${product.id}
          AND seller_id = ${sellerId} AND source = 'trial'`,
    ),
  ]);
  const row = result.at(-1)?.results[0];
  if (!row) await requireLicenseRoom(ctx);
  if (!row) throw new Refusal("conflict", "Sales-only products cannot issue trials", 409);
  if (
    row.plan_id !== input.plan_id ||
    Date.parse(row.paid_until) - Date.parse(row.created_at) !== duration
  ) {
    throw new Refusal("trial_exists", "This buyer already has a trial for this product", 409);
  }
  return { license_id: row.license_id, key: row.key, paid_until: row.paid_until };
}

export const desktopPlanOps = [
  defineOp({
    name: "plans.desktop",
    summary: "Read a plan's desktop features and offline license window.",
    scope: "read",
    input: planInput,
    output: policy,
    http: { method: "GET", path: "/v1/plans/{plan_id}/desktop" },
    handler: async (ctx, input) => desktopPolicy(ctx, (await findPlan(ctx, input.plan_id)).id),
  }),
  defineOp({
    name: "plans.setDesktop",
    summary:
      "Replace a plan's desktop features and offline license window. Existing signed licenses last until their next check or expiry.",
    scope: "admin",
    input: planInput.extend(policy.shape),
    output: policy,
    http: { method: "PUT", path: "/v1/plans/{plan_id}/desktop" },
    handler: async (ctx, { plan_id, features, offline_days }) => {
      await requireDesktopPlans(ctx);
      const plan = await findPlan(ctx, plan_id);
      const set = { features, offlineDays: offline_days };
      await ctx.db
        .insert(desktopPlans)
        .values({ planId: plan.id, sellerId: ctx.auth.sellerId, ...set })
        .onConflictDoUpdate({ target: desktopPlans.planId, set });
      return { features, offline_days };
    },
  }),
  defineOp({
    name: "licenses.issueTrial",
    summary:
      "Issue one fixed-length trial per buyer and product, without billing or sending email. Repeat the same request to retrieve the original key and deadline.",
    scope: "admin",
    input: trialInput,
    output: trial,
    http: { method: "POST", path: "/v1/licenses/trials" },
    handler: issueTrial,
  }),
];
