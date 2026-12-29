import { eq } from "drizzle-orm";
import { sellerUsers, users } from "../db/schema";
import { sendLoginLink } from "../emails/service";
import { sha256Hex } from "../encoding";
import type { Auth, OpContext } from "../ops/context";
import {
  claimSignInCode,
  findUserSession,
  issueSession,
  signInCodeMs,
  userSessionMs,
} from "./sessions";

export async function sendUserSignIn(ctx: OpContext, email: string): Promise<void> {
  const rows = await ctx.db
    .select({ userId: users.id, sellerId: sellerUsers.sellerId, email: users.email })
    .from(users)
    .innerJoin(sellerUsers, eq(sellerUsers.userId, users.id))
    .where(eq(users.email, email.trim().toLowerCase()))
    .orderBy(sellerUsers.createdAt)
    .limit(5);
  // One seller's failed or slow link must not hold back the others.
  const links = rows.map(async (row) => {
    const { token } = await issueSession(
      ctx.d1,
      "signin_code",
      row.sellerId,
      row.userId,
      signInCodeMs,
      ctx.now(),
    );
    await sendLoginLink(
      ctx,
      {
        sellerId: row.sellerId,
        customerId: null,
        brandId: null,
        to: row.email,
        link: `${ctx.appOrigin}/#ownkey_code=${token}`,
      },
      true,
    );
  });
  const failed = (await Promise.allSettled(links)).filter((link) => link.status === "rejected");
  for (const { reason } of failed) ctx.reportLinkFailure?.(reason, "prepare");
  if (failed[0]) throw failed[0].reason;
}

/** The account an unused sign-in or signup code opens. */
export async function accountOfCode(
  d1: D1Database,
  code: string,
  signingUp: boolean,
  now: Date,
): Promise<{ email: string; seller_name: string } | null> {
  return d1
    .prepare(
      signingUp
        ? `SELECT email, seller_name FROM seller_signup_links
           WHERE hash = ? AND used_at IS NULL AND expires_at > ?
             AND NOT EXISTS (SELECT 1 FROM users WHERE users.email = lower(trim(seller_signup_links.email)))`
        : `SELECT u.email, s.name AS seller_name FROM sessions c
             JOIN users u ON u.id = c.subject_id JOIN sellers s ON s.id = c.seller_id
           WHERE c.hash = ? AND c.kind = 'signin_code' AND c.used_at IS NULL AND c.expires_at > ?`,
    )
    .bind(await sha256Hex(code), now.toISOString())
    .first();
}

export async function exchangeUserCode(ctx: OpContext, code: string) {
  const claimed = await claimSignInCode(ctx.d1, code, "usr_", ctx.now());
  if (claimed === null) return null;
  return issueSession(
    ctx.d1,
    "user",
    claimed.sellerId,
    claimed.subjectId,
    userSessionMs,
    ctx.now(),
  );
}

export async function userAuth(
  ctx: Pick<OpContext, "d1" | "now">,
  token: string | null,
): Promise<{
  auth: Auth;
  email: string;
  role: string;
  sellerName: string;
  sessionCreatedAt: string;
} | null> {
  const session = await findUserSession(ctx.d1, token, ctx.now());
  if (
    session === null ||
    (session.role !== "owner" && session.role !== "admin" && session.role !== "support")
  ) {
    return null;
  }
  return {
    auth: {
      sellerId: session.sellerId,
      scope: session.role === "support" ? "read" : "admin",
      apiKeyId: `user:${session.userId}`,
    },
    email: session.email,
    role: session.role,
    sellerName: session.sellerName,
    sessionCreatedAt: session.createdAt,
  };
}
