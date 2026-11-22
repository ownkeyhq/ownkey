import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { products } from "../db/schema";
import { newId } from "../ids";
import { defineOp, Refusal } from "./registry";
import {
  definedOnly,
  findBrand,
  findProduct,
  isMissingProductColumn,
  nowIso,
  productColumns,
  ref,
  slug,
  timestamps,
  unique,
  withProductInstructions,
} from "./shared";

const keyPrefix = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{1,7}$/, "2 to 8 upper-case letters or digits, starting with a letter");
const installInstructionsInput = z.string().trim().max(2000).nullable().optional();

function rethrowProductWriteError(error: unknown): never {
  if (isMissingProductColumn(error, "install_instructions")) {
    throw new Refusal(
      "install_instructions_unavailable",
      "Installation instructions are temporarily unavailable",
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
      const rows = await withProductInstructions((installInstructions) =>
        ctx.db
          .select({ ...productColumns, installInstructions })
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
      install_instructions: installInstructionsInput,
    }),
    output: productOut,
    http: { method: "POST", path: "/v1/products" },
    handler: async (ctx, input) => {
      const brand = await findBrand(ctx, input.brand);
      const id = newId("prd");
      const instructions = input.install_instructions;
      // Drizzle includes every declared column in INSERT. The database can omit wp_slug and kind.
      const insert = (withKind: boolean) =>
        unique(
          ctx.db.run(sql`
            INSERT INTO ${products} (id, seller_id, brand_id, slug, name, key_prefix
              ${withKind ? sql`, kind` : sql``}
              ${instructions == null ? sql`` : sql`, install_instructions`})
            VALUES (${id}, ${ctx.auth.sellerId}, ${brand.id}, ${input.slug}, ${input.name},
              ${input.key_prefix ?? null}
              ${withKind ? sql`, 'app'` : sql``}
              ${instructions == null ? sql`` : sql`, ${instructions}`})
          `),
          `A product with slug "${input.slug}" already exists`,
        );
      await insert(true)
        .catch((error) => {
          if (!isMissingProductColumn(error, "kind")) throw error;
          return insert(false);
        })
        .catch(rethrowProductWriteError);
      return toProduct(await findProduct(ctx, id));
    },
  }),
  defineOp({
    name: "products.update",
    summary: "Change a product's name, key prefix or installation instructions.",
    scope: "admin",
    input: z.object({
      product: ref("product"),
      name: z.string().min(1).max(120).optional(),
      key_prefix: keyPrefix.nullable().optional(),
      install_instructions: installInstructionsInput,
    }),
    output: productOut,
    http: { method: "PATCH", path: "/v1/products/{product}" },
    handler: async (ctx, input) => {
      const row = await findProduct(ctx, input.product);
      const set = definedOnly({
        name: input.name,
        keyPrefix: input.key_prefix,
        installInstructions: input.install_instructions,
      });
      if (Object.keys(set).length > 0) {
        const updatedAt = nowIso(ctx);
        const update = (changes: typeof set) =>
          ctx.db
            .update(products)
            .set({ ...changes, updatedAt })
            .where(eq(products.id, row.id));
        try {
          await update(set);
        } catch (error) {
          if (set.installInstructions !== null) rethrowProductWriteError(error);
          if (!isMissingProductColumn(error, "install_instructions")) throw error;
          await update({ name: set.name, keyPrefix: set.keyPrefix });
        }
      }
      return toProduct(await findProduct(ctx, row.id));
    },
  }),
];
