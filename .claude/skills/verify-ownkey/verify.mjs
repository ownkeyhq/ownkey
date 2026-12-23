#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { bench } from "./bench.mjs";
import {
  browserProblems,
  checkDownload,
  checkOutline,
  openPage,
  openPath,
  screenshot,
  settle,
  storedSessionStatus,
  verifyReadOps,
  withBrowser,
} from "./browser.mjs";
import { checkBuyerInstructions } from "./buyer-instructions.mjs";
import { eddEnvelope } from "./edd.mjs";
import {
  build,
  command,
  installPresent,
  local,
  root,
  serve,
  serverStatus,
  start,
  stop,
} from "./local.mjs";
import { buyerSignInLink, requireSeed, seed, signInLink } from "./seed.mjs";

const featureMap = JSON.parse(readFileSync(new URL("./features.json", import.meta.url), "utf8"));
const { features, shared, routeSource, routes, omit } = featureMap;
const buyerRoute = "/account/:brand";
const buyerRouteSource = "apps/worker/src/web.ts";

const help = `Usage: node .claude/skills/verify-ownkey/verify.mjs <command> [--port <port>]
  serve
  start
  stop
  doctor
  seed
  signin --seller full|empty --role owner|support
  shot --path </path?query> [--click <selector>]... [--hover <selector>] [--eval <js>] [--press <key>]... --out <file.png>
  list [--affected <base>]
  check <id>...|--all [--out <dir>] [--block <url glob>]
  buyer-instructions --out <dir>
  telemetry-startup
  map
  bench [<flow>...] [--runs <n>] [--hold <ms>] [--film <dir>] [--json <file>] [--keep-data]
  shot and check accept --width <px> --theme light|dark --role owner|support.
  shot also accepts --seller full|empty.
`;
const {
  values,
  positionals: [action, ...ids],
} = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string" },
    width: { type: "string", default: "1280" },
    theme: { type: "string", default: "light" },
    role: { type: "string", default: "owner" },
    seller: { type: "string", default: "full" },
    path: { type: "string" },
    out: { type: "string" },
    click: { type: "string", multiple: true, default: [] },
    hover: { type: "string" },
    eval: { type: "string" },
    press: { type: "string", multiple: true, default: [] },
    affected: { type: "string" },
    block: { type: "string" },
    all: { type: "boolean" },
    runs: { type: "string", default: "5" },
    hold: { type: "string", default: "0" },
    film: { type: "string" },
    json: { type: "string" },
    "keep-data": { type: "boolean" },
    help: { type: "boolean" },
  },
});

function print(line) {
  process.stdout.write(`${line}\n`);
}

function fail(line) {
  const message = line.replace(/okc_[0-9a-hjkmnp-tv-z]{32}/g, "[sign-in code]");
  process.stderr.write(`fail ${message.replace(/\s+/g, " ")}\n`);
  process.exitCode = 1;
}

function matches(glob, path) {
  const pieces = glob.match(/\*\*\/|\*\*|\*|\?|[^*?]+/g) ?? [];
  const expressions = { "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" };
  return new RegExp(
    `^${pieces.map((part) => expressions[part] ?? part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")}$`,
  ).test(path);
}

async function gitFiles(args) {
  const { stdout } = await command("git", args);
  return stdout.split("\0").filter(Boolean);
}

