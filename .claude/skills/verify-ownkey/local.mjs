import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { get } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
export const worker = join(root, "apps/worker");
const wranglerBin = join(worker, "node_modules/wrangler/bin/wrangler.js");
const gateBin = join(homedir(), "work/oner/bin/devservers.mjs");
const cli = fileURLToPath(new URL("./verify.mjs", import.meta.url));
const run = promisify(execFile);

export function readJson(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

export function local(portOption) {
  const fromOption = portOption ?? process.env.OWNKEY_PORT;
  const launch = fromOption === undefined ? readJson(join(root, ".claude/launch.json")) : undefined;
  const port = Number(
    fromOption ?? launch?.configurations?.find((config) => config.name === "web")?.port ?? 3700,
  );
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
  const checkout = createHash("sha256").update(root).digest("hex").slice(0, 20);
  const state = join(tmpdir(), `ownkey-verify-${checkout}`, String(port));
  return {
    port,
    state,
    app: `http://app.localhost:${port}`,
    api: `http://api.localhost:${port}`,
    log: join(state, "worker.log"),
    owner: join(state, "server.json"),
  };
}

export async function command(file, args, options = {}) {
  try {
    return await run(file, args, { cwd: root, ...options });
  } catch (error) {
    throw new Error(
      [file, error.code, error.stderr?.trim() || error.stdout?.trim()].filter(Boolean).join(" "),
    );
  }
}

export function installPresent() {
  return existsSync(wranglerBin) && existsSync(join(root, "apps/web/node_modules/.bin/vite"));
}

export async function gate() {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await run(process.execPath, [gateBin, "gate", "--wait", "0"]);
      return;
    } catch (error) {
      if (error.code !== 75 || attempt === 20) {
        throw new Error(
          error.stderr?.trim() || error.stdout?.trim() || `Dev server gate exited ${error.code}`,
        );
      }
    }
    await delay(30_000);
  }
}

function wranglerEnv(config) {
  return {
    ...process.env,
    XDG_CONFIG_HOME: join(config.state, "config"),
    WRANGLER_LOG_PATH: join(config.state, "wrangler"),
    WRANGLER_SEND_METRICS: "false",
  };
}

function wrangler(config, args) {
  return command(process.execPath, [wranglerBin, ...args, "--env", "staging"], {
    cwd: worker,
    env: wranglerEnv(config),
  });
}

export async function d1(config, input) {
  mkdirSync(config.state, { recursive: true, mode: 0o700 });
  await wrangler(config, ["d1", "execute", "ownkey-staging", "--local", "--json", ...input]);
}

export async function build() {
  await command("pnpm", ["--filter", "@ownkey/web", "build"]);
}

