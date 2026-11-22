import { buildOpenApi, log, registry } from "@ownkey/core";
import { Hono } from "hono";
import { type AppEnv, opContext, secretKeyAuth } from "./context";
import { download, eddDownload } from "./download";
import { handleMcp } from "./mcp";
import { mountRest } from "./rest";
import { mountDashboardPages, mountWeb } from "./web";
import { lemonSqueezyWebhook, paddleClassicWebhook, polarWebhook } from "./webhooks";
import { wordpress } from "./wp";

export const app = new Hono<AppEnv>();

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

app.get("/openapi.json", (c) => {
  c.header("Cache-Control", "public, max-age=300");
  return c.json(buildOpenApi(registry, c.env.API_ORIGIN));
});

app.get("/download/:token", download);
app.get("/download/edd/:token", eddDownload);

app.post("/wp/v1/:product_id/:action", wordpress);
app.post("/webhooks/lemonsqueezy/:connection_id", lemonSqueezyWebhook);
app.post("/webhooks/paddle-classic/:connection_id", paddleClassicWebhook);
app.post("/webhooks/polar/:connection_id", polarWebhook);

mountWeb(app);

mountRest(app, registry, "public");
mountRest(app, registry, "customer");
mountRest(app, registry, "proxy");
const requireSecretKey = secretKeyAuth();
app.use("/v1/*", requireSecretKey);
mountRest(app, registry, "secret");

app.use("/mcp", requireSecretKey);
app.all("/mcp", (c) => handleMcp(c.req.raw, registry, opContext(c, c.get("auth"))));

mountDashboardPages(app);

app.notFound((c) => c.json({ error: { code: "not_found", message: "Not found" } }, 404));

app.onError((error, c) => {
  log("error", "unhandled error", { method: c.req.method, url: c.req.url, error });
  return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
});
