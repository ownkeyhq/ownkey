#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { run } from "../src/main.ts";

const env = process.env;
const configPath =
  env.OWNKEY_CONFIG ||
  join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ownkey", "config.json");

const io = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env,
  fetch: (input, init) => fetch(input, init),
  async readConfig() {
    let text;
    try {
      text = await readFile(configPath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    const config = JSON.parse(text);
    if (typeof config?.url !== "string" || typeof config?.key !== "string") {
      throw new Error(`${configPath} is not a JSON object with url and key`);
    }
    return { url: config.url, key: config.key };
  },
  async writeConfig(config) {
    await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
    await chmod(configPath, 0o600).catch(() => {});
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  async hashFile(path) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex");
  },
  async openFile(path) {
    const { size } = await stat(path);
    return { stream: Readable.toWeb(createReadStream(path)), size };
  },
};

process.exitCode = await run(process.argv.slice(2), io);