function createDevVars() {
  try {
    writeFileSync(
      join(worker, ".dev.vars"),
      `CREDENTIALS_KEY=${randomBytes(32).toString("base64")}\nDOWNLOAD_HMAC_KEY=${randomBytes(32).toString("base64")}\n`,
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

export async function serve(config) {
  await gate();
  mkdirSync(config.state, { recursive: true, mode: 0o700 });
  createDevVars();
  await build();
  process.stdout.write("ok build @ownkey/web\n");
  const migration = await wrangler(config, [
    "d1",
    "migrations",
    "apply",
    "ownkey-staging",
    "--local",
  ]);
  process.stdout.write(migration.stdout);
  const child = spawn(
    process.execPath,
    [
      wranglerBin,
      "dev",
      "--env",
      "staging",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(config.port),
      "--infer-origin-from-routes=false",
      "--var",
      `APP_ORIGIN:${config.app}`,
      "--var",
      `API_ORIGIN:${config.api}`,
      "--var",
      "SELLER_SIGNUP_ENABLED:false",
      "--var",
      "ENVIRONMENT:staging",
    ],
    { cwd: worker, env: wranglerEnv(config), stdio: "inherit" },
  );
  const onTerm = () => child.kill("SIGTERM");
  const onInt = () => child.kill("SIGINT");
  process.once("SIGTERM", onTerm);
  process.once("SIGINT", onInt);
  try {
    await new Promise((done, fail) => {
      child.once("error", fail);
      child.once("exit", (code, signal) => {
        if (code === 0 || signal === "SIGTERM" || signal === "SIGINT") done();
        else fail(new Error(`Wrangler exited ${code ?? signal}`));
      });
    });
  } finally {
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
  }
}

async function lsof(args) {
  try {
    return (await run("lsof", args)).stdout.trim();
  } catch (error) {
    if (error.code === 1 && !error.stderr) return "";
    throw error;
  }
}

async function listeners(config) {
  const pids = await lsof(["-nP", `-tiTCP:${config.port}`, "-sTCP:LISTEN"]);
  return pids ? pids.split(/\s+/) : [];
}

export function appGet(config, path, headers = {}) {
  return new Promise((done, fail) => {
    const request = get(
      {
        hostname: "127.0.0.1",
        port: config.port,
        path,
        headers: { Host: new URL(config.app).host, ...headers },
        timeout: 2_000,
      },
      async (response) => {
        try {
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          done({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") });
        } catch (error) {
          fail(error);
        }
      },
    );
    request.once("timeout", () => request.destroy(new Error("Local Worker request timed out")));
    request.once("error", fail);
  });
}

export async function serverStatus(config) {
  const pids = await listeners(config);
  if (pids.length === 0) return "down";
  for (const pid of pids) {
    const cwd = await lsof(["-a", "-p", pid, "-d", "cwd", "-Fn"]);
    if (cwd.split("\n").some((entry) => entry === `n${root}` || entry === `n${worker}`)) {
      try {
        const response = await appGet(config, "/");
        if (response.status === 200 && response.body.includes(`"api_origin":"${config.api}"`)) {
          return "ready";
        }
      } catch {}
      return "starting";
    }
  }
  return "foreign";
}

async function identity(pid) {
  try {
    return (await run("ps", ["-p", String(pid), "-o", "lstart=", "-o", "command="])).stdout.trim();
  } catch (error) {
    if (error.code === 1) return null;
    throw error;
  }
}

async function waitForServer(config, pid) {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const status = await serverStatus(config);
    if (status === "ready") return;
    if (status === "foreign" || (pid && !(await identity(pid)))) break;
    await delay(500);
  }
  throw new Error(`Local Worker did not answer at ${config.app}; see ${config.log}`);
}

export async function start(config) {
  const status = await serverStatus(config);
  if (status === "foreign") throw new Error(`Port ${config.port} belongs to another process`);
  const previous = readJson(config.owner);
  if (status !== "down" || (previous && previous.identity === (await identity(previous.pid)))) {
    await waitForServer(config);
    return "reused";
  }
  await gate();
  mkdirSync(config.state, { recursive: true, mode: 0o700 });
  const log = openSync(config.log, "w", 0o600);
  let child;
  try {
    child = spawn(process.execPath, [cli, "serve", "--port", String(config.port)], {
      cwd: root,
      detached: true,
      stdio: ["ignore", log, log],
    });
    await new Promise((done, fail) => {
      child.once("spawn", done);
      child.once("error", fail);
    });
  } finally {
    closeSync(log);
  }
  child.unref();
  const started = await identity(child.pid);
  if (started === null) throw new Error(`Local Worker exited; see ${config.log}`);
  writeFileSync(config.owner, JSON.stringify({ pid: child.pid, identity: started }), {
    mode: 0o600,
  });
  try {
    await waitForServer(config, child.pid);
  } catch (error) {
    await stop(config);
    throw error;
  }
  return "started";
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

export async function stop(config) {
  const owned = readJson(config.owner);
  if (!owned) return "already stopped";
  if (owned.identity !== (await identity(owned.pid))) {
    rmSync(config.owner);
    return "already stopped";
  }
  signalGroup(owned.pid, "SIGTERM");
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const status = await serverStatus(config);
    if ((status === "down" || status === "foreign") && !(await identity(owned.pid))) {
      rmSync(config.owner);
      return "stopped";
    }
    if (attempt === 19 && owned.identity === (await identity(owned.pid))) {
      signalGroup(owned.pid, "SIGKILL");
    }
    await delay(250);
  }
  throw new Error(`Worker still owns port ${config.port}; see ${config.log}`);
}
