import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { customerAccounts, customers } from "../db/schema";
import { email } from "../providers/lemonsqueezy/records";
import { polarFor } from "./connections";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { findPaymentConnection, id } from "./shared";

const readiness = z.object({
  subscriptions_that_can_charge: z.int(),
  subscriptions_without_license: z.int(),
  subscriptions_with_polar_successor: z.int(),
  open_polar_matches: z.int(),
  licenses_canceled_without_successor: z.int(),
});

const pair = z.object({ polar_customer_id: z.string(), customer_id: z.string() });
const skippedCustomer = z.object({
  polar_customer_id: z.string(),
  reason: z.enum([
    "external_id_set",
    "missing_email",
    "no_match",
    "duplicate_email",
    "external_id_in_use",
    "account_conflict",
    "customer_changed",
    "update_rejected",
    "verification_failed",
  ]),
});
type Pair = z.infer<typeof pair>;
type Skipped = z.infer<typeof skippedCustomer>;

async function ensureLink(ctx: OpContext, connectionId: string, match: Pair) {
  const [created] = await ctx.db
    .insert(customerAccounts)
    .values({
      sellerId: ctx.auth.sellerId,
      customerId: match.customer_id,
      connectionId,
      externalCustomerId: match.polar_customer_id,
    })
    .onConflictDoNothing({
      target: [customerAccounts.connectionId, customerAccounts.externalCustomerId],
    })
    .returning({ id: customerAccounts.id });
  if (created) return "linked";

  const [existing] = await ctx.db
    .select({ customerId: customerAccounts.customerId })
    .from(customerAccounts)
    .where(
      and(
        eq(customerAccounts.connectionId, connectionId),
        eq(customerAccounts.externalCustomerId, match.polar_customer_id),
        eq(customerAccounts.sellerId, ctx.auth.sellerId),
      ),
    );
  return existing?.customerId === match.customer_id ? "existing" : "account_conflict";
}

