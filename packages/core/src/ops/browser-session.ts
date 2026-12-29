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
  browserSessionId: string | null;
  setBrowserCookie: (token: string | null) => void;
}

const route = "/app/browser-session";
const sessionId = z.string().regex(/^ses_[0-9a-hjkmnp-tv-z]{20}$/);
const established = z.object({ ok: z.literal(true), session_id: sessionId });

const sessionOps = [
  defineOp({
    name: "browserSession.exchange",
    summary: "Exchange a storefront sign-in code for a first-party browser session.",
    scope: "public",
    input: z.object({ code: z.string().min(1).max(100) }),
    output: established,
    http: { method: "POST", path: `${route}/exchange` },
    handler: async (ctx: BrowserContext, input) => {
      const limited = !(await ctx.rateLimit("ip", `browser-exchange:${ctx.clientIp ?? "unknown"}`));
      const session = await exchangeBrowserCode(
        ctx.d1,
        ctx.browserAudience,
        input.code,
        ctx.browserToken,
        ctx.now(),
        limited,
      );
      if (session === null) {
        if (limited) throw new Refusal("exchange_limited", "Too many attempts", 429);
        throw new Refusal(
          "invalid_code",
          "This sign-in link is used or expired; ask for a new one",
          401,
        );
      }
      ctx.setBrowserCookie(session.token);
      return { ok: true as const, session_id: session.id };
    },
  }),
  defineOp({
    name: "browserSession.status",
    summary: "Check and renew the current storefront browser session.",
    scope: "customer",
    input: z.object({}),
    output: established,
    http: { method: "POST", path: `${route}/status` },
    handler: async (ctx: BrowserContext) => {
      if (ctx.browserSessionId === null) throw new Error("Missing authenticated browser session");
      return { ok: true as const, session_id: ctx.browserSessionId };
    },
  }),
  defineOp({
    name: "browserSession.logout",
    summary: "Revoke the current storefront browser session and clear the cookie.",
    scope: "public",
    input: z.object({ session_id: sessionId }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: "POST", path: `${route}/logout` },
    handler: async (ctx: BrowserContext, input) => {
      if (
        !(await revokeBrowserSession(
          ctx.d1,
          ctx.browserAudience,
          ctx.browserToken,
          input.session_id,
          ctx.now(),
        ))
      ) {
        throw new Refusal("session_changed", "This tab has an older browser session", 409);
      }
      ctx.setBrowserCookie(null);
      return { ok: true as const };
    },
  }),
];

const buyerOperations = new Map([
  ["account.get", "account.getForBuyer"],
  ["purchase.recover", "purchase.recoverForBuyer"],
]);

const boundBrand = [
  "account.get",
  "account.getForBuyer",
  "purchase.recover",
  "purchase.recoverForBuyer",
];
const browserOps = createRegistry<BrowserContext>([
  ...sessionOps,
  ...[
    ...boundBrand,
    "account.downloadLink",
    "account.receiptLink",
    "account.deactivateSite",
    "account.deactivateDevice",
    "account.releases",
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

async function browserAudience(
  ctx: OpContext,
  brandRef: string,
  origin: string | undefined,
): Promise<BrowserAudience> {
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
  return { brandId: brand.id, sellerId: brand.sellerId, origin, apiOrigin: ctx.apiOrigin };
}

const signInRequest = z.strictObject({
  email: z.email().max(254),
  return_url: z.string().max(1000),
});

export async function requestBrowserSignIn(ctx: OpContext, brandRef: string, data: unknown) {
  const parsed = signInRequest.safeParse(data);
  if (!parsed.success) throw new Refusal("invalid_input", "Invalid sign-in request", 400);
  const target = URL.parse(parsed.data.return_url);
  if (target === null || target.username !== "" || target.password !== "") {
    throw new Refusal("invalid_input", "Invalid sign-in return URL", 400);
  }
  // Resolve the storefront only after the same admission checks as hosted sign-in.
  return runOp(
    registry,
    { ...ctx, signInAudience: () => browserAudience(ctx, brandRef, target.origin) },
    "account.requestSignIn",
    { ...parsed.data, brand: brandRef },
  );
}

export async function runBrowserSession(
  ctx: OpContext,
  brandRef: string,
  origin: string | undefined,
  token: string | null,
  setCookie: BrowserContext["setBrowserCookie"],
  data: unknown,
) {
  const audience = await browserAudience(ctx, brandRef, origin);
  const parsed = envelope.safeParse(data);
  if (!parsed.success) throw new Refusal("invalid_input", "Invalid browser session request", 400);
  const { operation: requested, input } = parsed.data;
  const buyerOperation = input.buyer_view === true ? buyerOperations.get(requested) : undefined;
  const { buyer_view: _, ...buyerInput } = input;
  const params = buyerOperation === undefined ? input : buyerInput;
  const operation = buyerOperation ?? requested;
  const op = browserOps.get(operation);
  if (!op) throw new Refusal("unknown_op", "Unknown browser session operation", 404);

  const opInput = boundBrand.includes(operation) ? { ...params, brand: audience.brandId } : params;
  const returnUrl = opInput.return_url;
  const target = typeof returnUrl === "string" ? URL.parse(returnUrl) : null;
  if (
    Object.hasOwn(input, "brand") ||
    !op.input.strict().safeParse(opInput).success ||
    (returnUrl !== undefined &&
      (target?.origin !== audience.origin || target.username !== "" || target.password !== ""))
  ) {
    throw new Refusal("invalid_input", "Invalid browser session input", 400);
  }

  let auth = ctx.auth;
  let authenticatedId: string | null = null;
  if (op.scope === "customer") {
    const session = await touchBrowserSession(ctx.d1, audience, token, ctx.now());
    if (session === null) {
      throw new Refusal("invalid_session", "Sign in again: the session is missing or expired", 401);
    }
    auth = {
      sellerId: audience.sellerId,
      scope: "customer",
      apiKeyId: "session:browser_customer",
      customerId: session.subject_id,
      customerBrandId: audience.brandId,
    };
    authenticatedId = session.id;
    setCookie(token);
  }
  return runOp(
    browserOps,
    {
      ...ctx,
      auth,
      browserAudience: audience,
      browserToken: token,
      browserSessionId: authenticatedId,
      setBrowserCookie: setCookie,
    },
    operation,
    opInput,
  );
}
