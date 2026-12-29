import { open, seal } from "../crypto/secretbox";
import { sendMail } from "../emails/send";
import type { MailMessage } from "../emails/service";
import { loginLink } from "../emails/templates";
import { sha256Hex } from "../encoding";
import { newId } from "../ids";
import type { OpContext } from "../ops/context";
import { type Issued, newToken, prepareSession, userSessionMs } from "./sessions";

const signupCode = /^okr_[0-9a-hjkmnp-tv-z]{32}$/;
const signupCodeMs = 15 * 60 * 1000;
const trialMs = 14 * 24 * 60 * 60 * 1000;
const staleDeliveryMs = 5 * 60 * 1000;

export type SignupContext = Pick<
  OpContext,
  "auth" | "d1" | "now" | "waitUntil" | "clientIp" | "appOrigin" | "mailQueue" | "reportLinkFailure"
> & {
  linkKey: string;
  rateLimit: (bucket: "ip" | "signup-ip" | "signup-email", key: string) => Promise<boolean>;
  verifySignup: (email: string) => Promise<void>;
};

export async function sendSignupLink(
  ctx: SignupContext,
  email: string,
  sellerName: string,
): Promise<void> {
  if (ctx.mailQueue === null) throw new Error("no outgoing email queue");
  const id = newId("sgn");
  const code = newToken("okr_");
  const now = ctx.now();
  const at = now.toISOString();
  const sealedLink = await seal(ctx.linkKey, code, id);
  const inserted = await ctx.d1
    .prepare(
      `INSERT INTO seller_signup_links (id, email, seller_name, hash, expires_at, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = ?)`,
    )
    .bind(
      id,
      email,
      sellerName,
      await sha256Hex(code),
      new Date(+now + signupCodeMs).toISOString(),
      at,
      at,
      email,
    )
    .run();
  if (inserted.meta.changes === 0) return;
  try {
    await ctx.mailQueue.send({ signupId: id, sealedLink });
  } catch (error) {
    ctx.reportLinkFailure?.(error, "enqueue");
    await ctx.d1.prepare("DELETE FROM seller_signup_links WHERE id = ?").bind(id).run();
    throw error;
  }
}

export async function exchangeSignupCode(
  ctx: Pick<SignupContext, "d1" | "now">,
  code: string,
): Promise<Issued | null> {
  if (!signupCode.test(code)) return null;
  const { d1 } = ctx;
  const now = ctx.now();
  const at = now.toISOString();
  const userId = newId("usr");
  const sellerId = newId("sel");
  const memberId = newId("sus");
  const hash = await sha256Hex(code);
  const session = await prepareSession("user", userSessionMs, now);
  const results = await d1.batch([
    d1
      .prepare(
        `INSERT INTO users (id, email, created_at, updated_at)
       SELECT ?, lower(trim(email)), ?, ? FROM seller_signup_links
       WHERE hash = ? AND used_at IS NULL AND expires_at > ?
       ON CONFLICT (email) DO NOTHING`,
      )
      .bind(userId, at, at, hash, at),
    d1
      .prepare(
        `INSERT INTO sellers (id, name, trial_ends_at, created_at, updated_at)
       SELECT ?, seller_name, ?, ?, ? FROM seller_signup_links
       WHERE hash = ? AND EXISTS (SELECT 1 FROM users WHERE id = ?)`,
      )
      .bind(sellerId, new Date(+now + trialMs).toISOString(), at, at, hash, userId),
    d1
      .prepare(
        `INSERT INTO seller_users (id, seller_id, user_id, role, created_at, updated_at)
       SELECT ?, id, ?, 'owner', ?, ? FROM sellers WHERE id = ?`,
      )
      .bind(memberId, userId, at, at, sellerId),
    d1
      .prepare(
        `INSERT INTO sessions (id, seller_id, kind, subject_id, hash, expires_at, created_at, updated_at)
       SELECT ?, seller_id, 'user', user_id, ?, ?, ?, ? FROM seller_users WHERE id = ?`,
      )
      .bind(newId("ses"), session.hash, session.expiresAt, at, at, memberId),
    d1
      .prepare(
        `UPDATE seller_signup_links SET used_at = ?, updated_at = ?
       WHERE hash = ? AND EXISTS (SELECT 1 FROM seller_users WHERE id = ?)`,
      )
      .bind(at, at, hash, memberId),
  ]);
  return results[0]?.meta.changes === 1
    ? { token: session.token, expiresAt: session.expiresAt }
    : null;
}

export async function deliverSignupLink(
  ctx: Pick<SignupContext, "d1" | "now" | "appOrigin" | "linkKey"> &
    Pick<OpContext, "mailer" | "emailFrom" | "reserveEmail">,
  message: Extract<MailMessage, { signupId: string }>,
): Promise<void> {
  const now = ctx.now();
  const at = now.toISOString();
  const row = await ctx.d1
    .prepare(
      `UPDATE seller_signup_links SET sending_at = ?, updated_at = ?
       WHERE id = ? AND expires_at > ? AND used_at IS NULL AND sent_at IS NULL
         AND (sending_at IS NULL OR sending_at < ?)
         AND NOT EXISTS (SELECT 1 FROM users WHERE users.email = seller_signup_links.email)
       RETURNING email`,
    )
    .bind(at, at, message.signupId, at, new Date(+now - staleDeliveryMs).toISOString())
    .first<{ email: string }>();
  if (row === null) {
    const held = await ctx.d1
      .prepare(
        `SELECT 1 FROM seller_signup_links
         WHERE id = ? AND expires_at > ? AND used_at IS NULL AND sent_at IS NULL AND sending_at IS NOT NULL`,
      )
      .bind(message.signupId, at)
      .first();
    if (held) throw new Error("another delivery holds this signup link");
    return;
  }
  try {
    if (ctx.mailer === null || ctx.emailFrom === null)
      throw new Error("email sending is not set up");
    const code = await open(ctx.linkKey, message.sealedLink, message.signupId);
    const link = `${ctx.appOrigin}/signup/confirm#ownkey_code=${code}`;
    const rendered = loginLink({
      brandName: "Ownkey",
      recipient: row.email,
      accountUrl: ctx.appOrigin,
      link,
      kind: "signup",
    });
    const sent = await sendMail(ctx.mailer, ctx.reserveEmail("signup"), {
      from: { email: ctx.emailFrom, name: "Ownkey" },
      to: row.email,
      ...rendered,
    });
    if (!sent) throw new Error("email capacity unavailable");
  } catch (error) {
    await ctx.d1
      .prepare("UPDATE seller_signup_links SET sending_at = NULL WHERE id = ? AND sending_at = ?")
      .bind(message.signupId, at)
      .run();
    throw error;
  }
  await ctx.d1
    .prepare(
      "UPDATE seller_signup_links SET sent_at = ?, sending_at = NULL, updated_at = ? WHERE id = ? AND sending_at = ?",
    )
    .bind(at, at, message.signupId, at)
    .run();
}

export async function pruneSignupLinks(d1: D1Database, now: Date): Promise<void> {
  const table = await d1
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'seller_signup_links'")
    .first();
  if (table === null) return;
  await d1
    .prepare("DELETE FROM seller_signup_links WHERE expires_at <= ?")
    .bind(now.toISOString())
    .run();
}
