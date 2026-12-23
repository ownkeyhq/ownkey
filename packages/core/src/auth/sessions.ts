import { sha256Hex } from "../encoding";
import { newId } from "../ids";

const crockford = "0123456789abcdefghjkmnpqrstvwxyz";

export const signInCodeMs = 60 * 60 * 1000;
export const embedTokenMs = 60 * 60 * 1000;
export const customerSessionMs = 12 * 60 * 60 * 1000;
export const userSessionMs = 7 * 24 * 60 * 60 * 1000;

export type SessionKind = "user" | "customer" | "embed" | "signin_code";

const prefixes: Record<SessionKind, string> = {
  signin_code: "okc_",
  customer: "oks_",
  embed: "oke_",
  user: "oku_",
};

const tokenShape = /^ok[csue]_[0-9a-hjkmnp-tv-z]{32}$/;

export function isSignInCode(code: string): boolean {
  return code.startsWith(prefixes.signin_code) && tokenShape.test(code);
}

export function sessionDigest(token: string, audience?: readonly string[]): Promise<string> {
  return sha256Hex(audience === undefined ? token : JSON.stringify([token, ...audience]));
}

export function newToken(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let body = "";
  for (const byte of bytes) body += crockford[byte & 31];
  return `${prefix}${body}`;
}

export interface Issued {
  token: string;
  expiresAt: string;
}

export async function prepareSession(
  kind: SessionKind,
  ttlMs: number,
  now: Date,
  audience?: readonly string[],
) {
  const token = newToken(prefixes[kind]);
  return {
    token,
    hash: await sessionDigest(token, audience),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
  };
}

export async function issueSession(
  d1: D1Database,
  kind: SessionKind,
  sellerId: string,
  subjectId: string,
  ttlMs: number,
  now: Date,
  audience?: readonly string[],
): Promise<Issued> {
  const { token, hash, expiresAt } = await prepareSession(kind, ttlMs, now, audience);
  await d1
    .prepare(
      "INSERT INTO sessions (id, seller_id, kind, subject_id, hash, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      newId("ses"),
      sellerId,
      kind,
      subjectId,
      hash,
      expiresAt,
      now.toISOString(),
      now.toISOString(),
    )
    .run();
  return { token, expiresAt };
}

export async function claimSignInCode(
  d1: D1Database,
  code: string,
  subjectPrefix: "cus_" | "usr_",
  now: Date,
): Promise<{ sellerId: string; subjectId: string } | null> {
  if (!isSignInCode(code)) return null;
  const at = now.toISOString();
  const row = await d1
    .prepare(
      `UPDATE sessions SET used_at = ?, updated_at = ?
       WHERE hash = ? AND kind = 'signin_code' AND used_at IS NULL AND expires_at > ?
         AND substr(subject_id, 1, 4) = ?
       RETURNING seller_id, subject_id`,
    )
    .bind(at, at, await sha256Hex(code), at, subjectPrefix)
    .first<{ seller_id: string; subject_id: string }>();
  return row ? { sellerId: row.seller_id, subjectId: row.subject_id } : null;
}

export interface SessionRow {
  sellerId: string;
  subjectId: string;
  kind: SessionKind;
  expiresAt: string;
  createdAt: string;
}

function sessionKindOf(token: string): SessionKind | undefined {
  if (!tokenShape.test(token)) return undefined;
  return (Object.entries(prefixes) as [SessionKind, string][]).find(([, p]) =>
    token.startsWith(p),
  )?.[0];
}

export interface UserSessionRow {
  sellerId: string;
  sellerName: string;
  userId: string;
  email: string;
  role: string;
  createdAt: string;
}

/** Every dashboard request starts here, so the session and its membership take one round trip. */
export async function findUserSession(
  d1: D1Database,
  token: string | null,
  now: Date,
): Promise<UserSessionRow | null> {
  if (token === null || sessionKindOf(token) !== "user") return null;
  return d1
    .prepare(
      `SELECT s.seller_id AS sellerId, sellers.name AS sellerName, s.subject_id AS userId,
         users.email AS email, su.role AS role, s.created_at AS createdAt
       FROM sessions s
       JOIN seller_users su ON su.seller_id = s.seller_id AND su.user_id = s.subject_id
       JOIN users ON users.id = su.user_id
       JOIN sellers ON sellers.id = s.seller_id
       WHERE s.hash = ? AND s.kind = 'user' AND s.expires_at > ? AND s.used_at IS NULL
       LIMIT 1`,
    )
    .bind(await sha256Hex(token), now.toISOString())
    .first<UserSessionRow>();
}

export async function findSession(
  d1: D1Database,
  token: string | null,
  kinds: SessionKind[],
  now: Date,
): Promise<SessionRow | null> {
  if (token === null) return null;
  const kind = sessionKindOf(token);
  if (kind === undefined || kind === "signin_code" || !kinds.includes(kind)) return null;
  const row = await d1
    .prepare(
      "SELECT seller_id, subject_id, kind, expires_at, created_at FROM sessions WHERE hash = ? AND kind = ? AND expires_at > ? AND used_at IS NULL",
    )
    .bind(await sha256Hex(token), kind, now.toISOString())
    .first<{
      seller_id: string;
      subject_id: string;
      kind: SessionKind;
      expires_at: string;
      created_at: string;
    }>();
  return row
    ? {
        sellerId: row.seller_id,
        subjectId: row.subject_id,
        kind: row.kind,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
      }
    : null;
}

export async function endSession(d1: D1Database, token: string, now: Date): Promise<void> {
  if (!tokenShape.test(token)) return;
  await d1
    .prepare("UPDATE sessions SET used_at = ?, updated_at = ? WHERE hash = ? AND used_at IS NULL")
    .bind(now.toISOString(), now.toISOString(), await sha256Hex(token))
    .run();
}
