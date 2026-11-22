import { z } from "zod";
import { publicBrand } from "../account/brand";
import {
  type BrowserAudience,
  exchangeBrowserCode,
  revokeBrowserSession,
  touchBrowserSession,
} from "../auth/browser-sessions";
import type { OpContext } from "./context";
import { registry } from "./index";
import { purchaseRegistry } from "./purchase";
import { createRegistry, defineOp, Refusal, runOp } from "./registry";

interface BrowserContext extends OpContext {
  browserAudience: BrowserAudience;
  browserToken: string | null;
  setBrowserCookie: (token: string | null) => void;
}

const route = "/app/browser-session";

const sessionOps = [
  defineOp({
    name: "browserSession.exchange",
    summary: "Exchange a storefront sign-in code for a first-party browser session.",
    scope: "public",
    input: z.object({ code: z.string().min(1).max(100) }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: "POST", path: `${route}/exchange` },
    handler: async (ctx: BrowserContext, input) => {
      if (!(await ctx.rateLimit("ip", ctx.clientIp ?? "unknown"))) {
        throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
      }
      const token = await exchangeBrowserCode(
        ctx.d1,
        ctx.browserAudience,
        input.code,
        ctx.browserToken,
        ctx.now(),
      );
      if (token === null) {
        throw new Refusal(
          "invalid_code",
          "This sign-in link is used or expired; ask for a new one",
          401,
        );
      }
      ctx.setBrowserCookie(token);
      return { ok: true as const };
    },
  }),
  defineOp({
    name: "browserSession.status",
    summary: "Check and renew the current storefront browser session.",
    scope: "customer",
    input: z.object({}),
    output: z.object({ ok: z.literal(true) }),
    http: { method: "POST", path: `${route}/status` },
    handler: async () => ({ ok: true as const }),
  }),
  defineOp({
    name: "browserSession.logout",
    summary: "Revoke the current storefront browser session and clear the cookie.",
    scope: "public",
    input: z.object({}),
    output: z.object({ ok: z.literal(true) }),
    http: { method: "POST", path: `${route}/logout` },
    handler: async (ctx: BrowserContext) => {
      await revokeBrowserSession(ctx.d1, ctx.browserAudience, ctx.browserToken, ctx.now());
      ctx.setBrowserCookie(null);
      return { ok: true as const };
    },
  }),
];

const boundBrand = ["account.get", "account.requestSignIn", "purchase.recover"];
const browserOps = createRegistry<BrowserContext>([
  ...sessionOps,
  ...[
    ...boundBrand,
    "account.downloadLink",
    "account.deactivateSite",
    "account.manageSubscription",
    "account.renew",
  ].map((name) => {
    const op = registry.get(name) ?? purchaseRegistry.get(name);
    if (!op) throw new Error(`Missing browser session operation: ${name}`);
    return op;
  }),
]);

const envelope = z.strictObject({
  operation: z.string(),
  input: z.record(z.string(), z.unknown()),
});

export async function runBrowserSession(
  ctx: OpContext,
  brandRef: string,
  origin: string | undefined,
  token: string | null,
  setCookie: BrowserContext["setBrowserCookie"],
  data: unknown,
) {
  const url = origin === undefined ? null : URL.parse(origin);
  if (
    url?.protocol !== "https:" ||
    url.origin !== origin ||
    origin === ctx.apiOrigin ||
    origin === ctx.appOrigin
  ) {
    throw new Refusal("forbidden_origin", "Storefront origin is not allowed", 403);
  }
  const brand = await publicBrand(ctx, brandRef);
  if (brand === null || !brand.embedOrigins.includes(origin)) {
    throw new Refusal("forbidden_origin", "Storefront origin is not allowed", 403);
  }
  const parsed = envelope.safeParse(data);
  if (!parsed.success) throw new Refusal("invalid_input", "Invalid browser session request", 400);
  const { operation, input } = parsed.data;
  const op = browserOps.get(operation);
  if (!op) throw new Refusal("unknown_op", "Unknown browser session operation", 404);

  const opInput = boundBrand.includes(operation) ? { ...input, brand: brand.id } : input;
  const returnUrl = opInput.return_url;
  const target = typeof returnUrl === "string" ? URL.parse(returnUrl) : null;
  if (
    Object.hasOwn(input, "brand") ||
    !op.input.strict().safeParse(opInput).success ||
    (returnUrl !== undefined &&
      (target?.origin !== origin || target.username !== "" || target.password !== "")) ||
    (operation === "account.requestSignIn" && returnUrl === undefined)
  ) {
    throw new Refusal("invalid_input", "Invalid browser session input", 400);
  }

  const audience = {
    sellerId: brand.sellerId,
    brandId: brand.id,
    origin,
    apiOrigin: ctx.apiOrigin,
  };
  let auth = ctx.auth;
  if (op.scope === "customer") {
    const customerId = await touchBrowserSession(ctx.d1, audience, token, ctx.now());
    if (customerId === null) {
      throw new Refusal("invalid_session", "Sign in again: the session is missing or expired", 401);
    }
    auth = {
      sellerId: brand.sellerId,
      scope: "customer",
      apiKeyId: "session:browser_customer",
      customerId,
      customerBrandId: brand.id,
    };
    setCookie(token);
  }
  return runOp(
    browserOps,
    { ...ctx, auth, browserAudience: audience, browserToken: token, setBrowserCookie: setCookie },
    operation,
    opInput,
  );
}
