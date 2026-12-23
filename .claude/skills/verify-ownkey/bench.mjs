import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { flows } from "./bench-flows.mjs";
import { startFront } from "./bench-front.mjs";
import { benchBrand, benchFixtures, benchToken, buyerCode } from "./bench-seed.mjs";
import { withBrowser } from "./browser.mjs";
import {
  appGet,
  build,
  createDevVars,
  worker,
  wrangler,
  wranglerBin,
  wranglerEnv,
} from "./local.mjs";

// Measured from Warsaw against production: one call from the Worker to D1, and one round trip from
// the browser to Cloudflare.
const d1Ms = 40;
const networkMs = 70;
const bytesPerSecond = (50 * 1_000_000) / 8;
const entry = fileURLToPath(new URL("./bench-worker.ts", import.meta.url));

/** Runs in the page: samples every painted frame from the measured action until told to stop. */
function recorder() {
  const visible = (selector, text) =>
    [...document.querySelectorAll(selector)].some(
      (element) =>
        element.checkVisibility() && (text === undefined || element.textContent.includes(text)),
    );
  const bench = { start: 0, frames: [], shift: 0, ready: null, dirty: false, armed: null };
  window.__bench = bench;
  const observe = () =>
    new MutationObserver((records) => {
      if (records.some(({ target }) => !target.parentElement?.closest(".avatar"))) {
        bench.dirty = true;
      }
    }).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
  observe();
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.startTime >= bench.start) bench.shift += entry.value;
    }
  }).observe({ type: "layout-shift", buffered: true });
  bench.arm = (event) => {
    bench.start = Number.POSITIVE_INFINITY;
    const begin = ({ timeStamp }) => {
      Object.assign(bench, { start: timeStamp, frames: [], shift: 0, ready: null, dirty: false });
    };
    addEventListener(event, begin, { capture: true, once: true });
  };
  const sample = () => {
    const dirty = bench.dirty;
    bench.dirty = false;
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      const now = performance.now();
      if (now >= bench.start) {
        const waiting = visible(".ok-skeleton, .account-skeleton");
        bench.frames.push({ at: now - bench.start, dirty, waiting });
        const { wanted } = bench;
        if (bench.ready === null && wanted) {
          const { selectors, gone, url } = wanted;
          if (
            selectors.every(({ selector, text }) => visible(selector, text)) &&
            !(gone && visible(gone.selector, gone.text)) &&
            (!url || location.href.includes(url)) &&
            !waiting
          ) {
            bench.ready = now - bench.start;
          }
        }
      }
      requestAnimationFrame(sample);
    };
    channel.port2.postMessage(0);
  };
  requestAnimationFrame(sample);
}

const asTarget = (item) => (typeof item === "string" ? { selector: item } : item);

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function openBench(browser, { hold }) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    serviceWorkers: "block",
    ignoreHTTPSErrors: true,
  });
  await context.addCookies([
    {
      name: "ownkey_session",
      value: benchToken,
      domain: "app.localhost",
      path: "/app",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.addInitScript(recorder);
  const pending = new Set();
  const requests = [];
  const failed = [];
  page.on("response", (response) => {
    if (response.status() >= 500) failed.push(new URL(response.url()).pathname);
  });
  page.on("request", (request) => {
    pending.add(request);
    requests.push(new URL(request.url()).pathname);
  });
  for (const event of ["requestfinished", "requestfailed"]) {
    page.on(event, (request) => pending.delete(request));
  }
  const session = await context.newCDPSession(page);
  await session.send("Network.enable");
  await session.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: networkMs,
    downloadThroughput: bytesPerSecond,
    uploadThroughput: bytesPerSecond,
  });
  let holding = false;
  if (hold) {
    await page.route("**/app/ops/**", async (route) => {
      if (holding) await delay(hold);
      await route.continue().catch(() => {});
    });
  }
  const quiet = async () => {
    for (let calm = 0; calm < 8; calm += 1) {
      await delay(50);
      if (pending.size > 0) calm = -1;
    }
  };
  return { context, page, session, requests, failed, quiet, holdNow: () => (holding = hold > 0) };
}

