import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { appGet, readJson } from "./local.mjs";
import { readOps, seedUser, signInLink } from "./seed.mjs";

const chrome =
  process.env.OWNKEY_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const cache = join(homedir(), ".cache/ownkey-verify");
const install = "npm i --prefix ~/.cache/ownkey-verify playwright-core";
const driver = process.env.OWNKEY_PLAYWRIGHT
  ? resolve(process.env.OWNKEY_PLAYWRIGHT)
  : join(cache, "node_modules/playwright-core");

export function browserProblems() {
  const problems = [];
  if (!existsSync(join(driver, "index.mjs")))
    problems.push(`playwright-core missing; run ${install}`);
  if (!existsSync(chrome)) problems.push(`Install Google Chrome at ${chrome}`);
  return problems;
}

export async function withBrowser(config, work) {
  const errors = browserProblems();
  if (errors.length) throw new Error(errors.join("; "));
  const { chromium } = await import(pathToFileURL(join(driver, "index.mjs")).href);
  mkdirSync(config.state, { recursive: true, mode: 0o700 });
  const oldTmp = process.env.TMPDIR;
  process.env.TMPDIR = config.state;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: chrome, headless: true });
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
  }
  try {
    return await work(browser);
  } finally {
    await browser.close();
  }
}

function storageFile(config, seller, role) {
  return join(config.state, `session-${seller}-${role}.json`);
}

export async function storedSessionStatus(config) {
  const state = readJson(storageFile(config, "full", "owner"));
  if (!state) return 401;
  const cookie = state.cookies.find((item) => item.name === "ownkey_session");
  if (!cookie) return 401;
  const response = await appGet(config, "/app/me", { Cookie: `ownkey_session=${cookie.value}` });
  return response.status;
}

export async function openPage(browser, config, options) {
  const { width, theme, session, seller, role, block, forcedColors, hasTouch } = options;
  const file = storageFile(config, seller, role);
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    colorScheme: theme,
    forcedColors,
    hasTouch,
    storageState: session ? readJson(file) : undefined,
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const failures = [];
    const ownAsset = (request) => {
      const { origin, pathname } = new URL(request.url());
      return (origin === config.app || origin === config.api) && pathname.startsWith("/assets/");
    };
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("dialog", (dialog) => {
      failures.push(`dialog: ${dialog.message()}`);
      void dialog.dismiss();
    });
    page.on("requestfailed", (request) => {
      const errorText = request.failure()?.errorText;
      // Chrome cancels the low-priority favicon request (type "other") when the page navigates.
      if (request.resourceType() === "other" && errorText === "net::ERR_ABORTED") return;
      if (ownAsset(request)) {
        failures.push(`asset ${new URL(request.url()).pathname}: ${errorText}`);
      }
    });
    page.on("response", (response) => {
      if (response.status() >= 400 && ownAsset(response.request())) {
        failures.push(`asset ${new URL(response.url()).pathname}: HTTP ${response.status()}`);
      }
    });

    if (session) {
      const expected = seedUser(seller, role);
      const endpoint = `${config.app}/app/me`;
      let me = await page.goto(endpoint);
      if (me?.status() === 401) {
        const link = await signInLink(config, seller, role);
        const exchanged = () =>
          page.waitForResponse(
            (response) =>
              response.url() === `${config.app}/app/session` &&
              response.request().method() === "POST",
          );
        await Promise.all([exchanged(), page.goto(link)]);
        // The fixture link was not asked for in this browser.
        const [result] = await Promise.all([
          exchanged(),
          page.getByRole("button", { name: "Sign in" }).click(),
        ]);
        if (result.status() !== 200)
          throw new Error(`Sign-in exchange returned HTTP ${result.status()}`);
        me = await page.goto(endpoint);
        if (me?.status() === 200) {
          const scratch = `${file}.${process.pid}`;
          writeFileSync(scratch, JSON.stringify(await context.storageState()), { mode: 0o600 });
          renameSync(scratch, file);
        }
      }
      if (me?.status() !== 200) throw new Error(`/app/me returned HTTP ${me?.status()}`);
      const user = await me.json();
      if (
        user.seller_id !== expected.sellerId ||
        user.email !== expected.email ||
        user.role !== role
      ) {
        throw new Error(`Expected a ${seller} ${role} session`);
      }
    }
    if (block) await context.route(block, (route) => route.abort("blockedbyclient"));
    return { page, context, failures };
  } catch (error) {
    await context.close();
    throw error;
  }
}

export function localUrl(config, path) {
  const url = new URL(path, config.app);
  if (!path.startsWith("/") || url.origin !== config.app) {
    throw new Error(`Expected a local dashboard path: ${path}`);
  }
  return url;
}

export async function openPath(page, config, path) {
  const response = await page.goto(localUrl(config, path).href);
  if (response && !response.ok()) throw new Error(`Dashboard returned HTTP ${response.status()}`);
}

export async function settle(page, { pending = false } = {}) {
  if (!pending) await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

export async function checkOutline(page, selector) {
  const surface = page.locator(selector);
  await surface.waitFor({ state: "visible" });
  const outline = await surface.evaluate((element) => {
    const probe = document.createElement("span");
    probe.style.cssText = "color: CanvasText; background-color: Canvas; forced-color-adjust: none";
    document.body.append(probe);
    const { color: canvasText, backgroundColor: canvas } = getComputedStyle(probe);
    probe.remove();
    const { backgroundColor, outlineColor, outlineOffset, outlineStyle, outlineWidth } =
      getComputedStyle(element);
    return {
      active: matchMedia("(forced-colors: active)").matches,
      backgroundColor,
      canvas,
      canvasText,
      outlineColor,
      outlineOffset,
      outlineStyle,
      outlineWidth,
    };
  });
  const width = Number.parseFloat(outline.outlineWidth);
  if (
    !outline.active ||
    outline.outlineStyle !== "solid" ||
    width <= 0 ||
    Number.parseFloat(outline.outlineOffset) > -width ||
    outline.outlineColor !== outline.canvasText ||
    outline.outlineColor === outline.canvas ||
    outline.outlineColor === outline.backgroundColor
  ) {
    throw new Error(`Expected a visible system outline on ${selector}: ${JSON.stringify(outline)}`);
  }
}

export async function checkDownload(page, selector, filename) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator(selector).click(),
  ]);
  const failure = await download.failure();
  if (failure || download.suggestedFilename() !== filename) {
    throw new Error(
      `Expected completed download ${filename}: ${failure ?? download.suggestedFilename()}`,
    );
  }
}

export async function screenshot(page, file) {
  mkdirSync(dirname(file), { recursive: true });
  await page.screenshot({ path: file, fullPage: true, animations: "disabled" });
}

export async function verifyReadOps(browser, config) {
  const { page, context } = await openPage(browser, config, {
    width: 1280,
    theme: "light",
    seller: "full",
    role: "owner",
    session: true,
  });
  try {
    const results = await page.evaluate(
      async (ops) =>
        Promise.all(
          ops.map(async ([name, input]) => {
            const response = await fetch(`/app/ops/${name}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(input),
            });
            return [
              name,
              response.status,
              response.status === 200 ? "" : (await response.text()).slice(0, 300),
            ];
          }),
        ),
      readOps,
    );
    let failed = false;
    for (const [name, status, detail] of results) {
      if (status === 200) process.stdout.write(`ok ${name} HTTP 200\n`);
      else {
        process.stderr.write(`fail ${name} HTTP ${status} ${detail.replace(/\s+/g, " ")}\n`);
        failed = true;
      }
    }
    if (failed) process.exitCode = 1;
  } finally {
    await context.close();
  }
}
