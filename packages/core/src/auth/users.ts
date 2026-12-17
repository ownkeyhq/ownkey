import { and, eq } from "drizzle-orm";
import { sellerUsers, users } from "../db/schema";
import { sendLoginLink } from "../emails/service";
import type { Auth, OpContext } from "../ops/context";
import {
  claimSignInCode,
  findSession,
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
  ctx: Pick<OpContext, "d1" | "db" | "now">,
  token: string | null,
): Promise<{ auth: Auth; email: string; role: string; sessionCreatedAt: string } | null> {
  const session = await findSession(ctx.d1, token, ["user"], ctx.now());
  if (session === null) return null;
  const [row] = await ctx.db
    .select({ role: sellerUsers.role, email: users.email })
    .from(sellerUsers)
    .innerJoin(users, eq(users.id, sellerUsers.userId))
    .where(
      and(eq(sellerUsers.sellerId, session.sellerId), eq(sellerUsers.userId, session.subjectId)),
    )
    .limit(1);
  if (!row || (row.role !== "owner" && row.role !== "admin" && row.role !== "support")) {
    return null;
  }
  return {
    auth: {
      sellerId: session.sellerId,
      scope: row.role === "support" ? "read" : "admin",
      apiKeyId: `user:${session.subjectId}`,
    },
    email: row.email,
    role: row.role,
    sessionCreatedAt: session.createdAt,
  };
}