async function filmFrames(session, directory) {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  let first;
  session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    first ??= metadata.timestamp;
    const at = String(Math.round((metadata.timestamp - first) * 1000)).padStart(5, "0");
    writeFileSync(join(directory, `${at}.jpg`), Buffer.from(data, "base64"));
    void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await session.send("Page.startScreencast", { format: "jpeg", quality: 80, everyNthFrame: 1 });
}

async function measure(browser, config, flow, options) {
  const opened = await openBench(browser, options);
  const { context, page, session, requests, failed, quiet, holdNow } = opened;
  try {
    const wanted = {
      selectors: flow.ready.map(asTarget),
      gone: flow.gone && asTarget(flow.gone),
      url: flow.url,
    };
    const buyerUrl = `${config.api}/account/${benchBrand}#ownkey_code=${flow.buyer ? options.nextCode() : ""}`;
    const goto = flow.goto ? config.app + flow.goto : flow.buyer && !flow.click ? buyerUrl : null;
    if (flow.open) await page.goto(config.app + flow.open);
    else if (flow.buyer && flow.click) await page.goto(buyerUrl);
    if (flow.after) await page.locator(flow.after).waitFor();
    if (!goto || flow.open) await quiet();
    await flow.prepare?.(page);
    if (!goto) await quiet();
    if (options.film) await filmFrames(session, join(options.film, flow.id));
    holdNow();
    requests.length = 0;
    if (goto) {
      await page.addInitScript((value) => {
        window.__bench.wanted = value;
      }, wanted);
      await page.goto(goto, { waitUntil: "commit" });
    } else {
      const event = flow.type ? "input" : "click";
      const target = typeof flow.click === "function" ? await flow.click(page) : null;
      const locator = target ?? (flow.click ? page.locator(flow.click).first() : null);
      if (locator) {
        // A hand slows down over the control before it presses.
        const box = await locator.boundingBox();
        const [x, y] = [box.x + Math.min(box.width / 2, 60), box.y + box.height / 2];
        await page.mouse.move(x - 40, y - 24);
        await page.mouse.move(x, y, { steps: 6 });
        await delay(120);
      }
      await page.evaluate(
        ([value, name]) => {
          window.__bench.wanted = value;
          window.__bench.arm(name);
        },
        [wanted, event],
      );
      if (flow.type) {
        // Only the last character starts the clock: the wait a person feels is after typing.
        await page.keyboard.type(flow.type.slice(0, -1), { delay: 60 });
        await page.evaluate(() => window.__bench.arm("input"));
        await page.keyboard.type(flow.type.slice(-1));
      } else {
        await page.mouse.down();
        await page.mouse.up();
      }
    }
    await page.waitForFunction(() => window.__bench?.ready !== null, null, { polling: 50 });
    await quiet();
    if (options.film) await session.send("Page.stopScreencast");
    if (failed.length) throw new Error(`HTTP 5xx from ${failed.join(", ")}`);
    return await page.evaluate((count) => {
      const { frames, ready, shift } = window.__bench;
      const changed = frames.filter((frame) => frame.dirty);
      let waiting = 0;
      let gap = 0;
      for (let index = 1; index < frames.length; index += 1) {
        const step = frames[index].at - frames[index - 1].at;
        if (frames[index].waiting) waiting += step;
        gap = Math.max(gap, step);
      }
      return {
        first: changed[0]?.at ?? ready,
        ready,
        settled: Math.max(ready, changed.at(-1)?.at ?? 0),
        waiting,
        shift,
        gap,
        requests: count,
      };
    }, requests.length);
  } finally {
    await context.close();
  }
}

