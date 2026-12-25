import { and, eq, getTableColumns, getTableName, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  brands,
  checkoutOffers,
  checkouts,
  connections,
  customerAccounts,
  customers,
  emailDeliveries,
  emails,
  externalRefs,
  historicalPaddleAdjustments,
  importRuns,
  lemonInstanceIds,
  licensePeriods,
  matchQueue,
  migratedActivationTable,
  migratedLicenseTable,
  migratedPaymentTable,
  migratedSubscriptionTable,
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
  usageDaily,
  webhookDeliveries,
  webhookEndpoints,
} from "../db/schema";
import { latestDeliveryId, missingDeliveryTable } from "../emails/delivery";
import { missingOffSpans } from "../licenses/off-spans";
import { missingSalesOnly } from "../licenses/sales-only";
import type { Db, OpContext } from "../ops/context";

type Row = Record<string, unknown>;
type Fields = Record<string, SQLiteColumn | SQL.Aliased>;
type Projection = {
  name: string;
  fields: Fields;
  pages(db: Db, sellerId: string): AsyncIterable<Row[]>;
};

type ProjectionOptions = {
  sortBy?: SQLiteColumn;
  tieBy?: SQLiteColumn;
  transform?: (row: Row) => Row;
  computed?: Fields;
};

const pageSize = 500;
const licenses = migratedLicenseTable();
const activations = migratedActivationTable();
const payments = migratedPaymentTable();
const subscriptions = migratedSubscriptionTable();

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

function latestDelivery(column: SQLiteColumn) {
  const name = sql.identifier(column.name);
  return sql`(SELECT latest.${name} FROM email_deliveries latest
    WHERE latest.id = ${latestDeliveryId})`.as(column.name);
}

/** Names the table, because SQLite reads a missing column that is only quoted as a string. */
function migrated(table: SQLiteTable, column: SQLiteColumn) {
  return sql`${table}.${sql.identifier(column.name)}`.mapWith(column).as(column.name);
}

function withoutValues(fields: Fields = {}): Fields {
  return Object.fromEntries(Object.keys(fields).map((name) => [name, sql`NULL`.as(name)]));
}

function projection<Table extends SQLiteTable>(
  table: Table,
  sellerColumn: SQLiteColumn,
  columns: readonly (keyof Table["_"]["columns"])[],
  { sortBy, tieBy, transform, computed }: ProjectionOptions = {},
): Projection {
  const available: Record<string, SQLiteColumn> = getTableColumns(table);
  const fields: Fields = {};
  for (const key of ["id", ...columns, "createdAt", "updatedAt"]) {
    const column = available[String(key)];
    if (!column) throw new Error(`Unknown export column: ${String(key)}`);
    fields[column.name] = column;
  }
  Object.assign(fields, computed);

  return {
    name: getTableName(table),
    fields,
    async *pages(db, sellerId) {
      // Existing seller indexes let large exports seek to the next page without sorting prior rows.
      const tie = tieBy ?? sql`${table}.rowid`;
      const sort = sortBy ?? sql`null`;
      let selected = fields;
      let after: { key: string; value: string | null } | undefined;
      for (;;) {
        const afterKey = after && (tieBy ? after.key : sql`cast(${after.key} as integer)`);
        const read = () =>
          db
            .select({
              row: selected,
              key: sql<string>`cast(${tie} as text)`.as("export_key"),
              value: sql<string | null>`${sort}`.as("export_value"),
            })
            .from(table)
            .where(
              and(
                eq(sellerColumn, sellerId),
                after &&
                  (sortBy
                    ? sql`(${sort}, ${tie}) > (${after.value}, ${afterKey})`
                    : sql`${tie} > ${afterKey}`),
              ),
            )
            .orderBy(...(sortBy ? [sort, tie] : [tie]))
            .limit(pageSize)
            .all();
        const batch = await read().catch((error) => {
          // This release also runs before the migration that adds the table or column.
          if (!missingDeliveryTable(error) && !missingOffSpans(error) && !missingSalesOnly(error))
            throw error;
          selected = { ...fields, ...withoutValues(computed) };
          return read();
        });
        const last = batch.at(-1);
        if (!last) return;
        yield batch.map(({ row }) => (transform ? transform(row) : row));
        if (batch.length < pageSize) return;
        after = { key: last.key, value: last.value };
      }
    },
  };
}

function owned<Table extends SQLiteTable & { sellerId: SQLiteColumn }>(
  table: Table,
  columns: readonly (keyof Table["_"]["columns"])[],
  options?: ProjectionOptions,
) {
  return projection(table, table.sellerId, columns, options);
}

// An allowlist makes database schema growth independent of what leaves Ownkey.
const sellerExportTables = [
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
    {
      sortBy: brands.slug,
      transform: (row) => ({
        ...row,
        account_url: portableUrl(row.account_url),
        logo_url: portableUrl(row.logo_url),
      }),
    },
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
    {
      sortBy: products.slug,
      computed: { sales_only: migrated(products, products.salesOnly) },
      transform: (row) => ({ ...row, logo_url: portableUrl(row.logo_url) }),
    },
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
  owned(customers, ["email", "name", "country"], { sortBy: customers.email }),
  owned(customerAccounts, ["customerId", "connectionId", "externalCustomerId"]),
  owned(
    licenses,
    [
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
    ],
    {
      sortBy: licenses.keyNormalized,
      computed: { disabled_spans: migrated(licenses, licenses.disabledSpans) },
    },
  ),
  owned(
    subscriptions,
    [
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
    ],
    { computed: { plan_id: migrated(subscriptions, subscriptions.planId) } },
  ),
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
  owned(
    payments,
    [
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
    ],
    {
      sortBy: payments.paidAt,
      tieBy: payments.id,
      computed: { plan_id: migrated(payments, payments.planId) },
    },
  ),
  owned(
    refunds,
    [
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
    ],
    { sortBy: refunds.refundedAt },
  ),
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
    {
      computed: { inactive_spans: migrated(activations, activations.inactiveSpans) },
      transform: (row) => ({
        ...row,
        site_url_normalized:
          row.kind === "machine" ? null : activationSite(row.site_url_normalized),
      }),
    },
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
  owned(
    emails,
    ["customerId", "brandId", "licenseId", "template", "status", "sentAt", "attempts"],
    {
      computed: {
        delivery_status: latestDelivery(emailDeliveries.status),
        delivered_at: latestDelivery(emailDeliveries.deliveredAt),
      },
    },
  ),
  owned(webhookEndpoints, ["events"]),
  owned(webhookDeliveries, ["endpointId", "event", "status", "attempts", "nextAttemptAt"]),
  owned(usageDaily, ["date", "validLicenses"], { sortBy: usageDaily.date }),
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
