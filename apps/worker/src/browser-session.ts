import {
  browserSessionSeconds,
  Refusal,
  requestBrowserSignIn,
  runBrowserSession,
} from "@ownkey/core";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, publicOpContext, refusal } from "./context";
import { diagnoseSignInExchange } from "./sign-in-diagnostics";

const cookieName = "__Host-ownkey-buyer";

function buyerCookie(header: string | undefined): string | null {
  const values = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName}=`));
  if (values.length > 1) throw new Refusal("invalid_cookie", "Invalid browser session cookie", 400);
  return values[0]?.slice(cookieName.length + 1) ?? null;
}

export function mountBrowserSession(app: Hono<AppEnv>): void {
  const path = "/app/account/:brand/browser-session";
  for (const route of [path, `${path}/sign-in-links`] as const) {
    app.use(route, async (c, next) => {
      c.header("Cache-Control", "no-store");
      c.header("Referrer-Policy", "no-referrer");
      await next();
    });
    app.post(
      route,
      bodyLimit({
        maxSize: 4096,
        onError: (c) =>
          refusal(c, new Refusal("too_large", "Browser session request is too large", 413)),
      }),
      ...(route === path ? [diagnoseSignInExchange("storefront")] : []),
      async (c) => {
        if (new URL(c.req.url).host !== new URL(c.env.API_ORIGIN).host) {
          return refusal(c, new Refusal("not_found", "Not found", 404));
        }
        if (
          new URL(c.req.url).search !== "" ||
          c.req.header("Content-Type") !== "application/json" ||
          c.req.header("Authorization") !== undefined
        ) {
          return refusal(c, new Refusal("invalid_input", "Invalid browser session request", 400));
        }
        try {
          let data: unknown;
          try {
            data = await c.req.json();
          } catch {
            throw new Refusal("invalid_json", "The body is not valid JSON", 400);
          }
          const ctx = publicOpContext(c);
          const brand = c.req.param("brand");
          const result =
            route !== path
              ? await requestBrowserSignIn(ctx, brand, data)
              : await runBrowserSession(
                  ctx,
                  brand,
                  c.req.header("Origin"),
                  buyerCookie(c.req.header("Cookie")),
                  (token) => {
                    const maxAge = token === null ? 0 : browserSessionSeconds;
                    c.header(
                      "Set-Cookie",
                      `${cookieName}=${token ?? ""}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`,
                    );
                  },
                  data,
                );
          if (!result.ok) return c.json({ error: result.error }, result.status as 400);
          return c.json(result.data as object, 200);
        } catch (error) {
          if (error instanceof Refusal) return refusal(c, error);
          throw error;
        }
      },
    );
  }
}
