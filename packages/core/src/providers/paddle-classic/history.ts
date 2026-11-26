export async function hasHistoricalPaddleAdjustments(d1: D1Database): Promise<boolean> {
  return (
    (await d1
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .bind("historical_paddle_adjustments")
      .first()) !== null
  );
}

import { sql } from "drizzle-orm";
import { taxOrderRef } from "./refs";

export async function historicalPaddleOrderConflict(
  d1: D1Database,
  seller: string,
  connection: string,
  order: string,
  payment: string,
) {
  const taxConflict = sql`EXISTS (
    SELECT 1 FROM external_refs r WHERE r.seller_id = ${seller} AND r.kind = ${taxOrderRef}
      AND (
        (r.external_id = ${order} AND (r.connection_id <> ${connection} OR r.target_id IS NOT ${payment}))
        OR (r.target_id = ${payment} AND (r.connection_id <> ${connection} OR r.external_id <> ${order}))
      )
  )`;
  if (!(await hasHistoricalPaddleAdjustments(d1))) return taxConflict;
  return sql`(${taxConflict} OR EXISTS (SELECT 1 FROM historical_paddle_adjustments h WHERE h.seller_id = ${seller}
    AND (
      (h.external_order_id = ${order} AND (h.connection_id <> ${connection} OR h.payment_id <> ${payment}))
      OR (h.payment_id = ${payment} AND (h.connection_id <> ${connection} OR h.external_order_id <> ${order}))
    )))`;
}
