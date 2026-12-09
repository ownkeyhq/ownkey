import { and, eq, getTableColumns, getTableName, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  activations,
  brands,
  checkoutOffers,
  checkouts,
  connections,
  customerAccounts,
  customers,
  emails,
  externalRefs,
  historicalPaddleAdjustments,
  importRuns,
  lemonInstanceIds,
  licensePeriods,
  matchQueue,
  migratedLicenseTable,
  payments,
  planGrants,
  plans,
  products,
  providerEvents,
  providerPrices,
  refunds,
  releaseAssets,
  releases,
  sellers,
  sellerUsers,
  sitePatterns,
  subscriptions,
  usageDaily,
  webhookDeliveries,
  webhookEndpoints,
} from "../db/schema";
import type { Db, OpContext } from "../ops/context";

type Row = Record<string, unknown>;
type Projection = {
  name: string;
  fields: Record<string, SQLiteColumn>;
  pages(db: Db, sellerId: string): AsyncIterable<Row[]>;
};

const pageSize = 500;
const licenses = migratedLicenseTable();

function portableUrl(value: unknown) {
  if (typeof value !== "string" || /[?#]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? value : null;
  } catch {
    return null;
  }
}

function activationSite(value: unknown) {
  if (typeof value !== "string" || /[?#]/.test(value) || value.includes("://")) return null;
  return value.split("/", 1)[0]?.includes("@") ? null : value;
}

function projection<Table extends SQLiteTable>(
  table: Table,
  sellerColumn: SQLiteColumn,
  columns: readonly (keyof Table["_"]["columns"])[],
  transform?: (row: Row) => Row,
): Projection {
  const available: Record<string, SQLiteColumn> = getTableColumns(table);
  const fields: Record<string, SQLiteColumn> = {};
  for (const key of ["id", ...columns, "createdAt", "updatedAt"]) {
    const column = available[String(key)];
    if (!column) throw new Error(`Unknown export column: ${String(key)}`);
    fields[column.name] = column;
  }

  return {
    name: getTableName(table),
    fields,
    async *pages(db, sellerId) {
      // Keep SQLite's 64-bit cursor in text and avoid offset scans over large histories.
      const rowid = sql`${table}.rowid`;
      let after: string | undefined;
      for (;;) {
        const batch = await db
          .select({ row: fields, cursor: sql<string>`cast(${rowid} as text)`.as("export_cursor") })
          .from(table)
          .where(
            and(
              eq(sellerColumn, sellerId),
              after === undefined ? undefined : sql`${rowid} > cast(${after} as integer)`,
            ),
          )
          .orderBy(rowid)
          .limit(pageSize)
          .all();
        const last = batch.at(-1);
        if (!last) return;
        yield batch.map(({ row }) => (transform ? transform(row) : row));
        if (batch.length < pageSize) return;
        after = last.cursor;
      }
    },
  };
}

function owned<Table extends SQLiteTable & { sellerId: SQLiteColumn }>(
  table: Table,
  columns: readonly (keyof Table["_"]["columns"])[],
  transform?: (row: Row) => Row,
) {
  return projection(table, table.sellerId, columns, transform);
}

// An allowlist makes database schema growth independent of what leaves Ownkey.
export const sellerExportTables = [
  projection(sellers, sellers.id, ["name", "plan", "trialEndsAt"]),
  owned(sellerUsers, [
    "userId",
    "role",
    "notifySales",
    "notifyRenewals",
    "notifyRefunds",
    "notifySubscriptions",
  ]),
  owned(
    brands,
    [
      "slug",
      "name",
      "domain",
      "accountUrl",
      "fromEmail",
      "fromName",
      "logoUrl",
      "colors",
      "embedOrigins",
      "checkoutConnectionId",
    ],
    (row) => ({
      ...row,
      account_url: portableUrl(row.account_url ?? null),
      logo_url: portableUrl(row.logo_url ?? null),
    }),
  ),
  owned(connections, [
    "brandId",
    "provider",
    "mode",
    "state",
    "closesAt",
    "externalStoreId",
    "externalStoreSlug",
    "taxBehavior",
  ]),
  owned(
    products,
    [
      "brandId",
      "slug",
      "name",
      "keyPrefix",
      "keyVisible",
      "logoUrl",
      "installInstructions",
      "activateInstructions",
    ],
    (row) => ({ ...row, logo_url: portableUrl(row.logo_url ?? null) }),
  ),
  owned(plans, [
    "productId",
    "name",
    "kind",
    "activationLimit",
    "freeSites",
    "interval",
    "intervalCount",
    "downloads",
    "supportInterval",
    "supportIntervalCount",
    "priceAmount",
    "renewalAmount",
    "currency",
  ]),
  owned(planGrants, ["planId", "productId"]),
  owned(providerPrices, [
    "connectionId",
    "planId",
    "kind",
    "amount",
    "currency",
    "interval",
    "intervalCount",
    "externalProductId",
    "externalPriceId",
  ]),
  owned(customers, ["email", "name", "country"]),
  owned(customerAccounts, ["customerId", "connectionId", "externalCustomerId"]),
  owned(licenses, [
    "key",
    "productId",
    "planId",
    "customerId",
    "disabledAt",
    "disabledReason",
    "paidUntil",
    "supportUntil",
    "activationLimit",
    "externalLimit",
    "freeSites",
    "siteExemption",
    "lockedRenewalAmount",
    "lockedRenewalCurrency",
    "source",
    "externalLicenseId",
    "externalOrderId",
    "enabledAt",
    "remindersOptedOutAt",
  ]),
  owned(subscriptions, [
    "licenseId",
    "connectionId",
    "externalSubscriptionId",
    "migratedFromId",
    "status",
    "cancelAtPeriodEnd",
    "amount",
    "currency",
    "currentPeriodEnd",
    "providerUpdatedAt",
    "externalOrderId",
  ]),
  owned(checkouts, [
    "brandId",
    "connectionId",
    "customerId",
    "licenseId",
    "planId",
    "kind",
    "amount",
    "currency",
    "status",
    "expiresAt",
  ]),
  owned(checkoutOffers, ["offers"]),
  owned(payments, [
    "customerId",
    "licenseId",
    "connectionId",
    "checkoutId",
    "externalPaymentId",
    "externalSubscriptionId",
    "externalOrderId",
    "kind",
    "amount",
    "currency",
    "taxAmount",
    "feeAmount",
    "netAmount",
    "taxBehavior",
    "paidAt",
    "importedAt",
  ]),
  owned(refunds, [
    "paymentId",
    "connectionId",
    "externalRefundId",
    "kind",
    "amount",
    "currency",
    "taxAmount",
    "feeAmount",
    "netAmount",
    "taxBehavior",
    "refundedAt",
  ]),
  owned(historicalPaddleAdjustments, [
    "paymentId",
    "connectionId",
    "externalRefundId",
    "externalOrderId",
    "kind",
    "amount",
    "currency",
    "taxAmount",
    "refundedAt",
  ]),
  owned(licensePeriods, [
    "licenseId",
    "paymentId",
    "startsAt",
    "endsAt",
    "interval",
    "intervalCount",
    "voidedAt",
    "eddObservedAt",
    "eddPaymentCoveredThrough",
  ]),
  owned(
    activations,
    [
      "licenseId",
      "productId",
      "instanceId",
      "siteUrlNormalized",
      "kind",
      "reportedEnvironment",
      "firstSeenAt",
      "lastSeenAt",
      "deactivatedAt",
    ],
    (row) => ({
      ...row,
      site_url_normalized:
        row.kind === "machine" ? null : activationSite(row.site_url_normalized ?? null),
    }),
  ),
  owned(lemonInstanceIds, ["licenseId", "instanceId", "activationId", "releaseId"]),
  owned(releases, ["productId", "version", "channel", "notes", "releasedAt", "yankedAt"]),
  owned(releaseAssets, [
    "releaseId",
    "filename",
    "sha256",
    "size",
    "planIds",
    "replaces",
    "platform",
    "arch",
  ]),
  owned(sitePatterns, ["pattern", "kind"]),
  owned(matchQueue, [
    "connectionId",
    "externalSubscriptionId",
    "reason",
    "candidates",
    "resolvedLicenseId",
    "resolvedAt",
  ]),
  owned(providerEvents, [
    "connectionId",
    "externalEventId",
    "type",
    "status",
    "attempts",
    "receivedAt",
    "processedAt",
  ]),
  owned(emails, ["customerId", "brandId", "licenseId", "template", "status", "sentAt", "attempts"]),
  owned(webhookEndpoints, ["events"]),
  owned(webhookDeliveries, ["endpointId", "event", "status", "attempts", "nextAttemptAt"]),
  owned(usageDaily, ["date", "validLicenses"]),
  owned(importRuns, [
    "connectionId",
    "source",
    "part",
    "status",
    "counts",
    "startedAt",
    "finishedAt",
  ]),
  owned(externalRefs, ["connectionId", "kind", "externalId", "targetId"]),
];

export async function* sellerDataTables({ db, auth }: Pick<OpContext, "db" | "auth">) {
  for (const { name, fields, pages } of sellerExportTables) {
    yield { name, columns: Object.keys(fields), pages: pages(db, auth.sellerId) };
  }
}
