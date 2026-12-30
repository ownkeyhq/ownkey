import { type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { trialLicenseMessage } from "../billing/trial-limits";
import { hasTable } from "../db/migrated";
import { sha256Hex } from "../encoding";
import { newId } from "../ids";
import { accessStateAt } from "../licenses/access";
import { statement } from "../licenses/ledger";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";

const failures = {
  invalid_catalog: "Choose a brand, product and license plan that belong together.",
  native_source:
    "Ownkey cannot rule out native billing for this order. Use payment events instead.",
  not_found: "No matching record is available to this connection.",
  not_renewable: "This license cannot be renewed through automation.",
  not_suspended: "Only an automation suspension can be lifted here.",
  stale_command: "A newer change already took effect. Check the event time.",
  trial_license_limit: trialLicenseMessage,
  reference_conflict: "This reference has already been used with different details.",
};

// Only the original suspension owns this disabled row. A seller taking over
// the block sets a reason without changing when the customer lost access.
export const automationSuspended = sql`(licenses.disabled_reason IS NULL AND EXISTS (
  SELECT 1 FROM automation_commands c WHERE c.seller_id = licenses.seller_id
    AND c.target_id = licenses.id AND c.action = 'suspend' AND c.created_at = licenses.disabled_at))`;

interface Command<T extends z.ZodType> {
  action: string;
  reference: string[];
  target: SQL | string;
  input: { occurred_at?: string } & Record<string, unknown>;
  now: string;
  refusal: SQL;
  writes: (won: SQL) => SQL[];
  response: SQL;
  output: T;
  onCommit?: () => void;
}

// Claim, mutate and snapshot in one D1 transaction. The random claim ID, unlike the
// stable reference, belongs only to this attempt. Even a concurrent retry can only
// read the winner's response, never the record as changed by a subsequent command.
export async function execute<T extends z.ZodType>(ctx: OpContext, command: Command<T>) {
  const {
    d1,
    auth: { sellerId },
  } = ctx;
  const { action, input, now, refusal, target } = command;
  const id = newId("acm");
  const [available, reference, hash] = await Promise.all([
    hasTable(d1, "automation_commands"),
    sha256Hex(JSON.stringify([sellerId, ...command.reference])),
    sha256Hex(
      JSON.stringify([
        sellerId,
        action,
        Object.keys(input)
          .sort()
          .map((k) => [k, input[k]]),
      ]),
    ),
  ]);
  if (!available) throw new Refusal("unavailable", "Automation is not available yet.", 503);
  const owned = sql`id = ${id} AND seller_id = ${sellerId}`;
  const won = sql`EXISTS (SELECT 1 FROM automation_commands WHERE ${owned})`;
  const batch = [
    sql`INSERT INTO automation_commands
      (id, seller_id, action, reference, target_id, occurred_at, input_hash, response, created_at, updated_at)
      SELECT ${id}, ${sellerId}, ${action}, ${reference}, ${target}, ${input.occurred_at ?? now},
        ${hash}, '{}', ${now}, ${now}
      WHERE (${refusal}) = '' ON CONFLICT (seller_id, reference) DO NOTHING`,
    ...command.writes(won),
    sql`UPDATE automation_commands SET response = (${command.response}) WHERE ${owned}`,
    sql`SELECT id, input_hash, response, CASE WHEN id IS NULL THEN (${refusal}) END AS error
      FROM (SELECT 1) LEFT JOIN automation_commands ON seller_id = ${sellerId} AND reference = ${reference}`,
  ];
  const results = await d1.batch<{
    id: string | null;
    input_hash: string;
    response: string;
    error: keyof typeof failures | null;
  }>(batch.map((query) => statement(d1, query)));
  const row = results.at(-1)?.results[0];
  if (!row) throw new Refusal("unavailable", "Retry with the same reference.", 503);
  if (row.error) {
    throw new Refusal(row.error, failures[row.error], row.error === "not_found" ? 404 : 409);
  }
  if (row.input_hash !== hash) {
    throw new Refusal("reference_conflict", failures.reference_conflict, 409);
  }
  if (row.id === id) command.onCommit?.();
  return command.output.parse(JSON.parse(row.response));
}

export function licenseSnapshot(sellerId: string, id: string, now: string) {
  return sql`SELECT json_object('id', licenses.id, 'brand_id', p.brand_id, 'product_id', p.id,
    'product_name', p.name, 'plan_id', pl.id, 'plan_name', pl.name, 'status', ${accessStateAt(now)},
    'paid_until', licenses.paid_until, 'activation_limit', licenses.activation_limit,
    'customer_id', licenses.customer_id)
    FROM licenses JOIN products p ON p.id = licenses.product_id AND p.seller_id = licenses.seller_id
    JOIN plans pl ON pl.id = licenses.plan_id AND pl.seller_id = licenses.seller_id
    WHERE licenses.seller_id = ${sellerId} AND licenses.id = ${id}`;
}
