import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { withBrowser } from "./browser.mjs";
import { gate, root } from "./local.mjs";

const origin = "http://dashboard.example.test";
const ingest = "https://ingest.example.test/api/42/envelope/**";
const startupError = "Synthetic dashboard dependency error";

export async function checkTelemetryStartup(config) {
  await gate();
  const web = join(root, "apps/web");
  const require = createRequire(join(web, "package.json"));
  const { build } = await import(pathToFileURL(require.resolve("vite")).href);
  mkdirSync(config.state, { recursive: true, mode: 0o700 });
  const outDir = mkdtempSync(join(config.state, "telemetry-"));
  const oldToken = process.env.SENTRY_AUTH_TOKEN;
  process.env.SENTRY_AUTH_TOKEN = "";
  try {
    await build({
      root: web,
      logLevel: "warn",
      define: {
        "import.meta.env.VITE_SENTRY_DSN": JSON.stringify("https://public@ingest.example.test/42"),
        "import.meta.env.VITE_SENTRY_ENVIRONMENT": JSON.stringify("staging"),
      },
      build: { outDir },
      plugins: [
        {
          name: "verify-dashboard-startup",
          transform(code, id) {
            if (id === join(web, "src/dashboard/theme.ts")) {
              return `if (location.origin === ${JSON.stringify(origin)}) throw new Error(${JSON.stringify(startupError)});\n${code}`;
            }
          },
        },
      ],
    });
    await withBrowser(config, async (browser) => {
      const page = await browser.newPage({ serviceWorkers: "block" });
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        return url.origin === origin
          ? route.fulfill({ path: join(outDir, url.pathname) })
          : route.abort();
      });
      await page.route(ingest, (route) =>
        route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": origin } }),
      );
      const error = page.waitForEvent("pageerror");
      const envelope = page.waitForRequest(ingest, { timeout: 8000 });
      const [, failure, request] = await Promise.all([
        page.goto(`${origin}/dashboard.html`),
        error,
        envelope,
      ]);
      assert.equal(failure.message, startupError);
      assert.match(request.postData() ?? "", /"exception":\{"values":\[/);
      assert.match(request.postData() ?? "", /"surface":"dashboard"/);
      assert.equal(await page.locator("#root").innerHTML(), "");
    });
  } finally {
    if (oldToken === undefined) delete process.env.SENTRY_AUTH_TOKEN;
    else process.env.SENTRY_AUTH_TOKEN = oldToken;
    rmSync(outDir, { recursive: true, force: true });
  }
}
