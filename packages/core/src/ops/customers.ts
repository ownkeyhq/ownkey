import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { customerAccounts, customers } from "../db/schema";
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
    name: "customers.get",
    summary: "Get one customer with their accounts at payment providers.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: customerOut.extend({
      accounts: z.array(z.object({ connection_id: z.string(), external_customer_id: z.string() })),
    }),
    http: { method: "GET", path: "/v1/customers/{customer}" },
    handler: async (ctx, input) => {
      const row = await findCustomer(ctx, input.customer);
      const accounts = await ctx.db
        .select()
        .from(customerAccounts)
        .where(
          and(
            eq(customerAccounts.sellerId, ctx.auth.sellerId),
            eq(customerAccounts.customerId, row.id),
          ),
        )
        .orderBy(asc(customerAccounts.createdAt), asc(customerAccounts.id));
      return {
        ...toCustomer(row),
        accounts: accounts.map((a) => ({
          connection_id: a.connectionId,
          external_customer_id: a.externalCustomerId,
        })),
      };
    },
  }),
];
