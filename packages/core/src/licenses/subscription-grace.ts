import { type SQL, sql } from "drizzle-orm";
import { statement } from "./ledger";

export async function graceSnapshotColumns(d1: D1Database) {
  const { results } = await d1.prepare("PRAGMA table_info(subscriptions)").all<{ name: string }>();
  const columns = new Set(results.map(({ name }) => name));
  if (!columns.has("grace_blocked")) return null;
  return {
    snapshot: columns.has("grace_snapshot_at"),
    invoiceFloor: columns.has("grace_invoice_floor_at"),
  };
}

export type GraceSnapshotColumns = Awaited<ReturnType<typeof graceSnapshotColumns>>;

export function graceInvoiceFloor(columns: GraceSnapshotColumns | undefined) {
  return columns?.invoiceFloor
    ? sql`, grace_invoice_floor_at = coalesce(grace_invoice_floor_at, provider_updated_at, '0000-01-01T00:00:00.000Z')`
    : sql``;
}

export function graceSnapshotWrite(
  s: {
    d1: D1Database;
    connectionId: string;
    sellerId: string;
    graceColumns?: GraceSnapshotColumns;
    acceptStoredTimestamp?: boolean;
  },
  subscriptionId: string,
  at: string,
  blocked: boolean,
  onlyIf: SQL = sql`1`,
) {
  if (!s.graceColumns) return { before: [], columns: sql``, values: sql`` };
  const withTimestamp = s.graceColumns.snapshot;
  const snapshot = withTimestamp ? sql`, grace_snapshot_at = ${at}` : sql``;
  // Invoice events can move provider_updated_at without supplying a subscription snapshot.
  const floor = s.graceColumns.invoiceFloor
    ? sql`coalesce(grace_invoice_floor_at, provider_updated_at)`
    : sql`provider_updated_at`;
  const afterFloor =
    s.acceptStoredTimestamp === false ? sql`${floor} < ${at}` : sql`${floor} <= ${at}`;
  const newer = withTimestamp
    ? sql`grace_snapshot_at < ${at} OR (
        grace_snapshot_at IS NULL AND (${floor} IS NULL OR ${afterFloor})
      )`
    : sql`${floor} IS NULL OR ${afterFloor}`;
  return {
    columns: withTimestamp ? sql`, grace_blocked, grace_snapshot_at` : sql`, grace_blocked`,
    values: withTimestamp ? sql`, ${blocked ? 1 : 0}, ${at}` : sql`, ${blocked ? 1 : 0}`,
    before: [
      statement(
        s.d1,
        sql`UPDATE subscriptions SET grace_blocked = ${blocked ? 1 : 0} ${snapshot}
        WHERE connection_id = ${s.connectionId} AND seller_id = ${s.sellerId}
          AND external_subscription_id = ${subscriptionId} AND (${onlyIf})
          AND (${newer})`,
      ),
    ],
  };
}
