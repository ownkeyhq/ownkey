import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { get } from "node:http";
import { createRequire } from "node:module";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
export const worker = join(root, "apps/worker");
export const wranglerBin = join(worker, "node_modules/wrangler/bin/wrangler.js");
const cli = fileURLToPath(new URL("./verify.mjs", import.meta.url));
const run = promisify(execFile);

// Synthetic. The signed URL points at real R2, so a finished upload needs something to answer there.
const uploadSigner = {
  account: "0".repeat(32),
  bucket: "ownkey-staging",
  accessKeyId: "0".repeat(32),
  secretAccessKey: "0".repeat(64),
};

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
    app: new URL(process.env.OWNKEY_APP_ORIGIN ?? `http://app.localhost:${port}`).origin,
    api: new URL(process.env.OWNKEY_API_ORIGIN ?? `http://api.localhost:${port}`).origin,
    log: join(state, "worker.log"),
    owner: join(state, "server.json"),
  };
}

function readyFile(config, pid) {
  return join(config.state, `ready-${pid}`);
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

export function wranglerEnv(config) {
  return {
    ...process.env,
    XDG_CONFIG_HOME: join(config.state, "config"),
    WRANGLER_LOG_PATH: join(config.state, "wrangler"),
    WRANGLER_SEND_METRICS: "false",
  };
}

export function wrangler(config, args) {
  return command(process.execPath, [wranglerBin, ...args, "--env", "staging"], {
    cwd: worker,
    env: wranglerEnv(config),
  });
}

export async function d1(config, input) {
  mkdirSync(config.state, { recursive: true, mode: 0o700 });
  return wrangler(config, ["d1", "execute", "ownkey-staging", "--local", "--json", ...input]);
}

export async function build() {
  await command("pnpm", ["--filter", "@ownkey/web", "build"]);
}

export function createDevVars() {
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

export function localWranglerConfig() {
  const { experimental_readRawConfig } = createRequire(wranglerBin)("wrangler");
  const { rawConfig } = experimental_readRawConfig({ config: join(worker, "wrangler.jsonc") });
  // With secrets.required, Wrangler only loads other .dev.vars entries that override a var.
  rawConfig.env.staging.vars.OFFLINE_SIGNING_KEY = "";
  return rawConfig;
}

export async function serve(config) {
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
  const ownGroup =
    Number((await run("ps", ["-p", String(process.pid), "-o", "pgid="])).stdout) === process.pid;
  // Keep the config beside .dev.vars so Wrangler selects and reads the secrets itself.
  const configPath = join(worker, `wrangler.local-${randomBytes(8).toString("hex")}.json`);
  writeFileSync(configPath, JSON.stringify(localWranglerConfig()), { flag: "wx" });
  const child = spawn(
    process.execPath,
    [
      wranglerBin,
      "dev",
      "--config",
      configPath,
      "--env",
      "staging",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(config.port),
      "--infer-origin-from-routes=false",
      // Wrangler rewrites the Origin header to its own protocol, so https origins need https here.
      ...(config.app.startsWith("https:") ? ["--upstream-protocol", "https"] : []),
      "--var",
      `APP_ORIGIN:${config.app}`,
      "--var",
      `API_ORIGIN:${config.api}`,
      "--var",
      "SELLER_SIGNUP_ENABLED:false",
      "--var",
      "ENVIRONMENT:staging",
      "--var",
      "PROVIDER_CONNECTION_MODE:all",
      ...(process.env.OWNKEY_DIRECT_UPLOAD === "1"
        ? ["--var", `R2_DIRECT_UPLOAD_SIGNER:${JSON.stringify(uploadSigner)}`]
        : []),
    ],
    { cwd: worker, env: wranglerEnv(config), stdio: "inherit", detached: !ownGroup },
  );
  const group = ownGroup ? process.pid : child.pid;
  const controller = new AbortController();
  let forwarded;
  let cleanupSignal = "SIGTERM";
  let readyPids = [];
  function forward(signal) {
    if (forwarded) return;
    forwarded = signal;
    child.kill(signal);
  }
  const onTerm = () => forward("SIGTERM");
  const onInt = () => forward("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);

  async function watchListener() {
    while (!controller.signal.aborted) {
      if (readyPids.length) {
        if (!(await listeners(config)).some((pid) => readyPids.includes(pid))) return null;
      } else if ((await serverStatus(config)) === "ready" && !controller.signal.aborted) {
        readyPids = await listeners(config);
        if (readyPids.length && !controller.signal.aborted)
          writeFileSync(readyFile(config, process.pid), "", { mode: 0o600 });
      }
      await delay(250, undefined, { signal: controller.signal });
    }
  }

  try {
    // Wrangler watches only the file passed to --config, including across editor saves.
    watch(worker, { signal: controller.signal }, (_, name) => {
      if (name !== "wrangler.jsonc") return;
      try {
        writeFileSync(configPath, JSON.stringify(localWranglerConfig()));
      } catch (error) {
        const at = error.location ? `:${error.location.line}:${error.location.column + 1}` : "";
        process.stderr.write(`Could not refresh wrangler.jsonc${at}: ${error.message}\n`);
      }
    });
    const exit = new Promise((done, fail) => {
      child.once("error", fail);
      child.once("exit", (code, signal) => done({ code, signal }));
    });
    const result = await Promise.race([exit, watchListener()]);
    if (result === null) {
      forwarded ??= "SIGTERM";
      await signalOwnedGroup(group, process.pid, forwarded);
      const exited = await Promise.race([
        exit.then(() => true),
        delay(5_000, false, { signal: controller.signal }),
      ]);
      if (!exited) cleanupSignal = "SIGKILL";
      return;
    }
    const { code, signal } = result;
    if (code === 0 || signal === "SIGTERM" || signal === "SIGINT") return;
    if (forwarded && code === 128 + constants.signals[forwarded]) return;
    if (readyPids.length && !(await listeners(config)).some((pid) => readyPids.includes(pid)))
      return;
    throw new Error(`Wrangler exited ${code ?? signal}`);
  } finally {
    controller.abort();
    rmSync(configPath, { force: true });
    if (group) {
      const { owned } = await groupMembers(group);
      for (const pid of owned) signalProcess(pid, cleanupSignal);
    }
    rmSync(readyFile(config, process.pid), { force: true });
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
  }
}

async function lsof(args) {
  try {
    return (await run("lsof", args)).stdout.trim();
  } catch (error) {
    const stdout = error.stdout?.trim();
    if (stdout || error.code === 1) return stdout ?? "";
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
    if (status === "ready" && (!pid || existsSync(readyFile(config, pid)))) return;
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

function signalProcess(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

async function groupMembers(group, leader) {
  const probe = run("ps", ["-ax", "-o", "pid=", "-o", "pgid=", "-o", "stat="]);
  const { stdout } = await probe;
  const members = stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, pgid, state]) => Number(pgid) === group && !state.startsWith("Z"))
    .map(([pid]) => Number(pid))
    .filter((pid) => pid !== probe.child.pid);
  if (members.length === 0) return { members, owned: [] };

  const cwd = await lsof(["-a", "-p", members.join(","), "-d", "cwd", "-Fpn"]);
  let pid;
  const owned = [];
  for (const entry of cwd.split("\n")) {
    if (entry.startsWith("p")) pid = Number(entry.slice(1));
    if (entry === `n${worker}` || (pid === leader && entry === `n${root}`)) owned.push(pid);
  }
  return { members, owned };
}

async function signalOwnedGroup(group, leader, signal) {
  const { members, owned } = await groupMembers(group, leader);
  if (owned.length === 0) return false;
  if (owned.length === members.length) signalProcess(-group, signal);
  else for (const pid of owned) signalProcess(pid, signal);
  return true;
}

export async function stop(config) {
  const server = readJson(config.owner);
  if (!server) return "already stopped";
  const leader = async () =>
    server.identity === (await identity(server.pid)) ? server.pid : undefined;
  const stopped = await signalOwnedGroup(server.pid, await leader(), "SIGTERM");
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const status = await serverStatus(config);
    const { owned } = await groupMembers(server.pid, await leader());
    if ((status === "down" || status === "foreign") && owned.length === 0) {
      rmSync(config.owner);
      rmSync(readyFile(config, server.pid), { force: true });
      return stopped ? "stopped" : "already stopped";
    }
    if (attempt === 19) {
      await signalOwnedGroup(server.pid, await leader(), "SIGKILL");
    }
    await delay(250);
  }
  throw new Error(`Worker still owns port ${config.port}; see ${config.log}`);
}
