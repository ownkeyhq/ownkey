import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { open, seal } from "../../../packages/core/src/crypto/secretbox";

const require = createRequire(import.meta.url);
const { convertV4MiniflareOptions, Log, LogLevel, Miniflare } = createRequire(
  require.resolve("wrangler"),
)("miniflare");
const playwright = require(
  process.env.OWNKEY_PLAYWRIGHT ||
    join(homedir(), ".cache/ownkey-verify/node_modules/playwright-core"),
);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), "ownkey-browser-session-"));
const credentialsKey = randomBytes(32).toString("base64");
const brand = "brd_browser";
const seller = "sel_browser";
const customer = "cus_browser";
const email = "buyer@example.test";
const cookieName = "__Host-ownkey-buyer";
const route = "/ownkey/session";
const gateway = `/app/account/${brand}/browser-session`;
const license = "lic_browser";
const product = "Synthetic Plugin";
const cleanup = [];

function buildWorker() {
  const dir = join(temporary, "worker");
  execFileSync(
    "pnpm",
    [
      "--filter",
      "@ownkey/worker",
      "exec",
      "wrangler",
      "deploy",
      "--env",
      "staging",
      "--dry-run",
      "--outdir",
      dir,
    ],
    { cwd: root, stdio: "inherit" },
  );
  return dir;
}