async function list() {
  const base = values.affected;
  if (!base) {
    for (const feature of features) print(feature.id);
    return;
  }
  const [changed, untracked] = await Promise.all([
    gitFiles(["diff", "--no-renames", "--name-only", "-z", base, "--"]),
    gitFiles(["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const affected = new Set();
  for (const file of new Set([...changed, ...untracked])) {
    const mapped = shared.some((glob) => matches(glob, file))
      ? features
      : features.filter((feature) => feature.code.some((glob) => matches(glob, file)));
    if (mapped.length === 0) process.stderr.write(`unmapped ${file}\n`);
    for (const feature of mapped) affected.add(feature.id);
  }
  for (const { id } of features) if (affected.has(id)) print(id);
}

async function map() {
  const tracked = await gitFiles(["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  const files = tracked.filter((file) => existsSync(join(root, file)));
  const source = readFileSync(join(root, routeSource), "utf8");
  const found = new Set(
    Array.from(source.matchAll(/\bpath:\s*["'](\/[^"']*)["']/g), ([, path]) => path),
  );
  if (/\bnotFoundComponent:/.test(source)) found.add("*");
  const workerRoutes = readFileSync(join(root, buyerRouteSource), "utf8");
  if (workerRoutes.includes(`app.get("${buyerRoute}"`)) found.add(buyerRoute);
  for (const route of found) if (!routes.includes(route)) fail(`undeclared route ${route}`);
  for (const route of routes) {
    if (!found.has(route)) {
      fail(`route ${route} missing from ${route === buyerRoute ? buyerRouteSource : routeSource}`);
    }
    if (!features.some((entry) => entry.route === route) && !omit[route]) {
      fail(`uncovered route ${route}`);
    }
  }
  for (const { id, route, code } of features) {
    if (!routes.includes(route)) fail(`${id} uses undeclared route ${route}`);
    for (const glob of code)
      if (!files.some((file) => matches(glob, file))) fail(`${id} code matches nothing: ${glob}`);
  }
  if (!process.exitCode) print(`ok map ${features.length} features, ${routes.length} routes`);
}

async function doctor(config) {
  if (installPresent()) print("ok install");
  else fail("install missing; run pnpm install");
  const status = await serverStatus(config);
  if (status === "ready") print(`ok local Worker ${config.app}`);
  else fail(`Worker ${status}; run verify.mjs start`);
  const problems = browserProblems();
  for (const problem of problems) fail(problem);
  if (!problems.length) print("ok Google Chrome and playwright-core");
  if (status !== "ready") return;
  if ((await storedSessionStatus(config)) === 200) print("ok full owner session");
  else fail("full owner session missing or expired; run verify.mjs seed");
}

function browserOptions() {
  const { seller, role, theme, block } = values;
  const width = Number(values.width);
  if (!Number.isSafeInteger(width) || width < 1) throw new Error("Invalid width");
  if (!["light", "dark"].includes(theme)) throw new Error("Theme must be light or dark");
  if (!["owner", "support"].includes(role)) throw new Error("Role must be owner or support");
  if (!["full", "empty"].includes(seller)) throw new Error("Seller must be full or empty");
  return { width, theme, role, seller, block, session: true };
}

async function prepareBrowser(config) {
  const status = await start(config);
  if (status === "reused") await build();
}

async function applySteps(page, steps, file) {
  const routes = [];
  for (const step of steps) {
    const width = page.viewportSize()?.width ?? Infinity;
    if ((step.minWidth && width < step.minWidth) || (step.maxWidth && width > step.maxWidth))
      continue;
    if (step.respond) {
      if (!step.with?.length) throw new Error(`No responses for ${step.respond}`);
      let index = 0;
      const routed = { glob: step.respond, hits: 0 };
      routes.push(routed);
      await page.route(step.respond, async (route) => {
        routed.hits += 1;
        const response = step.with[Math.min(index++, step.with.length - 1)];
        if (response.after) await page.locator(response.after).waitFor({ state: "visible" });
        if (response.passthrough) return route.continue();
        const body = response.file
          ? JSON.parse(readFileSync(new URL(response.file, import.meta.url), "utf8"))
          : response.body;
        if (!response.hold) return route.fulfill({ status: response.status, json: body });
      });
    } else if (step.click) await page.locator(step.click).click();
    else if (step.hover) await page.locator(step.hover).hover();
    else if (step.tap) await page.locator(step.tap).tap();
    else if (step.outline) await checkOutline(page, step.outline);
    else if (step.separate) {
      const { left, right } = step.separate;
      async function box(selector) {
        const item = page.locator(selector);
        await item.waitFor({ state: "visible" });
        return item.boundingBox();
      }
      const [first, second] = await Promise.all([box(left), box(right)]);
      if (!first || !second || first.x + first.width > second.x)
        throw new Error(`Expected ${left} to fit before ${right}`);
    } else if (step.download) await checkDownload(page, step.download, step.filename);
    else if (step.files) {
      const files = step.value.map(({ name, size, fill = 0, fixture }) => {
        if (fixture === "edd-envelope") return eddEnvelope();
        if (fixture === "brand-logo") {
          return {
            name,
            mimeType: "image/png",
            buffer: Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgcPgPAAGDAUDj26nXAAAAAElFTkSuQmCC",
              "base64",
            ),
          };
        }
        return {
          name,
          mimeType: name.endsWith(".json") ? "application/json" : "application/zip",
          buffer: Buffer.alloc(size, fill),
        };
      });
      await page.locator(step.files).setInputFiles(files);
    } else if (step.unblock) await page.context().unrouteAll();
    else if (step.historyPush) {
      await page.evaluate((path) => {
        const url = new URL(path, location.href);
        if (url.origin !== location.origin) throw new Error("History step must stay on the app");
        history.pushState(history.state, "", url);
      }, step.historyPush);
    } else if (step.back) await page.goBack();
    else if (step.shot) await screenshot(page, file.replace(/\.png$/, `-${step.shot}.png`));
    else if (step.key) await page.keyboard.press(step.key);
    else if (step.reload) {
      // A reload cancels font downloads still in flight, which the asset check reports as failures.
      await page.evaluate(() => document.fonts.ready);
      await page.reload();
    } else if (step.wait) await page.locator(step.wait).waitFor({ state: "visible" });
    else if (step.hidden) await page.locator(step.hidden).waitFor({ state: "hidden" });
    else if (step.fill) await page.locator(step.fill).fill(step.value);
    else if (step.paste) {
      await page.locator(step.paste).evaluate((editor, html) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/html", html);
        editor.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      }, step.value);
    } else if (step.press) await page.locator(step.press).press(step.value);
    else if (step.type) await page.locator(step.type).pressSequentially(step.value);
    else if (step.select) await page.locator(step.select).selectOption(step.value);
    else throw new Error(`Unknown feature step: ${JSON.stringify(step)}`);
  }
  return routes;
}

async function checkFeature(browser, config, options, feature, file) {
  let opened;
  try {
    const buyer = feature.route === buyerRoute;
    opened = await openPage(browser, config, {
      ...options,
      forcedColors: feature.forcedColors,
      hasTouch: feature.touch,
      width: feature.fitViewport?.width ?? options.width,
      session: !buyer && feature.session !== false,
      seller: feature.seller ?? options.seller,
    });
    const { page } = opened;
    const steps = feature.steps ?? [];
    // The dashboard starts reading while it loads, so its first responses are ready before that.
    const ahead = buyer ? 0 : steps.findIndex(({ respond }) => !respond);
    const early = await applySteps(page, ahead < 0 ? steps : steps.slice(0, ahead), file);
    if (buyer) {
      const url = new URL(feature.path, config.api);
      if (url.origin !== config.api) throw new Error("Expected a local buyer account path");
      const response = await page.goto(
        feature.session === false ? url.href : await buyerSignInLink(config, feature.path),
      );
      if (!response?.ok()) throw new Error(`Buyer account returned HTTP ${response?.status()}`);
    } else await openPath(page, config, feature.path);
    const routes = [
      ...early,
      ...(ahead < 0 ? [] : await applySteps(page, steps.slice(ahead), file)),
    ];
    await page.waitForURL(({ pathname, search, hash }) =>
      new RegExp(feature.url).test(pathname + search + hash),
    );
    for (const selector of [feature.proof].flat()) {
      await page.locator(selector).waitFor({ state: "visible" });
    }
    const missed = routes.filter((routed) => routed.hits === 0).map((routed) => routed.glob);
    if (missed.length) throw new Error(`No request matched respond ${missed.join(", ")}`);
    await settle(page, { pending: feature.pending });
    await screenshot(page, file);
    if (opened.failures.length) throw new Error(opened.failures.join("; "));
    if (feature.fitViewport) {
      const { selector } = feature.fitViewport;
      const { viewport, pageWidth, left, right } = await page
        .locator(selector)
        .evaluate((element) => {
          const { clientWidth, scrollWidth } = document.documentElement;
          const { left, right } = element.getBoundingClientRect();
          return { viewport: clientWidth, pageWidth: scrollWidth, left, right };
        });
      const widths = `viewport ${viewport}px, document ${pageWidth}px, ${selector} right edge ${Math.ceil(right)}px`;
      if (
        viewport !== feature.fitViewport.width ||
        pageWidth > viewport ||
        left < 0 ||
        right > viewport
      ) {
        throw new Error(widths);
      }
      print(`ok ${feature.id} ${widths}`);
      return;
    }
    print(`ok ${feature.id}`);
  } catch (error) {
    let capture = "screenshot unavailable";
    if (opened) {
      try {
        await screenshot(opened.page, file);
        capture = file;
      } catch {}
    }
    const reason = opened?.failures.join("; ") || error.message;
    fail(`${feature.id} ${reason} ${capture}`);
  } finally {
    await opened?.context.close();
  }
}

async function check(config) {
  const options = browserOptions();
  if (Boolean(values.all) === ids.length > 0) {
    throw new Error("Pass feature ids or --all");
  }
  const selected = values.all
    ? features.filter((feature) => !feature.writes)
    : [...new Set(ids)].map((id) => {
        const feature = features.find((entry) => entry.id === id);
        if (!feature) throw new Error(`Unknown feature: ${id}`);
        return feature;
      });
  await prepareBrowser(config);
  if (selected.some((feature) => feature.session !== false || feature.route === buyerRoute)) {
    await requireSeed(config);
  }
  const out = values.out ? resolve(values.out) : mkdtempSync(join(config.state, "screenshots-"));
  print(`screenshots ${out}`);
  await withBrowser(config, async (browser) => {
    for (const feature of selected) {
      if (
        (feature.minWidth && options.width < feature.minWidth) ||
        (feature.maxWidth && options.width > feature.maxWidth) ||
        (feature.role && options.role !== feature.role)
      ) {
        print(`skip ${feature.id}`);
      } else {
        await checkFeature(browser, config, options, feature, join(out, `${feature.id}.png`));
      }
    }
  });
}

async function shot(config) {
  if (!values.path || !values.out?.endsWith(".png")) {
    throw new Error("shot requires --path </path?query> and --out <file.png>");
  }
  const options = browserOptions();
  await prepareBrowser(config);
  await withBrowser(config, async (browser) => {
    const buyer = values.path.startsWith("/account/");
    const { context, page, failures } = await openPage(browser, config, {
      ...options,
      session: !buyer,
    });
    try {
      if (buyer) await page.goto(await buyerSignInLink(config, values.path));
      else await openPath(page, config, values.path);
      await applySteps(
        page,
        values.click.map((click) => ({ click })),
      );
      await settle(page);
      if (values.hover) await page.locator(values.hover).first().hover();
      if (values.eval) print(JSON.stringify(await page.evaluate(values.eval)));
      for (const key of values.press) await page.keyboard.press(key);
      const file = resolve(values.out);
      await screenshot(page, file);
      if (failures.length) throw new Error(failures.join("; "));
      print(`ok screenshot ${file}`);
    } finally {
      await context.close();
    }
  });
}

async function main() {
  if (values.help || !action) {
    process.stdout.write(help);
    return;
  }
  if (action !== "check" && action !== "bench" && ids.length)
    throw new Error(`Unexpected argument: ${ids[0]}`);
  if (action === "list") return list();
  if (action === "map") return map();
  const config = local(values.port);
  switch (action) {
    case "serve":
      return serve(config);
    case "start":
      print(`ok ${await start(config)} ${config.app}`);
      return;
    case "stop":
      print(`ok ${await stop(config)}`);
      return;
    case "doctor":
      return doctor(config);
    case "seed":
      if ((await serverStatus(config)) !== "ready") throw new Error("Run verify.mjs start first");
      mkdirSync(config.state, { recursive: true, mode: 0o700 });
      await seed(config);
      print("ok seeded full and empty sellers");
      return withBrowser(config, (browser) => verifyReadOps(browser, config));
    case "signin": {
      const { seller, role } = browserOptions();
      print(await signInLink(config, seller, role));
      return;
    }
    case "check":
      return check(config);
    case "telemetry-startup": {
      const { checkTelemetryStartup } = await import("./telemetry.mjs");
      await checkTelemetryStartup(config);
      print("ok dashboard dependency error reached Sentry before React mounted");
      return;
    }
    case "buyer-instructions":
      if (!values.out) throw new Error("buyer-instructions requires --out");
      await prepareBrowser(config);
      await checkBuyerInstructions(config, browserOptions(), resolve(values.out));
      print("ok buyer instructions in the email outbox, hosted purchase, embed and account");
      return;
    case "shot":
      return shot(config);
    case "bench":
      return bench(config, ids, {
        runs: Number(values.runs),
        hold: Number(values.hold),
        film: values.film && resolve(values.film),
        json: values.json && resolve(values.json),
        keepData: values["keep-data"],
      });
    default:
      throw new Error(`Unknown command: ${action}`);
  }
}

try {
  await main();
} catch (error) {
  fail(error.message);
}