async function start(config, state, keepData) {
  if (!keepData) rmSync(state, { recursive: true, force: true });
  mkdirSync(state, { recursive: true, mode: 0o700 });
  createDevVars();
  await build();
  const persist = ["--persist-to", join(state, "data")];
  if (!keepData) {
    await wrangler(config, ["d1", "migrations", "apply", "ownkey-staging", "--local", ...persist]);
    const file = join(state, "bench.sql");
    writeFileSync(file, benchFixtures(Array.from({ length: 400 }, (_, i) => buyerCode(i))));
    await wrangler(config, [
      ...["d1", "execute", "ownkey-staging", "--local", "--yes"],
      ...["--file", file, ...persist],
    ]);
  } else {
    // A sign-in code works once.
    await wrangler(config, [
      ...["d1", "execute", "ownkey-staging", "--local", "--yes", ...persist, "--command"],
      "UPDATE sessions SET used_at = NULL WHERE kind = 'signin_code'",
    ]);
  }
  const vars = {
    APP_ORIGIN: config.app,
    API_ORIGIN: config.api,
    SELLER_SIGNUP_ENABLED: "false",
    PROVIDER_CONNECTION_MODE: "all",
    BENCH_D1_MS: String(d1Ms),
  };
  const child = spawn(
    process.execPath,
    [
      ...[wranglerBin, "dev", entry, "--config", join(worker, "wrangler.jsonc")],
      ...["--env", "staging", "--local", ...persist],
      ...["--ip", "127.0.0.1", "--port", String(config.port), "--infer-origin-from-routes=false"],
      // Wrangler rewrites the Origin header to its own protocol.
      ...["--upstream-protocol", "https"],
      ...["--log-level", "error", "--show-interactive-dev-session=false"],
      ...Object.entries(vars).flatMap(([name, value]) => ["--var", `${name}:${value}`]),
    ],
    { cwd: worker, env: wranglerEnv(config), stdio: ["ignore", "ignore", "inherit"] },
  );
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (child.exitCode !== null) throw new Error("The bench Worker exited");
    const ready = await appGet(config, "/health", { Host: new URL(config.api).host }).then(
      ({ status }) => status === 200,
      () => false,
    );
    if (ready) return child;
    await delay(250);
  }
  child.kill();
  throw new Error("The bench Worker did not start");
}

export async function bench(local, ids, { runs, hold, film, json, keepData }) {
  const port = local.port + 1;
  const config = {
    ...local,
    app: `https://app.localhost:${port}`,
    api: `https://api.localhost:${port}`,
  };
  const chosen = ids.length ? flows.filter(({ id }) => ids.includes(id)) : flows;
  if (ids.length && chosen.length !== ids.length) {
    throw new Error(`Bench flows: ${flows.map(({ id }) => id).join(" ")}`);
  }
  const state = join(config.state, "bench");
  const child = await start(config, state, keepData);
  const stopFront = await startFront({ port, workerPort: local.port, state });
  let code = Math.floor(Date.now() / 1000) % 200;
  const options = { hold, film, nextCode: () => buyerCode(code++ % 400) };
  const results = {};
  try {
    await withBrowser(config, async (browser) => {
      process.stdout.write(
        "flow                     first  ready (min-max)       settled  waiting  shift   gap  requests\n",
      );
      for (const flow of chosen) {
        const samples = [];
        for (let run = 0; run < runs; run += 1) {
          try {
            samples.push(await measure(browser, config, flow, options));
          } catch (error) {
            process.stderr.write(`fail ${flow.id} ${error.message.split("\n")[0]}\n`);
            process.exitCode = 1;
          }
          if (flow.writes) {
            await wrangler(config, [
              ...["d1", "execute", "ownkey-staging", "--local", "--yes"],
              ...["--persist-to", join(state, "data"), "--command", flow.writes],
            ]);
          }
        }
        if (!samples.length) continue;
        const of = (key) => median(samples.map((sample) => sample[key]));
        const ms = (value) => String(Math.round(value));
        const ready = samples.map((sample) => sample.ready);
        const range = `${ms(of("ready"))} (${ms(Math.min(...ready))}-${ms(Math.max(...ready))})`;
        results[flow.id] = samples;
        process.stdout.write(
          `${flow.id.padEnd(22)}${ms(of("first")).padStart(8)}  ${range.padEnd(20)}${ms(of("settled")).padStart(9)}${ms(of("waiting")).padStart(9)}${of("shift").toFixed(3).padStart(7)}${ms(of("gap")).padStart(6)}${String(of("requests")).padStart(10)}\n`,
        );
      }
    });
  } finally {
    stopFront();
    child.kill();
    if (json) writeFileSync(json, JSON.stringify(results));
  }
}