async function listen(tls, handle, host = "127.0.0.1") {
  const server = createServer(tls, (request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise((resolve, reject) => server.listen(0, host, resolve).once("error", reject));
  cleanup.push(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return server.address().port;
}

function sameOriginHeaders(response, headers) {
  response.setHeader("Cache-Control", "no-store");
  for (const name of ["Content-Type", "Referrer-Policy", "Set-Cookie"]) {
    const value = headers.get(name);
    if (value !== null) response.setHeader(name, value);
  }
}

async function fixture() {
  const dir = buildWorker();
  const entry = join(dir, "fixture.mjs");
  await writeFile(
    entry,
    `
    import worker from "./index.js";
    export default { fetch(request, env, execution) {
      return worker.fetch(request, { ...env, EMAIL_QUEUE: {
        async send(message) {
          await env.OUTBOX.put("latest", JSON.stringify(message));
        },
      } }, execution);
    } };
  `,
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-keyout",
      join(temporary, "key.pem"),
      "-out",
      join(temporary, "cert.pem"),
    ],
    { stdio: "ignore" },
  );
  const tls = {
    key: await readFile(join(temporary, "key.pem")),
    cert: await readFile(join(temporary, "cert.pem")),
  };
  let worker;
  const upstream = await listen(
    tls,
    async (request, response) => {
      const url = new URL(request.url, `https://${request.headers.host}`);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = await worker.dispatchFetch(url, {
        method: request.method,
        headers: request.headers,
        ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
      });
      const headers = Object.fromEntries(result.headers);
      delete headers["transfer-encoding"];
      delete headers["content-encoding"];
      delete headers["content-length"];
      response.writeHead(result.status, headers);
      response.end(Buffer.from(await result.arrayBuffer()));
    },
    "::1",
  );
  const pageServer = (request, response) =>
    storefront(request, response, new URL(request.url, `https://${request.headers.host}`));
  const main = await listen(tls, pageServer);
  const secondary = await listen(tls, pageServer);
  const apiOrigin = `https://[::1]:${upstream}`;
  const shop = `https://127.0.0.1:${main}`;
  const other = `https://localhost:${main}`;
  const staging = `https://127.0.0.1:${secondary}`;
  let heldRequest = null;
  let blockedPosts = 0;
  let failedOperation = null;

  async function storefront(request, response, url) {
    const sessionRoute = url.origin === staging ? `${route}/` : route;
    if (url.pathname === sessionRoute) {
      response.setHeader("Cache-Control", "no-store");
      if (
        request.method !== "POST" ||
        url.search !== "" ||
        request.headers.origin !== url.origin ||
        (request.headers["sec-fetch-site"] !== undefined &&
          request.headers["sec-fetch-site"] !== "same-origin") ||
        request.headers["content-type"] !== "application/json"
      ) {
        blockedPosts += 1;
        response.writeHead(403).end();
        return;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 4096) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const { operation } = JSON.parse(body);
      const cookies = (request.headers.cookie ?? "").split(";").map((part) => part.trim());
      const matches = cookies.filter((part) => part.startsWith(`${cookieName}=`));
      const result = await worker.dispatchFetch(`${apiOrigin}${gateway}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: url.origin,
          ...(matches.length === 0 ? {} : { Cookie: matches.join("; ") }),
        },
        body,
      });
      if (heldRequest?.operation === operation) {
        const { reached, released } = heldRequest;
        heldRequest = null;
        reached.resolve();
        await released.promise;
      }
      if (operation === failedOperation) {
        failedOperation = null;
        response.writeHead(503, { "Content-Type": "application/json" }).end('{"error":{}}');
        return;
      }
      sameOriginHeaders(response, result.headers);
      response.writeHead(result.status).end(Buffer.from(await result.arrayBuffer()));
      return;
    }
    if (!["/account/", "/hydrated/", "/purchase/", "/legacy/"].includes(url.pathname)) {
      response.writeHead(404).end();
      return;
    }
    const optIn = url.pathname === "/legacy/" ? "" : ' data-browser-session="1"';
    const sessionPath =
      url.origin === staging ? ` data-browser-session-path="${sessionRoute}"` : "";
    const base = url.searchParams.has("foreign-base") ? `<base href="${apiOrigin}/">` : "";
    // React re-creates server markup that gained children before hydration.
    const hydration =
      url.pathname === "/hydrated/"
        ? `<script type="module">const element = document.querySelector("ownkey-account"); if (element.childNodes.length > 0) element.replaceWith(document.createElement("ownkey-account"));</script>`
        : "";
    response
      .writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Referrer-Policy": "no-referrer",
      })
      .end(
        `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">${base}<ownkey-account></ownkey-account><script src="${apiOrigin}/embed.js" data-brand="${brand}"${optIn}${sessionPath}></script>${hydration}`,
      );
  }

  worker = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "ownkey-browser-session",
          modules: [
            { type: "ESModule", path: entry },
            { type: "ESModule", path: join(dir, "index.js") },
          ],
          modulesRoot: dir,
          compatibilityDate: "2026-11-17",
          bindings: {
            API_ORIGIN: apiOrigin,
            APP_ORIGIN: "https://app.example.test",
            ENVIRONMENT: "staging",
            CREDENTIALS_KEY: credentialsKey,
            DOWNLOAD_HMAC_KEY: randomBytes(32).toString("base64"),
          },
          ratelimits: {
            PUBLIC_IP_LIMIT: { namespace_id: "1001", simple: { limit: 120, period: 60 } },
            PUBLIC_KEY_LIMIT: { namespace_id: "1002", simple: { limit: 60, period: 60 } },
          },
          d1Databases: ["DB"],
          kvNamespaces: ["OUTBOX"],
          r2Buckets: ["FILES"],
          serviceBindings: {
            ASSETS: async (request) => {
              const path = new URL(request.url).pathname;
              if (!/^\/(?:assets\/)?[a-z0-9_.-]+$/i.test(path))
                return new Response(null, { status: 404 });
              const type = path.endsWith(".html")
                ? "text/html"
                : path.endsWith(".css")
                  ? "text/css"
                  : "text/javascript";
              const file = await readFile(join(root, "apps/web/dist", path)).catch(() => null);
              return file
                ? new Response(file, { headers: { "Content-Type": type } })
                : new Response(null, { status: 404 });
            },
          },
        },
      ],
      log: new Log(LogLevel.NONE),
    }),
  );
  cleanup.push(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  const migrations = join(root, "apps/worker/migrations");
  for (const migration of (await readdir(migrations))
    .filter((file) => file.endsWith(".sql"))
    .sort()) {
    const sql = await readFile(join(migrations, migration), "utf8");
    await db.batch(
      sql.split("--> statement-breakpoint").map((statement) => db.prepare(statement.trim())),
    );
  }
  await db.batch([
    db.prepare("INSERT INTO sellers (id, name) VALUES (?, 'Synthetic Store')").bind(seller),
    db
      .prepare(`INSERT INTO brands (id, seller_id, slug, name, domain, account_url, embed_origins)
      VALUES (?, ?, 'browser', 'Synthetic Store', '127.0.0.1', ?, ?)`)
      .bind(brand, seller, `${shop}/purchase/`, JSON.stringify([shop, other, staging])),
    db
      .prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)")
      .bind(customer, seller, email),
    db
      .prepare(`INSERT INTO products (id, seller_id, brand_id, slug, name, key_prefix)
      VALUES ('prd_browser', ?, ?, 'synthetic-plugin', ?, 'SYN')`)
      .bind(seller, brand, product),
    db
      .prepare(`INSERT INTO plans (id, seller_id, product_id, name, currency)
      VALUES ('pln_browser', ?, 'prd_browser', 'Personal', 'USD')`)
      .bind(seller),
    db
      .prepare(`INSERT INTO plan_grants (id, seller_id, plan_id, product_id)
      VALUES ('pgr_browser', ?, 'pln_browser', 'prd_browser')`)
      .bind(seller),
    db
      .prepare(`INSERT INTO licenses (id, seller_id, customer_id, product_id, plan_id, key, key_normalized, source)
      VALUES (?, ?, ?, 'prd_browser', 'pln_browser', 'SYN-DEMO', 'SYN-DEMO', 'manual')`)
      .bind(license, seller, customer),
    db
      .prepare(`INSERT INTO activations (id, seller_id, license_id, product_id, site_url, site_url_normalized,
      instance_id, kind, first_seen_at, last_seen_at)
      VALUES ('act_browser', ?, ?, 'prd_browser', 'https://buyer.example.test', 'buyer.example.test',
        'inst_browser', 'production', ?, ?)`)
      .bind(seller, license, new Date().toISOString(), new Date().toISOString()),
  ]);
  const outbox = await worker.getKVNamespace("OUTBOX");
  const purchase = new URL(`${shop}/purchase/`);
  const reference = await seal(credentialsKey, license, `ownkey:purchase:v1:${brand}`);
  purchase.hash = new URLSearchParams({ ownkey_purchase: reference }).toString();
  return {
    shop,
    other,
    staging,
    purchase: purchase.href,
    hold(operation) {
      const reached = Promise.withResolvers();
      const released = Promise.withResolvers();
      heldRequest = { operation, reached, released };
      return { reached: reached.promise, release: released.resolve };
    },
    blockedPosts: () => blockedPosts,
    setBuyerKeyVisibility: (visible) =>
      db
        .prepare(
          "UPDATE products SET key_visible = ? WHERE id = (SELECT product_id FROM licenses WHERE id = ?)",
        )
        .bind(Number(visible), license)
        .run(),
    failNext(operation) {
      failedOperation = operation;
    },
    expire: (kind = "browser_customer") =>
      db
        .prepare("UPDATE sessions SET expires_at = ? WHERE kind = ? AND used_at IS NULL")
        .bind(new Date(Date.now() - 1).toISOString(), kind)
        .run(),
    reset: async () => {
      await outbox.delete("latest");
      await db.batch([db.prepare("DELETE FROM emails"), db.prepare("DELETE FROM sessions")]);
    },
    async latestLink() {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const mail = await outbox.get("latest", "json");
        if (mail !== null) {
          await outbox.delete("latest");
          return open(credentialsKey, mail.sealedLink, `email:${mail.emailId}:link`);
        }
        await delay(100);
      }
      throw new Error("No synthetic sign-in message arrived");
    },
  };
}

