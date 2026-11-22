import { and, asc, desc, eq, isNotNull, or, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { customerAccounts, customers, externalRefs, licenses } from "../db/schema";
import { normalizeKey } from "../licenses/access";
import { eddCustomerRef, selectEddSources } from "../providers/edd/connection";
import { eddCustomerDate } from "../providers/edd/source";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { id, timestamps } from "./shared";

const customerOut = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  country: z.string().nullable(),
  ...timestamps,
});

type CustomerRow = typeof customers.$inferSelect;
const customerMatch = z.enum(["email", "name", "key"]);

function containsText(column: SQLWrapper, value: string) {
  return sql`instr(lower(${column}), lower(${value})) > 0`;
}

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

export const customerOps = [
  defineOp({
    name: "customers.list",
    summary: "List customers, newest first.",
    scope: "read",
    input: z.object({
      before: id("customer").optional().describe("id of the last customer of the previous page"),
      limit: z.int().min(1).max(200).default(50),
    }),
    output: z.object({ customers: z.array(customerOut) }),
    http: { method: "GET", path: "/v1/customers" },
    handler: async (ctx, input) => {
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
    input: z.object({ q: z.string().trim().min(3).max(320) }),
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
      const lower = q.toLowerCase();
      const title = lower.replace(/(^|[\s-])\p{L}/gu, (letter) => letter.toUpperCase());
      const nameForms = new Set([q, lower, q.toUpperCase(), title]);
      const normalizedKey = normalizeKey(q);
      const matchingLicense = alias(licenses, "matching_license");
      const email = containsText(customers.email, lower);
      const name = or(...Array.from(nameForms, (form) => containsText(customers.name, form)));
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
          normalizedKey.length < 3
            ? sql`0`
            : and(
                sql`NOT ${email}`,
                sql`NOT COALESCE(${name}, 0)`,
                eq(matchingLicense.id, keyMatch),
              ),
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
    name: "customers.get",
    summary: "Get one customer with their accounts at payment providers.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: customerOut.extend({
      edd_created_on: eddCustomerDate
        .nullable()
        .describe("Original EDD customer registration date when the source records agree."),
      accounts: z.array(z.object({ connection_id: z.string(), external_customer_id: z.string() })),
    }),
    http: { method: "GET", path: "/v1/customers/{customer}" },
    handler: async (ctx, input) => {
      const row = await findCustomer(ctx, input.customer);
      const {
        db,
        auth: { sellerId },
      } = ctx;
      const source = selectEddSources(db, sellerId).as("source");
      const [accounts, dates] = await Promise.all([
        db
          .select()
          .from(customerAccounts)
          .where(
            and(eq(customerAccounts.sellerId, sellerId), eq(customerAccounts.customerId, row.id)),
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
              eq(externalRefs.targetId, row.id),
              isNotNull(externalRefs.note),
            ),
          )
          .limit(2),
      ]);
      return {
        ...toCustomer(row),
        edd_created_on:
          dates.length === 1 ? (eddCustomerDate.safeParse(dates[0]?.date).data ?? null) : null,
        accounts: accounts.map((a) => ({
          connection_id: a.connectionId,
          external_customer_id: a.externalCustomerId,
        })),
      };
    },
  }),
];
