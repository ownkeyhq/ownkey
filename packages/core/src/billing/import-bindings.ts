import { and, eq, exists, isNotNull, sql } from "drizzle-orm";
import { brands, connections, externalRefs, licenses, products } from "../db/schema";
import type { Db } from "../ops/context";

export function eddLicenseBinding(db: Db, sellerId: string | typeof licenses.sellerId) {
  const binding = db
    .select({ id: externalRefs.id })
    .from(externalRefs)
    .innerJoin(
      connections,
      and(
        eq(connections.id, externalRefs.connectionId),
        eq(connections.sellerId, sellerId),
        eq(connections.provider, "edd"),
        eq(connections.mode, "live"),
        isNotNull(connections.externalStoreId),
      ),
    )
    .innerJoin(brands, and(eq(brands.id, connections.brandId), eq(brands.sellerId, sellerId)))
    .innerJoin(
      products,
      and(
        eq(products.id, licenses.productId),
        eq(products.sellerId, sellerId),
        eq(products.brandId, connections.brandId),
      ),
    )
    .where(
      and(
        eq(externalRefs.sellerId, sellerId),
        eq(externalRefs.kind, "edd-license"),
        eq(externalRefs.targetId, licenses.id),
        sql`${externalRefs.externalId} glob '[1-9]*'
          and ${externalRefs.externalId} not glob '*[^0-9]*'
          and instr(${externalRefs.externalId}, char(0)) = 0`,
      ),
    );
  return sql<number>`case when ${licenses.source} = 'edd' then ${exists(binding)} else 0 end`;
}