function account(page) {
  return page.frameLocator('iframe[title="Account"]');
}

async function signedIn(page) {
  await account(page).getByRole("button", { name: "Your account" }).waitFor();
}

async function signedOut(page) {
  await account(page)
    .getByRole("heading", { name: /^Sign in\. / })
    .waitFor();
}

async function signInLink(page, world) {
  await account(page).getByRole("textbox", { name: "Email" }).fill(email);
  await account(page).getByRole("button", { name: "Email me a sign-in link" }).click();
  await account(page).getByRole("heading", { name: "Check your email" }).waitFor();
  return world.latestLink();
}

async function reached(held) {
  await Promise.race([
    held.reached,
    delay(10_000, undefined, { ref: false }).then(() => {
      throw new Error("The held request did not reach the proxy");
    }),
  ]);
}

async function buyerCookie(context, shop) {
  const item = (await context.cookies(shop)).find(({ name }) => name === cookieName);
  assert.ok(
    item?.httpOnly &&
      item.secure &&
      item.sameSite === "Strict" &&
      item.domain === "127.0.0.1" &&
      item.path === "/" &&
      item.expires > Date.now() / 1000,
  );
  return item.value;
}

async function verifyBuyerKeyVisibility(engine, world) {
  const browser = await playwright[engine].launch();
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await page.goto(`${world.shop}/account/`);
    await signedOut(page);
    await page.goto(await signInLink(page, world));
    await signedIn(page);
    await account(page).getByText("SYN-DEMO", { exact: true }).waitFor();
    const purchasePage = await context.newPage();
    await world.setBuyerKeyVisibility(false);
    try {
      await page.reload();
      await signedIn(page);
      await account(page).getByText("SYN-DEMO", { exact: true }).waitFor({ state: "hidden" });
      await account(page).getByRole("heading", { name: "Sites", exact: true }).waitFor();
      await account(page).getByText("buyer.example.test", { exact: true }).waitFor();
      await purchasePage.goto(world.purchase);
      await account(purchasePage).getByRole("heading", { name: product }).waitFor();
      assert.equal(await account(purchasePage).getByText("SYN-DEMO", { exact: true }).count(), 0);
    } finally {
      await world.setBuyerKeyVisibility(true);
    }
    await purchasePage.goto(`${world.shop}/account/`);
    await signedIn(purchasePage);
    await page.reload();
    await account(page).getByText("SYN-DEMO", { exact: true }).waitFor();
    process.stdout.write(
      `${engine}: buyer key visibility changed without losing the existing site\n`,
    );
  } finally {
    await browser.close();
  }
}

