import { newId } from "../ids";
import { isSignInCode, newToken, sessionDigest } from "./sessions";

export const browserSessionSeconds = 30 * 24 * 60 * 60;
const browserToken = /^okb_[0-9a-hjkmnp-tv-z]{32}$/;

export interface BrowserAudience {
  sellerId: string;
  brandId: string;
  origin: string;
  apiOrigin: string;
}

export function browserAudienceParts(audience: BrowserAudience): readonly string[] {
  return [audience.sellerId, audience.brandId, audience.origin, audience.apiOrigin];
}

function browserExpiry(now: Date): string {
  return new Date(now.getTime() + browserSessionSeconds * 1000).toISOString();
}

function browserHash(token: string | null, audience: BrowserAudience): Promise<string | null> {
  return token !== null && browserToken.test(token)
    ? sessionDigest(token, browserAudienceParts(audience))
    : Promise.resolve(null);
}

export async function exchangeBrowserCode(
  d1: D1Database,
  audience: BrowserAudience,
  code: string,
  previousToken: string | null,
  now: Date,
  requirePendingCode: boolean,
): Promise<{ token: string; id: string } | null> {
  if (!isSignInCode(code)) return null;
  const at = now.toISOString();
  const codeHash = await sessionDigest(code, browserAudienceParts(audience));
  const pendingCode = `hash = ? AND seller_id = ? AND kind = 'signin_code' AND used_at IS NULL
    AND expires_at > ? AND substr(subject_id, 1, 4) = 'cus_'`;
  const codeParams = [codeHash, audience.sellerId, at];
  if (requirePendingCode) {
    const pending = await d1
      .prepare(`SELECT 1 FROM sessions WHERE ${pendingCode}`)
      .bind(...codeParams)
      .first();
    if (pending === null) return null;
  }
  const token = newToken("okb_");
  const id = newId("ses");
  const [hash, previousHash] = await Promise.all([
    browserHash(token, audience),
    browserHash(previousToken, audience),
  ]);
  const [inserted] = await d1.batch([
    d1
      .prepare(
        `INSERT INTO sessions (id, seller_id, kind, subject_id, hash, expires_at, created_at, updated_at)
         SELECT ?, seller_id, 'browser_customer', subject_id, ?, ?, ?, ? FROM sessions
         WHERE ${pendingCode}`,
      )
      .bind(id, hash, browserExpiry(now), at, at, ...codeParams),
    d1
      .prepare(
        `UPDATE sessions SET used_at = ?, updated_at = ?
         WHERE hash = ? AND EXISTS (SELECT 1 FROM sessions WHERE id = ?)`,
      )
      .bind(at, at, codeHash, id),
    d1
      .prepare(
        `UPDATE sessions SET used_at = max(updated_at, ?), updated_at = max(updated_at, ?)
         WHERE hash = ? AND seller_id = ? AND kind = 'browser_customer' AND used_at IS NULL
           AND EXISTS (SELECT 1 FROM sessions WHERE id = ?)`,
      )
      .bind(at, at, previousHash, audience.sellerId, id),
  ]);
  return inserted?.meta.changes === 1 ? { token, id } : null;
}

export async function touchBrowserSession(
  d1: D1Database,
  audience: BrowserAudience,
  token: string | null,
  now: Date,
): Promise<{ id: string; subject_id: string } | null> {
  const hash = await browserHash(token, audience);
  if (hash === null) return null;
  const at = now.toISOString();
  return d1
    .prepare(
      `UPDATE sessions SET updated_at = max(updated_at, ?), expires_at = max(expires_at, ?)
       WHERE hash = ? AND seller_id = ? AND kind = 'browser_customer' AND used_at IS NULL
         AND expires_at > ?
       RETURNING id, subject_id`,
    )
    .bind(at, browserExpiry(now), hash, audience.sellerId, at)
    .first<{ id: string; subject_id: string }>();
}

export async function revokeBrowserSession(
  d1: D1Database,
  audience: BrowserAudience,
  token: string | null,
  expectedId: string,
  now: Date,
): Promise<boolean> {
  const hash = await browserHash(token, audience);
  if (hash === null) return true;
  const at = now.toISOString();
  const row = await d1
    .prepare(
      `UPDATE sessions SET used_at = coalesce(used_at, max(updated_at, ?)),
          updated_at = CASE WHEN used_at IS NULL THEN max(updated_at, ?) ELSE updated_at END
       WHERE id = ? AND hash = ? AND seller_id = ? AND kind = 'browser_customer'
       RETURNING id`,
    )
    .bind(at, at, expectedId, hash, audience.sellerId)
    .first<{ id: string }>();
  return row !== null;
}
