import { and, eq, isNull, sql } from "drizzle-orm";
import { apiKeys } from "../db/schema";
import { sha256Hex } from "../encoding";
import type { Auth, Db } from "../ops/context";
import { Refusal } from "../ops/registry";

const crockford = "0123456789abcdefghjkmnpqrstvwxyz";
const keyShape = /^ok_(live|test)_[0-9a-hjkmnp-tv-z]{32}$/;

export type KeyMode = "live" | "test";

export function keyModeFor(environment: string): KeyMode {
  return environment === "production" ? "live" : "test";
}

export function generateApiKey(mode: KeyMode): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let body = "";
  for (const byte of bytes) body += crockford[byte & 31];
  return `ok_${mode}_${body}`;
}

export function apiKeyPrefix(key: string): string {
  return key.slice(0, 12);
}

export function hashApiKey(key: string): Promise<string> {
  return sha256Hex(key);
}

export function bearerKey(header: string | undefined | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}

const lastUsedEveryMs = 60 * 60 * 1000;

export async function authenticate(
  db: Db,
  key: string | null,
  mode: KeyMode,
  now: Date,
): Promise<{ auth: Auth; touch: Promise<unknown> | null }> {
  if (key === null)
    throw new Refusal("missing_key", "Send a secret key as Authorization: Bearer", 401);
  const shape = keyShape.exec(key);
  if (!shape) throw new Refusal("invalid_key", "The secret key is not valid", 401);
  if (shape[1] !== mode) {
    throw new Refusal("wrong_key_mode", `This environment takes ok_${mode}_ keys`, 401);
  }
  const hash = await hashApiKey(key);
  const [row] = await db
    .select({
      id: apiKeys.id,
      sellerId: apiKeys.sellerId,
      scope: apiKeys.scope,
      lastUsedAt: apiKeys.lastUsedAt,
    })
    .from(apiKeys)
    .where(and(eq(apiKeys.hash, hash), isNull(apiKeys.revokedAt)))
    .limit(1);
  if (!row) throw new Refusal("invalid_key", "The secret key is not valid", 401);

  const cutoff = new Date(now.getTime() - lastUsedEveryMs).toISOString();
  const stale = row.lastUsedAt === null || row.lastUsedAt < cutoff;
  const at = now.toISOString();
  const touch = stale
    ? db
        .update(apiKeys)
        .set({ lastUsedAt: at, updatedAt: at })
        .where(
          and(
            eq(apiKeys.id, row.id),
            sql`(${apiKeys.lastUsedAt} IS NULL OR ${apiKeys.lastUsedAt} < ${cutoff})`,
          ),
        )
    : null;
  return { auth: { sellerId: row.sellerId, scope: row.scope, apiKeyId: row.id }, touch };
}
