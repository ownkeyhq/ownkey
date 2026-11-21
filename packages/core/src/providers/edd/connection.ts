import { and, eq, isNull, type SQL } from "drizzle-orm";
import { z } from "zod";
import { brands, connections } from "../../db/schema";
import type { Db } from "../../ops/context";
import { id, slug } from "../../ops/shared";

export const eddSource = z.object({ id: id("connection"), brand_id: id("brand"), slug });

export const eddLicenseRef = "edd-license";
export const eddCustomerRef = "edd-customer";

export const eddSourceFields = {
  provider: "edd",
  mode: "live",
  state: "legacy",
  credentials: "",
} as const;

export function selectEddSources(db: Db, sellerId: string, filter?: SQL) {
  return db
    .select({
      id: connections.id,
      brand_id: connections.brandId,
      slug: connections.externalStoreId,
    })
    .from(connections)
    .innerJoin(brands, and(eq(brands.id, connections.brandId), eq(brands.sellerId, sellerId)))
    .where(
      and(
        eq(connections.sellerId, sellerId),
        eq(connections.provider, eddSourceFields.provider),
        eq(connections.mode, eddSourceFields.mode),
        eq(connections.state, eddSourceFields.state),
        eq(connections.credentials, eddSourceFields.credentials),
        isNull(connections.webhookSecret),
        isNull(connections.closesAt),
        filter,
      ),
    );
}