export const switchToolOps = [
  defineOp({
    name: "imports.lemonsqueezy.readiness",
    summary: "Count subscription and license records to check before switching from Lemon Squeezy.",
    scope: "read",
    input: z.object({ connection: id("connection") }),
    output: readiness,
    http: { method: "GET", path: "/v1/imports/lemonsqueezy/readiness" },
    handler: async (ctx, input) => {
      const connection = await findPaymentConnection(ctx, input.connection);
      if (connection.provider !== "lemonsqueezy") {
        throw new Refusal("invalid_input", "This is not a Lemon Squeezy connection", 400);
      }
      const seller = ctx.auth.sellerId;
      const result = await ctx.d1
        .prepare(`WITH polar_connections AS (
          SELECT id FROM connections WHERE seller_id = ?1 AND provider = 'polar'
        ), lemon AS (
          SELECT l.*, l.id IN (
            SELECT p.migrated_from_id FROM subscriptions p
            WHERE p.migrated_from_id IS NOT NULL AND p.seller_id = ?1
              AND p.connection_id IN (SELECT id FROM polar_connections)
          ) AS switched
          FROM subscriptions l WHERE l.seller_id = ?1 AND l.connection_id = ?2
        )
        SELECT
          count(*) FILTER (WHERE status IN ('active', 'past_due') AND NOT cancel_at_period_end)
            AS subscriptions_that_can_charge,
          count(*) FILTER (WHERE license_id IS NULL) AS subscriptions_without_license,
          count(*) FILTER (WHERE switched) AS subscriptions_with_polar_successor,
          (SELECT count(*) FROM match_queue WHERE seller_id = ?1 AND resolved_at IS NULL
            AND connection_id IN (SELECT id FROM polar_connections)) AS open_polar_matches,
          count(DISTINCT license_id) FILTER (WHERE status = 'canceled' AND NOT switched)
            AS licenses_canceled_without_successor
        FROM lemon`)
        .bind(seller, connection.id)
        .first<z.infer<typeof readiness>>();
      if (!result) throw new Error("Readiness aggregate returned no row");
      return result;
    },
  }),
  defineOp({
    name: "imports.polar.linkCustomers",
    summary: "Preview or apply Ownkey customer links for a Polar organization.",
    scope: "admin",
    input: z.object({ connection: id("connection"), apply: z.boolean().default(false) }),
    output: z.object({
      planned: z.array(pair),
      linked: z.array(pair),
      skipped: z.array(skippedCustomer),
    }),
    http: { method: "POST", path: "/v1/imports/polar/link-customers" },
    handler: async (ctx, input) => {
      const connection = await findPaymentConnection(ctx, input.connection);
      const polar = await polarFor(ctx, connection);
      const organization = connection.externalStoreId;
      if (!organization) {
        throw new Refusal("invalid_input", "This connection has no Polar organization", 400);
      }

      const profiles = await polar.listCustomers(organization);
      const [ownCustomers, accounts] = await ctx.db.batch([
        ctx.db
          .select({ id: customers.id, email: customers.email })
          .from(customers)
          .where(eq(customers.sellerId, ctx.auth.sellerId)),
        ctx.db
          .select({
            id: customerAccounts.externalCustomerId,
            customerId: customerAccounts.customerId,
          })
          .from(customerAccounts)
          .where(eq(customerAccounts.connectionId, connection.id)),
      ]);

      const ownIds = new Set(ownCustomers.map((customer) => customer.id));
      const byEmail = new Map<string, string | null>();
      for (const customer of ownCustomers) {
        const normalized = email(customer.email);
        if (normalized) {
          byEmail.set(normalized, byEmail.has(normalized) ? null : customer.id);
        }
      }
      const accountIds = new Map(accounts.map((account) => [account.id, account.customerId]));
      const externalIds = new Set(profiles.map((profile) => profile.external_id));
      const polarEmails = new Map<string, number>();
      for (const profile of profiles) {
        const normalized = email(profile.email);
        if (normalized) polarEmails.set(normalized, (polarEmails.get(normalized) ?? 0) + 1);
      }

      const planned: Pair[] = [];
      const recover: Pair[] = [];
      const linked: Pair[] = [];
      const skipped: Skipped[] = [];
      const plannedEmails = new Map<string, string>();
      for (const profile of profiles) {
        const polar_customer_id = profile.id;
        const customer_id = profile.external_id;
        const accountId = accountIds.get(profile.id);
        if (customer_id !== null) {
          if (ownIds.has(customer_id) && accountId === undefined) {
            recover.push({ polar_customer_id, customer_id });
          } else {
            const reason =
              ownIds.has(customer_id) && accountId !== customer_id
                ? "account_conflict"
                : "external_id_set";
            skipped.push({ polar_customer_id, reason });
          }
          continue;
        }
        const normalized = email(profile.email);
        const match = normalized ? byEmail.get(normalized) : undefined;
        if (!normalized) skipped.push({ polar_customer_id, reason: "missing_email" });
        else if (match === undefined) skipped.push({ polar_customer_id, reason: "no_match" });
        else if (match === null || polarEmails.get(normalized) !== 1) {
          skipped.push({ polar_customer_id, reason: "duplicate_email" });
        } else if (externalIds.has(match)) {
          skipped.push({ polar_customer_id, reason: "external_id_in_use" });
        } else if (accountId !== undefined && accountId !== match) {
          skipped.push({ polar_customer_id, reason: "account_conflict" });
        } else {
          planned.push({ polar_customer_id, customer_id: match });
          plannedEmails.set(polar_customer_id, normalized);
        }
      }

      if (!input.apply) {
        skipped.push(
          ...recover.map(({ polar_customer_id }) => ({
            polar_customer_id,
            reason: "external_id_set" as const,
          })),
        );
        return { planned, linked, skipped };
      }

      async function record(match: Pair) {
        const result = await ensureLink(ctx, connection.id, match);
        if (result === "account_conflict") {
          skipped.push({ polar_customer_id: match.polar_customer_id, reason: result });
        } else if (result === "linked") {
          linked.push(match);
        }
      }

      for (const match of recover) await record(match);
      for (const match of planned) {
        const { polar_customer_id, customer_id } = match;
        const current = await polar.getCustomer(polar_customer_id, organization);
        if (current.external_id !== null) {
          if (ownIds.has(current.external_id)) {
            await record({ polar_customer_id, customer_id: current.external_id });
          } else {
            skipped.push({ polar_customer_id, reason: "external_id_set" });
          }
          continue;
        }
        if (email(current.email) !== plannedEmails.get(polar_customer_id)) {
          skipped.push({ polar_customer_id, reason: "customer_changed" });
          continue;
        }
        if (!(await polar.setCustomerExternalId(polar_customer_id, customer_id))) {
          skipped.push({ polar_customer_id, reason: "update_rejected" });
          continue;
        }
        const confirmed = await polar.getCustomer(polar_customer_id, organization);
        if (confirmed.external_id === customer_id) {
          await record(match);
        } else {
          skipped.push({ polar_customer_id, reason: "verification_failed" });
        }
      }

      return { planned, linked, skipped };
    },
  }),
];
