import { sql } from "drizzle-orm";

export async function hasGraceBlockedColumn(d1: D1Database) {
  const { results } = await d1.prepare("PRAGMA table_info(subscriptions)").all<{ name: string }>();
  return results.some((column) => column.name === "grace_blocked");
}

export function subscriptionGraceFields(hasColumn: boolean, blocked: boolean) {
  return hasColumn
    ? {
        column: sql`, grace_blocked`,
        insert: sql`, ${blocked ? 1 : 0}`,
        update: sql`, grace_blocked = excluded.grace_blocked`,
      }
    : { column: sql``, insert: sql``, update: sql`` };
}
