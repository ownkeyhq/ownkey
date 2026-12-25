import { and, eq, ne, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { brands, connectionColumns, connections, plans, products } from "../db/schema";
import type { OpContext } from "./context";
import { Refusal } from "./registry";

export const slug = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "lower-case letters, digits and single dashes");

export const hostname = z
  .string()
  .max(253)
  .regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "a host name");

export const ref = (what: string) => z.string().min(1).max(80).describe(`${what} id or slug`);

export const id = (what: string) => z.string().min(1).max(80).describe(`${what} id`);

export const isoTime = z.iso.datetime({ offset: false });

export const money = z.int().min(0).max(100_000_000);

export const currency = z.string().regex(/^[A-Z]{3}$/, "ISO 4217 code in upper case");

export const timestamps = { created_at: z.string(), updated_at: z.string() };

export function isUniqueViolation(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (/UNIQUE constraint failed/i.test(e.message)) return true;
  }
  return false;
}

export function isForeignKeyViolation(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (/FOREIGN KEY constraint failed/i.test(e.message)) return true;
  }
  return false;
}

export async function unique<T>(work: Promise<T>, message: string): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (isUniqueViolation(error)) throw new Refusal("conflict", message, 409);
    throw error;
  }
}

export function nowIso(ctx: OpContext): string {
  return ctx.now().toISOString();
}

export async function findBrand(ctx: OpContext, brandRef: string) {
  const [row] = await ctx.db
    .select()
    .from(brands)
    .where(
      and(
        eq(brands.sellerId, ctx.auth.sellerId),
        or(eq(brands.id, brandRef), eq(brands.slug, brandRef)),
      ),
    )
    .limit(1);
  if (!row) throw new Refusal("not_found", `No brand "${brandRef}"`, 404);
  return row;
}

export const productColumns = {
  id: products.id,
  sellerId: products.sellerId,
  brandId: products.brandId,
  slug: products.slug,
  name: products.name,
  keyPrefix: products.keyPrefix,
  createdAt: products.createdAt,
  updatedAt: products.updatedAt,
};

const optionalProductColumns = {
  keyVisible: products.keyVisible,
  installInstructions: products.installInstructions,
  activateInstructions: products.activateInstructions,
  logoUrl: products.logoUrl,
  salesOnly: products.salesOnly,
};
type OptionalProductColumn = keyof typeof optionalProductColumns;
const optionalProductFields = Object.keys(optionalProductColumns) as OptionalProductColumn[];
const defaultProductFlags = { keyVisible: sql<boolean>`1`, salesOnly: sql<boolean>`0` };
type ProductFlag = keyof typeof defaultProductFlags;

export function missingProductColumn(error: unknown): OptionalProductColumn | undefined {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const message = cause.message
      .replace(/^D1_ERROR: /, "")
      .replace(/(?: at offset \d+)?(?:: SQLITE_ERROR)?$/, "");
    for (const field of optionalProductFields) {
      const { name } = optionalProductColumns[field];
      if (
        message === `table products has no column named ${name}` ||
        message === `no such column: products.${name}` ||
        message === `no such column: ${name}`
      ) {
        return field;
      }
    }
  }
}

export async function withProductFields<T>(
  query: (
    columns: Record<Exclude<OptionalProductColumn, ProductFlag>, SQL<string | null>> &
      Record<ProductFlag, SQL<boolean>>,
  ) => PromiseLike<T>,
): Promise<T> {
  // SQLite can treat an unqualified missing quoted column as a string literal.
  const columns = {
    keyVisible: sql<boolean>`${products}.${sql.identifier(products.keyVisible.name)}`.mapWith(
      Boolean,
    ),
    salesOnly: sql<boolean>`${products}.${sql.identifier(products.salesOnly.name)}`.mapWith(
      Boolean,
    ),
    installInstructions: sql<
      string | null
    >`${products}.${sql.identifier(products.installInstructions.name)}`,
    activateInstructions: sql<
      string | null
    >`${products}.${sql.identifier(products.activateInstructions.name)}`,
    logoUrl: sql<string | null>`${products}.${sql.identifier(products.logoUrl.name)}`,
  };
  const missing = new Set<OptionalProductColumn>();
  for (;;) {
    try {
      return await query(columns);
    } catch (error) {
      const field = missingProductColumn(error);
      if (!field || missing.has(field)) throw error;
      missing.add(field);
      if (field === "keyVisible" || field === "salesOnly") {
        columns[field] = defaultProductFlags[field].mapWith(Boolean);
      } else columns[field] = sql`null`;
    }
  }
}

export async function findProduct(ctx: OpContext, productRef: string) {
  const [row] = await withProductFields((fields) =>
    ctx.db
      .select({ ...productColumns, ...fields })
      .from(products)
      .where(
        and(
          eq(products.sellerId, ctx.auth.sellerId),
          or(eq(products.id, productRef), eq(products.slug, productRef)),
        ),
      )
      .limit(1),
  );
  if (!row) throw new Refusal("not_found", `No product "${productRef}"`, 404);
  return row;
}

export async function findPlan(ctx: OpContext, planId: string) {
  const [row] = await ctx.db
    .select()
    .from(plans)
    .where(and(eq(plans.sellerId, ctx.auth.sellerId), eq(plans.id, planId)))
    .limit(1);
  if (!row) throw new Refusal("not_found", `No plan "${planId}"`, 404);
  return row;
}

export async function findPaymentConnection(ctx: OpContext, connectionId: string) {
  const [row] = await ctx.db
    .select(connectionColumns)
    .from(connections)
    .where(
      and(
        eq(connections.sellerId, ctx.auth.sellerId),
        eq(connections.id, connectionId),
        ne(connections.provider, "edd"),
      ),
    )
    .limit(1);
  if (!row) throw new Refusal("not_found", `No connection "${connectionId}"`, 404);
  return row;
}

// D1 binds at most 100 parameters per statement.
export function chunks<T>(items: T[], perStatement: number): T[][] {
  const size = Math.max(1, Math.floor(90 / perStatement));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function definedOnly<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