async function verify(engine, world) {
  const profile = join(temporary, engine);
  const launch = () =>
    playwright[engine].launchPersistentContext(profile, {
      ignoreHTTPSErrors: true,
      viewport: { width: engine === "webkit" ? 390 : 1280, height: 800 },
    });
  let context = await launch();
  context.setDefaultTimeout(10_000);
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`${world.shop}/hydrated/`);
    await signedOut(page);
    const link = await signInLink(page, world);
    await page.goto("about:blank");
    await page.goto(link);
    await signedIn(page);
    assert.equal(new URL(page.url()).hash, "");
    const credential = await buyerCookie(context, world.shop);
    const leaks = await page.evaluate(
      ({ name, credential }) =>
        document.cookie.includes(name) ||
        document.cookie.includes(credential) ||
        JSON.stringify([localStorage, sessionStorage]).includes(credential),
      { name: cookieName, credential },
    );
    assert.equal(leaks, false);
    await page.reload();
    await signedIn(page);
    const purchasePage = await context.newPage();
    await purchasePage.goto(world.purchase);
    await account(purchasePage).getByRole("heading", { name: product }).waitFor();
    await account(purchasePage).getByText("SYN-DEMO", { exact: true }).waitFor();
    await account(purchasePage).getByRole("link", { name: "All purchases" }).waitFor();
    await purchasePage.goto(`${world.shop}/account/`);
    await signedIn(purchasePage);
    process.stdout.write(`${engine}: reload and scoped purchase passed\n`);

    for (const site of [world.other, world.staging]) {
      const isolated = await context.newPage();
      const canonicalStatus =
        site === world.staging
          ? isolated.waitForResponse(
              (response) =>
                response.url() === `${site}${route}/` &&
                response.request().postDataJSON()?.operation === "browserSession.status",
            )
          : null;
      await isolated.goto(`${site}/account/`);
      await signedOut(isolated);
      if (canonicalStatus !== null) assert.equal((await canonicalStatus).status(), 401);
      await isolated.close();
    }
    const cross = await context.newPage();
    await cross.goto(`${world.other}/account/`);
    const count = world.blockedPosts();
    const attempted = cross.waitForResponse(
      (response) =>
        response.url() === `${world.shop}${route}` && response.request().method() === "POST",
    );
    await cross.evaluate(
      (url) =>
        fetch(url, {
          method: "POST",
          mode: "no-cors",
          credentials: "include",
          body: '{"operation":"browserSession.logout","input":{}}',
        }),
      `${world.shop}${route}`,
    );
    assert.equal((await attempted).status(), 403);
    assert.equal(world.blockedPosts(), count + 1);
    await cross.close();
    await page.reload();
    await signedIn(page);
    await context.close();
    process.stdout.write(`${engine}: isolated storefronts and blocked cross-origin logout\n`);

    context = await launch();
    context.setDefaultTimeout(10_000);
    const a = context.pages()[0] ?? (await context.newPage());
    const b = await context.newPage();
    await a.goto(`${world.shop}/account/`);
    await signedIn(a);
    assert.equal((await buyerCookie(context, world.shop)) === credential, true);
    await b.goto(`${world.shop}/account/`);
    await signedIn(b);
    const apiFrame = b.frames().find((frame) => frame !== b.mainFrame());
    assert.ok(apiFrame);
    assert.equal(
      await apiFrame.evaluate(
        async ({ email, site, gateway }) => {
          const response = await fetch(`${gateway}/sign-in-links`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, return_url: `${site}/account/` }),
          });
          return response.ok;
        },
        { email, site: world.shop, gateway },
      ),
      true,
    );
    const replace = world.hold("browserSession.exchange");
    await b.goto(await world.latestLink());
    await reached(replace);
    const rejected = a.waitForResponse(
      (response) =>
        response.url() === `${world.shop}${route}` &&
        response.request().postDataJSON()?.operation === "browserSession.logout",
    );
    try {
      await account(a).getByRole("button", { name: "Sign out", exact: true }).click();
      await account(a).getByRole("button", { name: "Signing out…" }).waitFor();
    } finally {
      replace.release();
    }
    assert.equal((await rejected).status(), 409);
    await signedIn(a);
    await signedIn(b);
    assert.equal((await buyerCookie(context, world.shop)) !== credential, true);
    process.stdout.write(`${engine}: stale logout preserved the replacement session\n`);

    world.failNext("browserSession.status");
    const resumed = a.waitForResponse(
      (response) => response.url() === `${world.shop}${route}` && response.status() === 503,
    );
    await a.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
    );
    await resumed;
    await a.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await signedIn(a);

    const held = world.hold("account.get");
    await a.reload();
    await reached(held);
    try {
      await account(b).getByRole("button", { name: "Sign out", exact: true }).click();
      await account(b).getByRole("button", { name: "Signing out…" }).waitFor();
    } finally {
      held.release();
    }
    await signedOut(b);
    await signedOut(a);
    assert.equal(
      (await context.cookies(world.shop)).some(({ name }) => name === cookieName),
      false,
    );
    await a.goto(link);
    await account(a)
      .getByText("This sign-in link is used or expired. Ask for a new one.")
      .waitFor();
    await a.goto(`${world.shop}/account/`);
    await a.goto(await signInLink(a, world));
    await signedIn(a);
    await b.reload();
    await signedIn(b);
    await world.expire();
    await account(b).getByRole("button", { name: "Deactivate", exact: true }).click();
    await signedOut(b);
    await a.reload();
    await signedOut(a);
    process.stdout.write(
      `${engine}: browser restart, ordered two-tab logout, used code and expiry passed\n`,
    );

    await world.reset();
    await a.goto(await signInLink(a, world));
    await signedIn(a);
    world.failNext("browserSession.logout");
    await account(a).getByRole("button", { name: "Sign out", exact: true }).click();
    await account(a).getByRole("alert").getByText("Could not sign out. Try again.").waitFor();
    await account(a).getByRole("button", { name: "Sign out", exact: true }).click();
    await signedOut(a);
    await world.reset();
    await a.goto(`${world.shop}/legacy/`);
    const legacyLink = new URL(await signInLink(a, world));
    legacyLink.pathname = "/account/";
    await a.goto(legacyLink.href);
    await signedIn(a);
    assert.equal(
      (await context.cookies(world.shop)).some(({ name }) => name === cookieName),
      false,
    );
    await b.reload();
    await signedOut(b);
    const invalid = new URL(legacyLink);
    invalid.hash = new URLSearchParams({ ownkey_code: `okc_${"0".repeat(32)}` }).toString();
    const badCode = a.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/v1/account/sessions" && response.status() === 401,
    );
    await a.goto(invalid.href);
    await badCode;
    await signedIn(a);
    await world.expire("customer");
    await account(a).getByRole("button", { name: "Deactivate", exact: true }).click();
    await signedOut(a);
    process.stdout.write(
      `${engine}: transient resume, logout retry and legacy token expiry passed\n`,
    );
  } finally {
    await context.close();
  }
}

