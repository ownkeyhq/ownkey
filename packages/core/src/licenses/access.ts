import { and, DrizzleQueryError, eq, sql } from "drizzle-orm";
import { licenses, planGrants, plans, products } from "../db/schema";
import type { Db } from "../ops/context";

export function normalizeKey(key: string): string {
  return key.replace(/\s+/g, "").toUpperCase();
}

export type LicenseState = "valid" | "expired" | "disabled";

export interface LicenseForProduct {
  id: string;
  sellerId: string;
  productId: string;
  planId: string;
  source: string;
  paidUntil: string | null;
  disabledAt: string | null;
  activationLimit: number | null;
  freeSites: number;
  siteExemption: boolean;
  downloads: "while_paid" | "lifetime";
}

export interface ProductRef {
  id: string;
  sellerId: string;
  name: string;
}

export async function publicProduct(db: Db, productId: string): Promise<ProductRef | null> {
  if (!/^prd_[0-9a-z]{1,40}$/.test(productId)) return null;
  const [row] = await db
    .select({
      id: products.id,
      sellerId: products.sellerId,
      name: products.name,
    })
    .from(products)
    .where(eq(products.id, productId))
    .limit(1);
  return row ?? null;
}

export async function licenseForProduct(
  db: Db,
  product: ProductRef,
  key: string,
): Promise<LicenseForProduct | null> {
  const normalized = normalizeKey(key);
  if (normalized === "" || normalized.length > 200) return null;
  const [row] = await db
    .select({
      id: licenses.id,
      sellerId: licenses.sellerId,
      productId: licenses.productId,
      planId: licenses.planId,
      source: licenses.source,
      paidUntil: licenses.paidUntil,
      disabledAt: licenses.disabledAt,
      activationLimit: licenses.activationLimit,
      freeSites: sql<number>`coalesce(${licenses.freeSites}, ${plans.freeSites})`,
      siteExemption: licenses.siteExemption,
      downloads: plans.downloads,
    })
    .from(licenses)
    .innerJoin(plans, eq(plans.id, licenses.planId))
    .innerJoin(
      planGrants,
      and(eq(planGrants.planId, licenses.planId), eq(planGrants.productId, product.id)),
    )
    .where(and(eq(licenses.sellerId, product.sellerId), eq(licenses.keyNormalized, normalized)))
    .limit(1)
    .catch((error: unknown) => {
      // Drizzle includes the bound license key in its query error.
      if (error instanceof DrizzleQueryError) {
        throw new Error("License lookup failed", { cause: error.cause });
      }
      throw error;
    });
  return row ?? null;
}

export function stateOf(license: LicenseForProduct, now: Date): LicenseState {
  if (license.disabledAt !== null) return "disabled";
  if (license.paidUntil !== null && Date.parse(license.paidUntil) <= now.getTime())
    return "expired";
  return "valid";
}

export function mayDownload(license: LicenseForProduct, now: Date): boolean {
  const state = stateOf(license, now);
  return state === "valid" || (state === "expired" && license.downloads === "lifetime");
}
