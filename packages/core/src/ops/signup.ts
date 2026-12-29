import { z } from "zod";
import { exchangeSignupCode, type SignupContext, sendSignupLink } from "../auth/signup";
import { readsAsOwnkey } from "../brands/reserved-name";
import { isCredentialsKey } from "../crypto/secretbox";
import { log } from "../log";
import { createRegistry, defineOp, Refusal } from "./registry";

const rateLimited = () =>
  new Refusal("rate_limited", "Too many requests; try again in a minute", 429);

export const signupRegistry = createRegistry<SignupContext>([
  defineOp({
    name: "signup.requestLink",
    summary: "Request a seller signup link",
    scope: "public",
    http: { method: "POST", path: "/app/sign-up" },
    input: z.object({
      email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
      seller_name: z.string().trim().min(1).max(120),
    }),
    output: z.object({ sent: z.literal(true) }),
    handler: async (ctx: SignupContext, input) => {
      if (!(await ctx.rateLimit("signup-ip", ctx.clientIp ?? "unknown"))) throw rateLimited();
      await ctx.verifySignup(input.email);
      if (!(await ctx.rateLimit("signup-email", input.email))) throw rateLimited();
      if (readsAsOwnkey(input.seller_name)) {
        throw new Refusal(
          "invalid_input",
          "This name is reserved for Ownkey. Choose another.",
          400,
        );
      }
      if (ctx.mailQueue === null || !isCredentialsKey(ctx.linkKey)) {
        throw new Refusal("misconfigured", "Sign-up email is unavailable", 500);
      }
      ctx.waitUntil(
        sendSignupLink(ctx, input.email, input.seller_name).catch((error: unknown) => {
          ctx.reportLinkFailure?.(error, "prepare");
          log("error", "signup link enqueue failed");
        }),
      );
      return { sent: true } as const;
    },
  }),
  defineOp({
    name: "signup.createSession",
    summary: "Confirm a seller signup and start a trial",
    scope: "public",
    http: { method: "POST", path: "/app/sign-up/session" },
    input: z.object({ code: z.string().max(36) }),
    output: z.object({ token: z.string(), expiresAt: z.string() }),
    handler: async (ctx: SignupContext, input) => {
      if (!(await ctx.rateLimit("ip", `signup:${ctx.clientIp ?? "unknown"}`))) {
        throw rateLimited();
      }
      const issued = await exchangeSignupCode(ctx, input.code);
      if (issued === null) {
        throw new Refusal(
          "invalid_code",
          "This signup link is invalid or expired. Request a new one.",
          401,
        );
      }
      return issued;
    },
  }),
]);
