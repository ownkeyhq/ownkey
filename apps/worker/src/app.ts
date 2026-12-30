import { buildOpenApi, log, Refusal, registry, webhookAdapters } from "@ownkey/core";
import { httpHandler } from "@ownkey/core/telemetry";
import { captureException } from "@sentry/cloudflare";
import { Hono } from "hono";
import { html } from "hono/html";
import { routePath } from "hono/route";
import { type AppEnv, opContext, overTrialRate, secretKeyAuth } from "./context";
import { download, eddDownload, receiptDownload } from "./download";
import { downloadExport } from "./export-download";
import { hostedPolarWebhook } from "./hosted-polar-webhook";
import { handleMcp } from "./mcp";
import { nativeUpdates } from "./native-updates";
import { mountRest } from "./rest";
import { mountSignInDiagnostics } from "./sign-in-diagnostics";
import { mountDashboardPages, mountWeb } from "./web";
import { providerWebhook } from "./webhooks";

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
  return c.json({
    ok: true,
    commit: c.env.COMMIT_SHA,
    env: c.env.ENVIRONMENT,
    release_file_write_gate: 1,
  });
});

app.get("/openapi.json", (c) => {
  c.header("Cache-Control", "public, max-age=300");
  return c.json(buildOpenApi(registry, c.env.API_ORIGIN));
});

app.get("/app/reminders/stop", (c) => {
  const nonce = crypto.randomUUID();
  const activated =
    c.req.raw.method === "GET" &&
    c.req.header("Sec-Fetch-Mode") === "navigate" &&
    c.req.header("Sec-Fetch-User") === "?1";
  const action = `/app/reminders/stop${new URL(c.req.url).search}`;
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  );
  return c.html(html`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stop renewal reminders</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; font: 16px system-ui, sans-serif; }
  main { max-width: 38rem; margin: 4rem auto; padding: 0 1rem; }
  button { border: 1px solid; border-radius: 999px; font: inherit; padding: .5rem 1rem; }
</style>
<main>
  <h1>Stop renewal reminders?</h1>
  <form id="stop-reminders" method="post" action="${action}">
    <button>Stop reminders for this license</button>
  </form>
</main>
${activated ? html`<script nonce="${nonce}">document.getElementById("stop-reminders").requestSubmit()</script>` : ""}
</html>`);
});

app.get("/download/:token", download);
app.get("/download/edd/:token", eddDownload);
app.get("/download/receipt/:token", receiptDownload);

const updatePath = "/v1/products/:product_id/updates/:platform/:arch/:feed";
app.get(updatePath, nativeUpdates);
app.get(`${updatePath}/download/:expires/:proof/:filename`, nativeUpdates);

app.post("/webhooks/hosted-polar", hostedPolarWebhook);
for (const { provider, webhook } of webhookAdapters()) {
  app.post(`/webhooks/${webhook.path}/:connection_id`, providerWebhook(provider, webhook));
}

mountWeb(app);
mountSignInDiagnostics(app);

mountRest(app, registry, "public");
mountRest(app, registry, "customer");
mountRest(app, registry, "proxy");
const requireSecretKey = secretKeyAuth();
app.use("/v1/*", requireSecretKey);
mountRest(app, registry, "secret");
app.on(["GET", "HEAD"], "/v1/exports/:id/:format", (c) =>
  downloadExport(c, c.get("auth"), c.req.param("id"), c.req.param("format")),
);

app.use("/mcp", requireSecretKey);
app.all("/mcp", async (c) => {
  const auth = c.get("auth");
  const response = await handleMcp(c.req.raw, registry, opContext(c, auth), () =>
    overTrialRate(c.env, auth.sellerId),
  );
  response.headers.set("Cache-Control", "no-store");
  return response;
});

mountDashboardPages(app);

app.notFound((c) => c.json({ error: { code: "not_found", message: "Not found" } }, 404));

app.onError((error, c) => {
  captureException(error, {
    tags: {
      handler: httpHandler(routePath(c)),
      ...(error instanceof Refusal ? { refusal: error.code } : {}),
    },
  });
  log("error", "unhandled error", { method: c.req.method, url: c.req.url, error });
  return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
});
