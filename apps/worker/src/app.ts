import { log } from "@ownkey/core";
import { Hono } from "hono";

export const app = new Hono<{ Bindings: Env }>();

app.use(async (c, next) => {
  const started = Date.now();
  await next();
  log("info", "request", {
    method: c.req.method,
    url: c.req.url,
    status: c.res.status,
    ms: Date.now() - started,
  });
});

app.get("/health", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ ok: true, commit: c.env.COMMIT_SHA, env: c.env.ENVIRONMENT });
});

app.notFound((c) => c.json({ error: { code: "not_found", message: "Not found" } }, 404));

app.onError((error, c) => {
  log("error", "unhandled error", { method: c.req.method, url: c.req.url, error });
  return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
});
