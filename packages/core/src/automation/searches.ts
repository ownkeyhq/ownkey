import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { hasTable } from "../db/migrated";
import {
  activations,
  automationOrders,
  brands,
  licenses,
  planGrants,
  plans,
  products,
  releaseAssets,
  releases,
} from "../db/schema";
import { accessStateAt, accessUntilAt, fileDenial, fileStateAt } from "../licenses/access";
import { siteActivation } from "../licenses/activations";
import { statement } from "../licenses/ledger";
import { containsText } from "../ops/customer-summary";
import { defineOp, Refusal } from "../ops/registry";
import { filename, version } from "../ops/releases";
import { isoTime, nowIso } from "../ops/shared";
import { normalizeSiteUrl } from "../sites/patterns";
import {
  activationOut,
  activationRecord,
  customerOut,
  customerRecord,
  licenseOut,
  licenseRecord,
  productColumns,
  productFields,
} from "./records";

const id = z.string().trim().min(1).max(80);
const externalId = z.string().trim().min(1).max(255);
const pageSize = 50;
const choice = z.object({ id: z.string(), name: z.string() });

function match<T>(row: T | null | undefined) {
  return { items: row == null ? [] : [row] };
}

export const automationSearches = [
  defineOp({
    name: "automation.catalog",
    summary: "Search brands, products of a brand or plans of a product by name or ID.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/catalog" },
    input: z
      .strictObject({
        kind: z.enum(["brand", "product", "plan"]),
        brand_id: id.optional(),
        product_id: id.optional(),
        query: z.string().trim().max(200).nullish(),
        cursor: id.nullish(),
      })
      .refine(
        ({ kind, brand_id, product_id }) =>
          (kind !== "brand") === !!brand_id && (kind === "plan") === !!product_id,
        "Select a brand for products and both a brand and a product for plans.",
      ),
    output: z.object({ items: z.array(choice), next: z.string().nullable() }),
    handler: async (ctx, { kind, brand_id, product_id, query, cursor }) => {
      const { sellerId } = ctx.auth;
      const table = { brand: brands, product: products, plan: plans }[kind];
      const filters = and(
        eq(table.sellerId, sellerId),
        kind === "product" ? sql`brand_id = ${brand_id}` : undefined,
        kind === "plan"
          ? sql`product_id = ${product_id} AND EXISTS (
              SELECT 1 FROM products WHERE seller_id = ${sellerId} AND id = ${product_id}
                AND brand_id = ${brand_id} AND NOT sales_only)`
          : undefined,
        query ? or(containsText(table.name, query), containsText(table.id, query)) : undefined,
      );
      const after = cursor
        ? sql`AND (name COLLATE NOCASE, id) > (SELECT name, id FROM ${table}
            WHERE ${filters} AND id = ${cursor})`
        : sql``;
      const { results } = await statement(
        ctx.d1,
        sql`SELECT id, name FROM ${table} WHERE ${filters} ${after}
            ORDER BY name COLLATE NOCASE, id LIMIT ${pageSize + 1}`,
      ).all<z.output<typeof choice>>();
      const items = results.slice(0, pageSize);
      return { items, next: results.length > pageSize ? (items.at(-1)?.id ?? null) : null };
    },
  }),
  defineOp({
    name: "automation.findCustomer",
    summary: "Find a customer by exact email or customer ID without returning buyer details.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/find-customer" },
    input: z.strictObject({
      customer_id: id.optional(),
      email: z.string().trim().toLowerCase().max(254).pipe(z.email()).optional(),
    }),
    output: z.object({ items: z.array(customerOut) }),
    handler: async (ctx, { customer_id, email }) => {
      if (email) {
        // Bind private search values directly in D1, not in Drizzle query errors.
        const row = await statement(
          ctx.d1,
          sql`SELECT id, created_at FROM customers
              WHERE seller_id = ${ctx.auth.sellerId} AND email = ${email}`,
        ).first<z.output<typeof customerOut>>();
        return match(customer_id && row?.id !== customer_id ? null : row);
      }
      if (!customer_id) throw new Refusal("invalid_input", "Supply an email or customer ID.");
      return match(await customerRecord(ctx, customer_id));
    },
  }),
  defineOp({
    name: "automation.findLicense",
    summary: "Find one license by ID or by source, store and original order or subscription.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/find-license" },
    input: z.strictObject({
      license_id: id.optional(),
      source: externalId.toLowerCase().optional(),
      store_id: externalId.optional(),
      order_id: externalId.optional(),
      line_id: externalId.optional(),
      subscription_id: externalId.optional(),
    }),
    output: z.object({ items: z.array(licenseOut) }),
    handler: async (ctx, { license_id, source, store_id, order_id, line_id, subscription_id }) => {
      if (license_id && !source && !store_id && !order_id && !line_id && !subscription_id) {
        return match(await licenseRecord(ctx, license_id));
      }
      if (!source || !store_id || (!order_id && !subscription_id)) {
        throw new Refusal(
          "invalid_reference",
          "Supply a license ID or a source, store and order or subscription.",
        );
      }
      if (!(await hasTable(ctx.d1, "automation_orders"))) {
        throw new Refusal("migration_required", "Order search is temporarily unavailable.", 503);
      }
      const filters = and(
        eq(automationOrders.sellerId, ctx.auth.sellerId),
        eq(automationOrders.source, source),
        eq(automationOrders.storeId, store_id),
        license_id ? eq(automationOrders.licenseId, license_id) : undefined,
        order_id ? eq(automationOrders.orderId, order_id) : undefined,
        line_id ? eq(automationOrders.lineId, line_id) : undefined,
        subscription_id ? eq(automationOrders.subscriptionId, subscription_id) : undefined,
      );
      const { results } = await statement(
        ctx.d1,
        sql`SELECT license_id FROM ${automationOrders} WHERE ${filters} LIMIT 2`,
      ).all<{ license_id: string }>();
      if (results.length > 1) {
        throw new Refusal(
          "ambiguous_license",
          "Specify the original order and line item or the license ID.",
          409,
        );
      }
      return match(results[0] ? await licenseRecord(ctx, results[0].license_id) : null);
    },
  }),
  defineOp({
    name: "automation.findActivation",
    summary: "Find an activation by ID or by license, product and site address.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/find-activation" },
    input: z.strictObject({
      activation_id: id.optional(),
      license_id: id.optional(),
      brand_id: id.optional(),
      product_id: id.optional(),
      site_url: z.string().trim().min(1).max(500).optional(),
    }),
    output: z.object({ items: z.array(activationOut) }),
    handler: async (ctx, { activation_id, license_id, brand_id, product_id, site_url }) => {
      if (activation_id && !license_id && !brand_id && !product_id && !site_url) {
        return match(await activationRecord(ctx, activation_id));
      }
      if (!activation_id && (!license_id || !product_id || !site_url)) {
        throw new Refusal(
          "invalid_input",
          "Supply an activation ID or a license, product and site address.",
        );
      }
      const filters = and(
        eq(activations.sellerId, ctx.auth.sellerId),
        activation_id ? eq(activations.id, activation_id) : undefined,
        license_id ? eq(activations.licenseId, license_id) : undefined,
        brand_id ? eq(products.brandId, brand_id) : undefined,
        product_id ? eq(activations.productId, product_id) : undefined,
        site_url
          ? and(siteActivation, eq(activations.siteUrlNormalized, normalizeSiteUrl(site_url)))
          : undefined,
      );
      const { results } = await statement(
        ctx.d1,
        sql`SELECT activations.id FROM activations JOIN products
            ON products.id = activations.product_id AND products.seller_id = activations.seller_id
            WHERE ${filters} LIMIT 2`,
      ).all<{ id: string }>();
      if (results.length > 1) {
        throw new Refusal("ambiguous_activation", "Specify the activation ID.", 409);
      }
      return match(results[0] ? await activationRecord(ctx, results[0].id) : null);
    },
  }),
  defineOp({
    name: "automation.findRelease",
    summary: "Find a product release by its exact version.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/find-release" },
    input: z.strictObject({ brand_id: id, product_id: id, version }),
    output: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          ...productFields,
          version: z.string(),
          channel: z.enum(releases.channel.enumValues),
          yanked: z.boolean(),
        }),
      ),
    }),
    handler: async (ctx, input) => {
      const { sellerId } = ctx.auth;
      const row = await ctx.db
        .select({
          id: releases.id,
          ...productColumns,
          version: releases.version,
          channel: releases.channel,
          yanked: isNotNull(releases.yankedAt).mapWith(Boolean),
        })
        .from(releases)
        .innerJoin(
          products,
          and(eq(products.sellerId, sellerId), eq(products.id, releases.productId)),
        )
        .where(
          and(
            eq(releases.sellerId, sellerId),
            eq(products.brandId, input.brand_id),
            eq(releases.productId, input.product_id),
            eq(releases.version, input.version),
          ),
        )
        .get();
      return match(row);
    },
  }),
  defineOp({
    name: "automation.findReleaseAsset",
    summary: "Find file details by release and filename without generating a download link.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/find-release-asset" },
    input: z.strictObject({ release_id: id, filename }),
    output: z.object({
      items: z.array(
        z.object({ id: z.string(), release_id: z.string(), filename: z.string(), size: z.int() }),
      ),
    }),
    handler: async (ctx, input) => {
      const row = await ctx.db
        .select({
          id: releaseAssets.id,
          release_id: releaseAssets.releaseId,
          filename: releaseAssets.filename,
          size: releaseAssets.size,
        })
        .from(releaseAssets)
        .where(
          and(
            eq(releaseAssets.sellerId, ctx.auth.sellerId),
            eq(releaseAssets.releaseId, input.release_id),
            eq(releaseAssets.filename, input.filename),
          ),
        )
        .get();
      return match(row);
    },
  }),
  defineOp({
    name: "automation.listLicenseEntitlements",
    summary: "List all products granted by a license, including access, download rights and grace.",
    scope: "automation_read",
    mcp: false,
    http: { method: "POST", path: "/v1/automation/list-license-entitlements" },
    input: z.strictObject({ license_id: id }),
    output: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          paid_until: isoTime.nullable(),
          products: z.array(
            z.object({
              product_id: z.string(),
              product_name: z.string(),
              access: z.boolean(),
              downloads: z.boolean(),
              access_until: isoTime.nullable(),
            }),
          ),
        }),
      ),
    }),
    handler: async (ctx, { license_id }) => {
      const { sellerId } = ctx.auth;
      const now = nowIso(ctx);
      const where = and(eq(licenses.sellerId, sellerId), eq(licenses.id, license_id));
      const [[license], grants] = await ctx.db.batch([
        ctx.db
          .select({
            id: licenses.id,
            paid_until: licenses.paidUntil,
            source: licenses.source,
            state: accessStateAt(now),
            fileState: fileStateAt(now, ctx),
            access_until: accessUntilAt(now),
            downloads: plans.downloads,
          })
          .from(licenses)
          .innerJoin(plans, and(eq(plans.sellerId, sellerId), eq(plans.id, licenses.planId)))
          .where(where),
        ctx.db
          .select({ product_id: products.id, product_name: products.name })
          .from(licenses)
          .innerJoin(
            planGrants,
            and(eq(planGrants.sellerId, sellerId), eq(planGrants.planId, licenses.planId)),
          )
          .innerJoin(
            products,
            and(eq(products.sellerId, sellerId), eq(products.id, planGrants.productId)),
          )
          .where(where)
          .orderBy(products.name, products.id),
      ]);
      if (!license) return { items: [] };
      return match({
        id: license.id,
        paid_until: license.paid_until,
        products: grants.map((grant) => ({
          ...grant,
          access: license.state === "valid",
          downloads: fileDenial(license) === null,
          access_until: license.access_until,
        })),
      });
    },
  }),
];
