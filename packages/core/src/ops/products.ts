import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { changeProductLogo } from "../brands/logo";
import { products } from "../db/schema";
import { newId } from "../ids";
import { defineOp, Refusal } from "./registry";
import {
  definedOnly,
  findBrand,
  findProduct,
  missingProductColumn,
  nowIso,
  productColumns,
  ref,
  slug,
  timestamps,
  unique,
  withProductFields,
} from "./shared";

const keyPrefix = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{1,7}$/, "2 to 8 upper-case letters or digits, starting with a letter");
const instructionsInput = z.string().trim().max(2000).nullable().optional();

function rethrowProductWriteError(error: unknown): never {
  const missing = missingProductColumn(error);
  if (missing === "installInstructions") {
    throw new Refusal(
      "install_instructions_unavailable",
      "Installation instructions are temporarily unavailable",
      503,
    );
  }
  if (missing === "activateInstructions") {
    throw new Refusal(
      "activate_instructions_unavailable",
      "Activation instructions are temporarily unavailable",
      503,
    );
  }
  throw error;
}

const productOut = z.object({
  id: z.string(),
  brand_id: z.string(),
  slug: z.string(),
  name: z.string(),
  key_prefix: z.string().nullable(),
  install_instructions: z.string().nullable(),
  activate_instructions: z.string().nullable(),
  logo_url: z.url().nullable(),
  ...timestamps,
});

function toProduct(row: Awaited<ReturnType<typeof findProduct>>): z.input<typeof productOut> {
  return {
    id: row.id,
    brand_id: row.brandId,
    slug: row.slug,
    name: row.name,
    key_prefix: row.keyPrefix,
    install_instructions: row.installInstructions,
    activate_instructions: row.activateInstructions,
    logo_url: row.logoUrl,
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
      const rows = await withProductFields((fields) =>
        ctx.db
          .select({ ...productColumns, ...fields })
          .from(products)
          .where(
            and(
              eq(products.sellerId, ctx.auth.sellerId),
              brandId === null ? undefined : eq(products.brandId, brandId),
            ),
          )
          .orderBy(asc(products.slug)),
      );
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
      key_prefix: keyPrefix.nullable().optional(),
      install_instructions: instructionsInput,
      activate_instructions: instructionsInput,
    }),
    output: productOut,
    http: { method: "POST", path: "/v1/products" },
    handler: async (ctx, input) => {
      const brand = await findBrand(ctx, input.brand);
      const id = newId("prd");
      const install = input.install_instructions;
      const activate = input.activate_instructions || null;
      await unique(
        ctx.db.run(sql`
          INSERT INTO ${products} (id, seller_id, brand_id, slug, name, key_prefix
            ${install == null ? sql`` : sql`, install_instructions`}
            ${activate === null ? sql`` : sql`, activate_instructions`})
          VALUES (${id}, ${ctx.auth.sellerId}, ${brand.id}, ${input.slug}, ${input.name},
            ${input.key_prefix ?? null}
            ${install == null ? sql`` : sql`, ${install}`}
            ${activate === null ? sql`` : sql`, ${activate}`})
        `),
        `A product with slug "${input.slug}" already exists`,
      ).catch(rethrowProductWriteError);
      return toProduct(await findProduct(ctx, id));
    },
  }),
  defineOp({
    name: "products.update",
    summary: "Change a product's name, key prefix, or buyer instructions.",
    scope: "admin",
    input: z.object({
      product: ref("product"),
      name: z.string().min(1).max(120).optional(),
      key_prefix: keyPrefix.nullable().optional(),
      install_instructions: instructionsInput,
      activate_instructions: instructionsInput,
    }),
    output: productOut,
    http: { method: "PATCH", path: "/v1/products/{product}" },
    handler: async (ctx, input) => {
      const row = await findProduct(ctx, input.product);
      const set = definedOnly({
        name: input.name,
        keyPrefix: input.key_prefix,
        installInstructions: input.install_instructions,
        activateInstructions:
          input.activate_instructions === undefined
            ? undefined
            : input.activate_instructions || null,
      });
      const now = nowIso(ctx);
      const updatedAt = sql`max(
        ${now},
        coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', ${products.updatedAt}, '+0.001 seconds'), ${now})
      )`;
      while (Object.keys(set).length > 0) {
        try {
          await ctx.db
            .update(products)
            .set({ ...set, updatedAt })
            .where(eq(products.id, row.id));
          break;
        } catch (error) {
          const field = missingProductColumn(error);
          if (!field || field === "logoUrl" || set[field] !== null) rethrowProductWriteError(error);
          delete set[field];
        }
      }
      return toProduct(await findProduct(ctx, row.id));
    },
  }),
  defineOp({
    name: "products.uploadLogo",
    summary:
      "Upload a PNG, JPEG or WebP logo, up to 1 MB, if the product still has the supplied updated_at.",
    scope: "admin",
    input: z.object({ product: ref("product"), expected_updated_at: z.string().min(1).max(50) }),
    output: productOut,
    http: { method: "PUT", path: "/v1/products/{product}/logo" },
    upload: true,
    mcp: false,
    handler: async (ctx, input, upload) =>
      toProduct(
        await changeProductLogo(
          ctx,
          await findProduct(ctx, input.product),
          input.expected_updated_at,
          upload,
        ),
      ),
  }),
  defineOp({
    name: "products.removeLogo",
    summary: "Remove the current product logo if the product still has the supplied updated_at.",
    scope: "admin",
    input: z.object({ product: ref("product"), expected_updated_at: z.string().min(1).max(50) }),
    output: productOut,
    http: { method: "DELETE", path: "/v1/products/{product}/logo" },
    handler: async (ctx, input) =>
      toProduct(
        await changeProductLogo(
          ctx,
          await findProduct(ctx, input.product),
          input.expected_updated_at,
          null,
        ),
      ),
  }),
];
