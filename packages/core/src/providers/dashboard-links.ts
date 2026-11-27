import { and, eq, inArray, sql } from "drizzle-orm";
import { brands, connectionColumns, connections } from "../db/schema";
import { fillStoreSlug, hasConnectionStoreSlug } from "../ops/connections";
import type { OpContext } from "../ops/context";
import { chunks } from "../ops/shared";
import { adapterFor, type DashboardTarget } from "./adapter";

export type DashboardRecord = "order" | "subscription" | "customer";
export type DashboardUrl = (
  record: DashboardRecord,
  connectionId: string,
  id: string | null,
) => string | null;

const slugRetryMs = 10 * 60 * 1000;
const slugAttempts = new Map<string, number>();

export async function dashboardUrls(
  ctx: OpContext,
  connectionIds: Iterable<string>,
): Promise<DashboardUrl> {
  const ids = [...new Set(connectionIds)];
  if (ids.length === 0) return () => null;
  const hasSlug = await hasConnectionStoreSlug(ctx);
  const rows = (
    await Promise.all(
      chunks(ids, 1).map((page) =>
        ctx.db
          .select({
            connection: connectionColumns,
            storeSlug: hasSlug ? connections.externalStoreSlug : sql<null>`null`,
            brandDomain: brands.domain,
          })
          .from(connections)
          .innerJoin(brands, eq(brands.id, connections.brandId))
          .where(and(eq(connections.sellerId, ctx.auth.sellerId), inArray(connections.id, page))),
      ),
    )
  ).flat();
  const targets = new Map(
    await Promise.all(
      rows.map(async ({ connection, storeSlug, brandDomain }) => {
        const links = adapterFor(connection).dashboardLinks;
        const now = ctx.now().getTime();
        const fill =
          storeSlug === null &&
          hasSlug &&
          links?.needsStoreSlug === true &&
          now - (slugAttempts.get(connection.id) ?? -Infinity) >= slugRetryMs;
        if (fill) slugAttempts.set(connection.id, now);
        const target: DashboardTarget = {
          mode: connection.mode,
          storeSlug: fill ? await fillStoreSlug(ctx, connection) : storeSlug,
          brandDomain,
        };
        return [connection.id, { links, target }] as const;
      }),
    ),
  );
  return (record, connectionId, id) => {
    const found = targets.get(connectionId);
    const link = found?.links?.[record];
    return id === null || !found || !link ? null : link(found.target, id);
  };
}
