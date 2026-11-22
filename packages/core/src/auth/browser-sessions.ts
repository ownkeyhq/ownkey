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
): Promise<string | null> {
  if (!isSignInCode(code)) return null;
  const at = now.toISOString();
  const token = newToken("okb_");
  const id = newId("ses");
  const [hash, codeHash, previousHash] = await Promise.all([
    browserHash(token, audience),
    sessionDigest(code, browserAudienceParts(audience)),
    browserHash(previousToken, audience),
  ]);
  const [inserted] = await d1.batch([
    d1
      .prepare(
        `INSERT INTO sessions (id, seller_id, kind, subject_id, hash, expires_at, created_at, updated_at)
         SELECT ?, seller_id, 'browser_customer', subject_id, ?, ?, ?, ? FROM sessions
         WHERE hash = ? AND seller_id = ? AND kind = 'signin_code' AND used_at IS NULL
           AND expires_at > ? AND substr(subject_id, 1, 4) = 'cus_'`,
      )
      .bind(id, hash, browserExpiry(now), at, at, codeHash, audience.sellerId, at),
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
  return inserted?.meta.changes === 1 ? token : null;
}

export async function touchBrowserSession(
  d1: D1Database,
  audience: BrowserAudience,
  token: string | null,
  now: Date,
): Promise<string | null> {
  const hash = await browserHash(token, audience);
  if (hash === null) return null;
  const at = now.toISOString();
  const row = await d1
    .prepare(
      `UPDATE sessions SET updated_at = max(updated_at, ?), expires_at = max(expires_at, ?)
       WHERE hash = ? AND seller_id = ? AND kind = 'browser_customer' AND used_at IS NULL
         AND expires_at > ?
       RETURNING subject_id`,
    )
    .bind(at, browserExpiry(now), hash, audience.sellerId, at)
    .first<{ subject_id: string }>();
  return row?.subject_id ?? null;
}

export async function revokeBrowserSession(
  d1: D1Database,
  audience: BrowserAudience,
  token: string | null,
  now: Date,
): Promise<void> {
  const hash = await browserHash(token, audience);
  if (hash === null) return;
  const at = now.toISOString();
  await d1
    .prepare(
      `UPDATE sessions SET used_at = max(updated_at, ?), updated_at = max(updated_at, ?)
       WHERE hash = ? AND seller_id = ? AND kind = 'browser_customer' AND used_at IS NULL`,
    )
    .bind(at, at, hash, audience.sellerId)
    .run();
}
