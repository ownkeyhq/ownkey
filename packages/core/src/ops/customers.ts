import { and, asc, desc, eq, getTableColumns, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import {
  customerAccounts,
  customers,
  externalRefs,
  licenses,
  payments,
  plans,
  subscriptions,
} from "../db/schema";
import { isoOf } from "../licenses/dates";
import { salesOnlyPlanId } from "../licenses/sales-only";
import { dashboardUrls } from "../providers/dashboard-links";
import { eddCustomerRef, selectEddSources } from "../providers/edd/connection";
import { eddCustomerDate } from "../providers/edd/source";
import type { OpContext } from "./context";
import {
  containsText,
  customerMatch,
  customerOut,
  customerQuery,
  customerSearchTerms,
  dashboardCustomersInput,
  dashboardCustomersOutput,
  readCustomerSummaries,
} from "./customer-summary";
import { defineOp, Refusal } from "./registry";
import { id, isoTime } from "./shared";

type CustomerRow = typeof customers.$inferSelect;

function toCustomer(row: CustomerRow): z.input<typeof customerOut> {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    country: row.country,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export async function findCustomer(ctx: OpContext, customerId: string): Promise<CustomerRow> {
  const [row] = await ctx.db
    .select()
    .from(customers)
    .where(and(eq(customers.sellerId, ctx.auth.sellerId), eq(customers.id, customerId)))
    .limit(1);
  if (!row) throw new Refusal("not_found", `No customer "${customerId}"`, 404);
  return row;
}

export const dashboardCustomerOps = [
  defineOp({
    name: "customers.listSummaries",
    summary:
      "Read customer subscription status and lifetime payments, revenue, and license counts.",
    scope: "read",
    input: dashboardCustomersInput,
    output: dashboardCustomersOutput,
    http: { method: "POST", path: "/app/ops/customers.listSummaries" },
    handler: readCustomerSummaries,
  }),
];

const salesOnlySubscriptionOut = z.object({
  id: z.string(),
  product_id: z.string(),
  plan_id: z.string(),
  connection_id: z.string(),
  external_subscription_id: z.string(),
  dashboard_url: z.string().nullable(),
  status: z.enum(subscriptions.status.enumValues),
  cancel_at_period_end: z.boolean(),
  amount: z.int().nullable(),
  currency: z.string().nullable(),
  current_period_end: z.string().nullable(),
});

export const customerOps = [
  defineOp({
    name: "customers.list",
    summary: "List customers, newest registration first by default.",
    scope: "read",
    input: z
      .object({
        before: id("customer").optional().describe("id of the last customer of the previous page"),
        before_activity_at: isoTime
          .transform(isoOf)
          .optional()
          .describe("When paging with sort=activity, the activity_at of the last customer."),
        limit: z.int().min(1).max(200).default(50),
        sort: z.enum(["activity"]).optional().describe("Sort by latest activity, newest first."),
      })
      .refine(
        ({ before, before_activity_at, sort }) =>
          (before_activity_at !== undefined) === (sort === "activity" && before !== undefined),
        {
          path: ["before_activity_at"],
          message: "Required with before when sorting by activity.",
        },
      ),
    output: z.object({
      customers: z.array(
        customerOut.extend({
          activity_at: z
            .string()
            .optional()
            .describe("With sort=activity, the latest recorded payment date or registration date."),
        }),
      ),
    }),
    http: { method: "GET", path: "/v1/customers" },
    handler: async (ctx, input) => {
      if (input.sort === "activity") {
        const {
          db,
          auth: { sellerId },
        } = ctx;
        // SQLite can prefer the seller-wide paid-time index for MAX without statistics.
        const latestPayment = sql`SELECT max(${payments.paidAt}) FROM ${payments} INDEXED BY payments_customer_idx
          WHERE ${payments.customerId} = ${customers.id} AND ${payments.sellerId} = ${customers.sellerId}`;
        const activityAt = sql<string>`coalesce((${latestPayment}), ${customers.createdAt})`;
        const cursor =
          input.before === undefined
            ? undefined
            : db
                .select({ activityAt: sql`${input.before_activity_at}`, id: customers.id })
                .from(customers)
                .where(and(eq(customers.sellerId, sellerId), eq(customers.id, input.before)));
        const rows = await db
          .select({ customer: customers, activityAt: activityAt.as("activity_at") })
          .from(customers)
          .where(
            and(
              eq(customers.sellerId, sellerId),
              cursor && sql`(${activityAt}, ${customers.id}) < (${cursor})`,
            ),
          )
          .orderBy((row) => [desc(row.activityAt), desc(customers.id)])
          .limit(input.limit);
        return {
          customers: rows.map(({ customer, activityAt }) => ({
            ...toCustomer(customer),
            activity_at: activityAt,
          })),
        };
      }
      const rows = await ctx.db
        .select()
        .from(customers)
        .where(
          and(
            eq(customers.sellerId, ctx.auth.sellerId),
            input.before === undefined
              ? undefined
              : sql`(${customers.createdAt}, ${customers.id}) < (SELECT c.created_at, c.id FROM customers c WHERE c.seller_id = ${ctx.auth.sellerId} AND c.id = ${input.before})`,
          ),
        )
        .orderBy(desc(customers.createdAt), desc(customers.id))
        .limit(input.limit);
      return { customers: rows.map(toCustomer) };
    },
  }),
  defineOp({
    name: "customers.find",
    summary: "Find a customer by email. Letter case and surrounding spaces do not matter.",
    scope: "read",
    input: z.object({ email: z.string().min(1).max(320) }),
    output: customerOut,
    http: { method: "GET", path: "/v1/customers/find" },
    handler: async (ctx, input) => {
      const [row] = await ctx.db
        .select()
        .from(customers)
        .where(
          and(
            eq(customers.sellerId, ctx.auth.sellerId),
            eq(customers.email, input.email.trim().toLowerCase()),
          ),
        )
        .limit(1);
      if (!row) throw new Refusal("not_found", "No customer with this email", 404);
      return toCustomer(row);
    },
  }),
  defineOp({
    name: "customers.search",
    summary: "Find up to 20 customers by part of an email address, name, or license key.",
    scope: "read",
    input: z.object({ q: customerQuery }),
    output: z.object({
      results: z.array(
        z.object({
          customer: customerOut,
          matched: customerMatch,
          license_id: z.string().nullable(),
          license_key: z.string().nullable(),
        }),
      ),
    }),
    http: { method: "GET", path: "/v1/customers/search" },
    handler: async (ctx, { q }) => {
      const { email, name, normalizedKey } = customerSearchTerms(q);
      const matchingLicense = alias(licenses, "matching_license");
      const keyMatch = ctx.db
        .select({ id: licenses.id })
        .from(licenses)
        .where(
          and(
            eq(licenses.customerId, customers.id),
            eq(licenses.sellerId, customers.sellerId),
            containsText(licenses.keyNormalized, normalizedKey),
          ),
        )
        .orderBy(
          desc(eq(licenses.keyNormalized, normalizedKey)),
          desc(licenses.createdAt),
          desc(licenses.id),
        )
        .limit(1);
      const rows = await ctx.db
        .select({
          customer: customers,
          matched: sql<
            z.output<typeof customerMatch>
          >`CASE WHEN ${email} THEN 'email' WHEN ${name} THEN 'name' ELSE 'key' END`,
          license_id: matchingLicense.id,
          license_key: matchingLicense.key,
        })
        .from(customers)
        .leftJoin(
          matchingLicense,
          normalizedKey.length < 3 ? sql`0` : eq(matchingLicense.id, keyMatch),
        )
        .where(
          and(
            eq(customers.sellerId, ctx.auth.sellerId),
            or(email, name, isNotNull(matchingLicense.id)),
          ),
        )
        .orderBy(desc(customers.createdAt), desc(customers.id))
        .limit(20);
      return {
        results: rows.map(({ customer, ...match }) => ({
          customer: toCustomer(customer),
          ...match,
        })),
      };
    },
  }),
  defineOp({
    name: "customers.listSubscriptions",
    summary:
      "List a customer's subscriptions to sales-only products, newest first. Subscriptions that pay for a license are on the license.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: z.object({ subscriptions: z.array(salesOnlySubscriptionOut) }),
    http: { method: "GET", path: "/v1/customers/{customer}/subscriptions" },
    handler: async (ctx, input) => {
      const { sellerId } = ctx.auth;
      const planId = sql<string>`(
        SELECT ${salesOnlyPlanId()} FROM payments
        WHERE payments.connection_id = subscriptions.connection_id
          AND payments.external_subscription_id = subscriptions.external_subscription_id
          AND payments.customer_id = ${input.customer} AND ${salesOnlyPlanId()} IS NOT NULL
        ORDER BY payments.paid_at DESC, payments.id DESC LIMIT 1)`;
      const [, rows] = await Promise.all([
        findCustomer(ctx, input.customer),
        ctx.db
          .select({
            ...getTableColumns(subscriptions),
            planId: plans.id,
            productId: plans.productId,
          })
          .from(subscriptions)
          .innerJoin(plans, eq(plans.id, planId))
          .where(
            and(
              eq(subscriptions.sellerId, sellerId),
              isNull(subscriptions.licenseId),
              sql`(${subscriptions.connectionId}, ${subscriptions.externalSubscriptionId}) IN (
                SELECT p.connection_id, p.external_subscription_id FROM payments p
                WHERE p.customer_id = ${input.customer} AND p.seller_id = ${sellerId})`,
            ),
          )
          .orderBy(desc(subscriptions.createdAt), desc(subscriptions.id)),
      ]);
      const dashboardUrl = await dashboardUrls(
        ctx,
        rows.map((row) => row.connectionId),
      );
      return {
        subscriptions: rows.map((row) => ({
          id: row.id,
          product_id: row.productId,
          plan_id: row.planId,
          connection_id: row.connectionId,
          external_subscription_id: row.externalSubscriptionId,
          dashboard_url: dashboardUrl("subscription", row.connectionId, row.externalSubscriptionId),
          status: row.status,
          cancel_at_period_end: row.cancelAtPeriodEnd,
          amount: row.amount,
          currency: row.currency,
          current_period_end: row.currentPeriodEnd,
        })),
      };
    },
  }),
  defineOp({
    name: "customers.get",
    summary: "Get one customer with their accounts at payment providers.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: customerOut.extend({
      edd_created_on: eddCustomerDate
        .nullable()
        .describe("Original EDD customer registration date when the source records agree."),
      accounts: z.array(
        z.object({
          connection_id: z.string(),
          external_customer_id: z.string(),
          dashboard_url: z.string().nullable(),
        }),
      ),
    }),
    http: { method: "GET", path: "/v1/customers/{customer}" },
    handler: async (ctx, input) => {
      const {
        db,
        auth: { sellerId },
      } = ctx;
      const source = selectEddSources(db, sellerId).as("source");
      const [row, accounts, dates] = await Promise.all([
        findCustomer(ctx, input.customer),
        db
          .select()
          .from(customerAccounts)
          .where(
            and(
              eq(customerAccounts.sellerId, sellerId),
              eq(customerAccounts.customerId, input.customer),
            ),
          )
          .orderBy(asc(customerAccounts.createdAt), asc(customerAccounts.id)),
        db
          .selectDistinct({ date: externalRefs.note })
          .from(source)
          .innerJoin(
            externalRefs,
            and(eq(externalRefs.connectionId, source.id), eq(externalRefs.kind, eddCustomerRef)),
          )
          .where(
            and(
              eq(externalRefs.sellerId, sellerId),
              eq(externalRefs.targetId, input.customer),
              isNotNull(externalRefs.note),
            ),
          )
          .limit(2),
      ]);
      const dashboardUrl = await dashboardUrls(
        ctx,
        accounts.map((a) => a.connectionId),
      );
      return {
        ...toCustomer(row),
        edd_created_on:
          dates.length === 1 ? (eddCustomerDate.safeParse(dates[0]?.date).data ?? null) : null,
        accounts: accounts.map((a) => ({
          connection_id: a.connectionId,
          external_customer_id: a.externalCustomerId,
          dashboard_url: dashboardUrl("customer", a.connectionId, a.externalCustomerId),
        })),
      };
    },
  }),
];