async function verifySignInDiagnostics(engine, world) {
  const browser = await playwright[engine].launch();
  try {
    const a = await browser.newPage({ ignoreHTTPSErrors: true });
    a.setDefaultTimeout(10_000);
    const storefrontSession = `${world.shop}${route}`;
    for (const suffix of ["", "?foreign-base"]) {
      const checking = a.waitForResponse(
        (response) =>
          response.url() === storefrontSession &&
          response.request().postDataJSON()?.operation === "browserSession.status",
      );
      await a.goto(`${world.shop}/account/${suffix}`);
      const response = await checking;
      assert.equal(await response.request().headerValue("origin"), world.shop);
      assert.equal(await response.request().headerValue("referer"), null);
      assert.equal(response.status(), 401);
      assert.equal((await response.json()).error.code, "invalid_session");
    }
    process.stdout.write(`${engine}: no-referrer storefront proxy keeps its origin and path\n`);
    await account(a).getByRole("textbox", { name: "Email" }).waitFor();
    const report = (transport = "storefront") =>
      a.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/app/account/sign-in-diagnostics" &&
          response.request().postDataJSON()?.transport === transport,
      );
    const mockExchange = (handle) =>
      a.route(storefrontSession, (request) =>
        request.request().postDataJSON()?.operation === "browserSession.exchange"
          ? handle(request)
          : request.continue(),
      );
    const emptyExchange = a.waitForResponse(
      (response) =>
        response.url() === storefrontSession &&
        response.request().postDataJSON()?.operation === "browserSession.exchange",
    );
    const emptyReport = report();
    await a.goto(`${world.shop}/account/#ownkey_code=`);
    const exchange = await emptyExchange;
    assert.equal(exchange.status(), 400);
    const empty = await emptyReport;
    assert.equal(empty.status(), 204);
    assert.deepEqual(empty.request().postDataJSON(), {
      attempt: (await exchange.json()).sign_in_attempt,
      transport: "storefront",
      failure: "empty_code",
      status: 400,
    });

    await mockExchange((request) => request.abort());
    const interruptedReport = report();
    await a.goto(`${world.shop}/account/#ownkey_code=okc_${"0".repeat(32)}`);
    const interrupted = await interruptedReport;
    assert.equal(interrupted.status(), 204);
    const { attempt, ...reportData } = interrupted.request().postDataJSON();
    assert.match(attempt, /^[0-9a-f-]{36}$/);
    assert.deepEqual(reportData, {
      transport: "storefront",
      failure: "network",
      status: null,
    });
    await account(a)
      .getByText("Something went wrong while signing you in.", { exact: false })
      .waitFor();

    await a.unroute(storefrontSession);
    await mockExchange((request) =>
      request.fulfill({ status: 502, contentType: "text/html", body: "<h1>Unavailable</h1>" }),
    );
    const brokenReply = report();
    await a.goto(`${world.shop}/account/#ownkey_code=okc_${"1".repeat(32)}`);
    const broken = await brokenReply;
    assert.equal(broken.status(), 204);
    assert.equal(broken.request().postDataJSON().failure, "invalid_reply");
    assert.equal(broken.request().postDataJSON().status, 502);

    await a.unroute(storefrontSession);
    const workerAttempt = "dd60147a-27cf-4ffd-9f78-ae251ca9ba0f";
    await mockExchange((request) =>
      request.fulfill({
        status: 429,
        json: { error: { code: "exchange_limited" }, sign_in_attempt: workerAttempt },
      }),
    );
    await a.route("**/v1/account/sessions", (request) =>
      request.fulfill({ status: 200, json: {} }),
    );
    const failedFallback = Promise.all([report(), report("bearer")]);
    await a.goto(`${world.shop}/account/#ownkey_code=okc_${"2".repeat(32)}`);
    const [storefront, bearer] = await failedFallback;
    assert.equal(storefront.status(), 204);
    assert.deepEqual(storefront.request().postDataJSON(), {
      attempt: workerAttempt,
      transport: "storefront",
      failure: "http",
      status: 429,
    });
    assert.equal(bearer.status(), 204);
    assert.equal(bearer.request().postDataJSON().failure, "invalid_reply");
    assert.equal(bearer.request().postDataJSON().status, 200);
    process.stdout.write(
      `${engine}: sign-in diagnostics for empty code, network, invalid responses and fallback passed\n`,
    );

    const buyer = await browser.newPage({ ignoreHTTPSErrors: true });
    await buyer.goto(`${world.shop}/account/`);
    await buyer.goto(await signInLink(buyer, world));
    await account(buyer).getByRole("button", { name: "Your account" }).waitFor();
    await buyerCookie(buyer.context(), world.shop);
    process.stdout.write(`${engine}: storefront email link established a buyer session\n`);
    await buyer.close();
  } finally {
    await browser.close();
  }
}

try {
  const world = await fixture();
  const args = process.argv.slice(2);
  const diagnosticsOnly = args.includes("--diagnostics-only");
  const keyVisibilityOnly = args.includes("--key-visibility-only");
  const engines = args.filter((arg) => !arg.startsWith("--"));
  for (const engine of engines.length ? engines : ["chromium", "webkit"]) {
    await world.reset();
    if (keyVisibilityOnly) {
      await verifyBuyerKeyVisibility(engine, world);
    } else {
      await verifySignInDiagnostics(engine, world);
      if (!diagnosticsOnly) {
        await verify(engine, world);
        await world.reset();
        await verifyBuyerKeyVisibility(engine, world);
      }
    }
  }
} finally {
  for (const close of cleanup.reverse()) await close();
  await rm(temporary, { recursive: true, force: true });
}
