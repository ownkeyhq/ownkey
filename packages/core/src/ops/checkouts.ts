import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { type CheckoutRow, createPlanCheckout, createRenewalCheckout } from "../billing/checkouts";
import { emails, licenses, products } from "../db/schema";
import { listCustomerEmails } from "../emails/delivery";
import { enqueueEmails } from "../emails/service";
import { newId } from "../ids";
import { emailOut, toEmail } from "./account";
import type { OpContext } from "./context";
import { findCustomer } from "./customers";
import { defineOp, Refusal } from "./registry";
import { id, timestamps } from "./shared";

const checkoutOut = z.object({
  id: z.string(),
  brand_id: z.string(),
  connection_id: z.string(),
  customer_id: z.string().nullable(),
  license_id: z.string().nullable(),
  plan_id: z.string(),
  kind: z.enum(["new", "renewal", "upgrade"]),
  amount: z.int(),
  currency: z.string(),
  url: z.string().nullable(),
  share_url: z
    .string()
    .nullable()
    .describe(
      "For a renewal, the link to send to the customer. It opens the checkout while it can be paid, and the license in the customer's account after that.",
    ),
  status: z.enum(["open", "paid", "expired"]),
  expires_at: z.string().nullable(),
  ...timestamps,
});

function toCheckout(ctx: OpContext, row: CheckoutRow): z.input<typeof checkoutOut> {
  return {
    id: row.id,
    brand_id: row.brandId,
    connection_id: row.connectionId,
    customer_id: row.customerId,
    license_id: row.licenseId,
    plan_id: row.planId,
    kind: row.kind,
    amount: row.amount,
    currency: row.currency,
    url: row.url,
    share_url: row.kind === "renewal" ? `${ctx.apiOrigin}/renew/${row.id}` : null,
    status: row.status,
    expires_at: row.expiresAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export const checkoutOps = [
  defineOp({
    name: "checkouts.createRenewal",
    summary:
      "Create (or reuse) the checkout that renews a license at its locked price on the brand's checkout connection. Refused unless the license is renewable: no subscription on it will charge again.",
    scope: "admin",
    input: z.object({ license: id("license") }),
    output: checkoutOut,
    http: { method: "POST", path: "/v1/licenses/{license}/renewal-checkout" },
    handler: async (ctx, input) => toCheckout(ctx, await createRenewalCheckout(ctx, input.license)),
  }),
  defineOp({
    name: "checkouts.createForPlan",
    summary:
      "Create a checkout for a plan using the brand's active checkout connection. With Polar, the path plan is selected by default and buyers can choose an alternate plan. Omit email to let the buyer enter it at checkout. Paddle Billing accepts one plan mapped to a Paddle product (pro_…) at a positive price, without a discount code. Set a webhook signing secret and a default HTTPS payment link to a page that opens the transaction with Paddle.js. Turn off buyer discount codes and automatic conversion to other currencies. Stripe accepts one plan mapped to a Stripe price (price_…).",
    scope: "admin",
    input: z
      .object({
        plan: id("plan"),
        alternate_plan_ids: z
          .array(id("plan"))
          .optional()
          .describe(
            "Polar only. Ordered alternative plans of the same product. Exclude the default plan.",
          ),
        discount_id: z.uuidv4().optional().describe("Polar discount to apply to the new checkout."),
        metadata: z
          .record(z.string().regex(/^(?!ownkey_)[a-z][a-z0-9_]{0,39}$/), z.string().min(1).max(200))
          .refine((value) => Object.keys(value).length <= 5, "Provide at most 5 metadata keys")
          .optional()
          .describe(
            "Up to 5 attribution values, such as an analytics visitor id, copied to the provider checkout metadata. Keys starting with ownkey_ are reserved.",
          ),
        return_url: z
          .url({ protocol: /^https$/ })
          .max(500)
          .optional()
          .describe("URL on the brand domain or a configured HTTPS origin for leaving checkout."),
        email: z
          .email()
          .max(254)
          .transform((v) => v.trim().toLowerCase())
          .optional(),
        name: z.string().min(1).max(200).optional().describe("Buyer name. Requires email."),
      })
      .refine((input) => input.name === undefined || input.email !== undefined, {
        path: ["email"],
        message: "Provide email when setting a buyer name",
      }),
    output: checkoutOut,
    http: { method: "POST", path: "/v1/plans/{plan}/checkouts" },
    handler: async (ctx, input) =>
      toCheckout(
        ctx,
        await createPlanCheckout(ctx, input.plan, {
          alternatePlanIds: input.alternate_plan_ids,
          discountId: input.discount_id,
          metadata: input.metadata,
          returnUrl: input.return_url,
          buyer:
            input.email === undefined
              ? undefined
              : { email: input.email, name: input.name ?? null },
        }),
      ),
  }),
  defineOp({
    name: "emails.list",
    summary: "List the emails sent to a customer, newest first.",
    scope: "read",
    input: z.object({ customer: id("customer") }),
    output: z.object({ emails: z.array(emailOut) }),
    http: { method: "GET", path: "/v1/customers/{customer}/emails" },
    handler: async (ctx, input) => {
      const [rows] = await Promise.all([
        listCustomerEmails(ctx.db, ctx.auth.sellerId, input.customer),
        findCustomer(ctx, input.customer),
      ]);
      return { emails: rows.map(({ email, delivery }) => toEmail(email, delivery)) };
    },
  }),
  defineOp({
    name: "emails.resendLicense",
    summary: "Send a license's key email again, to the customer's current email address.",
    scope: "admin",
    input: z.object({ license: id("license") }),
    output: emailOut,
    http: { method: "POST", path: "/v1/licenses/{license}/resend-email" },
    handler: async (ctx, input) => {
      const [row] = await ctx.db
        .select({ license: licenses, brandId: products.brandId })
        .from(licenses)
        .innerJoin(products, eq(products.id, licenses.productId))
        .where(and(eq(licenses.sellerId, ctx.auth.sellerId), eq(licenses.id, input.license)))
        .limit(1);
      if (!row) throw new Refusal("not_found", `No license "${input.license}"`, 404);
      if (row.license.source === "trial") {
        throw new Refusal("conflict", "Trials do not send license emails", 409);
      }
      const customer = await findCustomer(ctx, row.license.customerId);
      const emailId = newId("eml");
      await ctx.db.insert(emails).values({
        id: emailId,
        sellerId: ctx.auth.sellerId,
        customerId: customer.id,
        brandId: row.brandId,
        licenseId: row.license.id,
        template: "license_issued",
        to: customer.email,
        status: "queued",
        dedupeKey: `license_issued:${row.license.id}:resend:${emailId}`,
      });
      await enqueueEmails(ctx, [emailId]);
      const [email] = await ctx.db.select().from(emails).where(eq(emails.id, emailId));
      return toEmail(email as typeof emails.$inferSelect);
    },
  }),
];
