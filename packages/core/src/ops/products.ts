import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { products } from "../db/schema";
import { newId } from "../ids";
import { defineOp } from "./registry";
import {
  definedOnly,
  findBrand,
  findProduct,
  nowIso,
  ref,
  slug,
  timestamps,
  unique,
} from "./shared";

const kind = z.enum(["plugin", "theme", "app"]);
const keyPrefix = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{1,7}$/, "2 to 8 upper-case letters or digits, starting with a letter");
const wpSlug = z
  .string()
  .max(100)
  .regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/, "a WordPress plugin or theme slug");

const productOut = z.object({
  id: z.string(),
  brand_id: z.string(),
  slug: z.string(),
  name: z.string(),
  kind,
  key_prefix: z.string().nullable(),
  wp_slug: z.string().nullable(),
  ...timestamps,
});

function toProduct(row: typeof products.$inferSelect): z.input<typeof productOut> {
  return {
    id: row.id,
    brand_id: row.brandId,
    slug: row.slug,
    name: row.name,
    kind: row.kind,
    key_prefix: row.keyPrefix,
    wp_slug: row.wpSlug,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export const productOps = [
  defineOp({
    name: "products.list",
    summary: "List products, optionally of one brand.",
    scope: "read",
    input: z.object({ brand: ref("brand").optional() }),
    output: z.object({ products: z.array(productOut) }),
    http: { method: "GET", path: "/v1/products" },
    handler: async (ctx, input) => {
      const brandId = input.brand === undefined ? null : (await findBrand(ctx, input.brand)).id;
      const rows = await ctx.db
        .select()
        .from(products)
        .where(
          and(
            eq(products.sellerId, ctx.auth.sellerId),
            brandId === null ? undefined : eq(products.brandId, brandId),
          ),
        )
        .orderBy(asc(products.slug));
      return { products: rows.map(toProduct) };
    },
  }),
  defineOp({
    name: "products.get",
    summary: "Get one product by id or slug.",
    scope: "read",
    input: z.object({ product: ref("product") }),
    output: productOut,
    http: { method: "GET", path: "/v1/products/{product}" },
    handler: async (ctx, input) => toProduct(await findProduct(ctx, input.product)),
  }),
  defineOp({
    name: "products.create",
    summary: "Create a product of a brand. The slug is unique per seller.",
    scope: "admin",
    input: z.object({
      brand: ref("brand"),
      slug,
      name: z.string().min(1).max(120),
      kind,
      key_prefix: keyPrefix.nullable().optional(),
      wp_slug: wpSlug.nullable().optional(),
    }),
    output: productOut,
    http: { method: "POST", path: "/v1/products" },
    handler: async (ctx, input) => {
      const brand = await findBrand(ctx, input.brand);
      const id = newId("prd");
      await unique(
        ctx.db.insert(products).values({
          id,
          sellerId: ctx.auth.sellerId,
          brandId: brand.id,
          slug: input.slug,
          name: input.name,
          kind: input.kind,
          keyPrefix: input.key_prefix ?? null,
          wpSlug: input.wp_slug ?? null,
        }),
        `A product with slug "${input.slug}" already exists`,
      );
      return toProduct(await findProduct(ctx, id));
    },
  }),
  defineOp({
    name: "products.update",
    summary: "Change a product's name, kind, key prefix or WordPress slug.",
    scope: "admin",
    input: z.object({
      product: ref("product"),
      name: z.string().min(1).max(120).optional(),
      kind: kind.optional(),
      key_prefix: keyPrefix.nullable().optional(),
      wp_slug: wpSlug.nullable().optional(),
    }),
    output: productOut,
    http: { method: "PATCH", path: "/v1/products/{product}" },
    handler: async (ctx, input) => {
      const row = await findProduct(ctx, input.product);
      const set = definedOnly({
        name: input.name,
        kind: input.kind,
        keyPrefix: input.key_prefix,
        wpSlug: input.wp_slug,
      });
      if (Object.keys(set).length > 0) {
        await ctx.db
          .update(products)
          .set({ ...set, updatedAt: nowIso(ctx) })
          .where(eq(products.id, row.id));
      }
      return toProduct(await findProduct(ctx, row.id));
    },
  }),
];
