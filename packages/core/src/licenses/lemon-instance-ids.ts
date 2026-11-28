import { type SQL, sql } from "drizzle-orm";
import { statement } from "./ledger";

export async function lemonInstanceIdsAvailable(d1: D1Database): Promise<boolean> {
  return Boolean(
    await d1
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lemon_instance_ids'")
      .first(),
  );
}

export function recordLemonInstanceIds(d1: D1Database, selection: SQL) {
  return statement(
    d1,
    sql`INSERT INTO lemon_instance_ids (id, seller_id, license_id, instance_id, activation_id, release_id)
      ${selection}
      ON CONFLICT (license_id, instance_id) DO NOTHING`,
  );
}
