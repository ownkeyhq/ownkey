import { createClient, type JsonSchema, OwnkeyError, putReleaseFile } from "@ownkey/sdk";
import { input, type Parsed, UsageError } from "./args.ts";
import { clientFor, defaultUrl, Failure, type Io, print } from "./context.ts";

const string: JsonSchema = { type: "string" };

export interface Command {
  words: string[];
  usage: string;
  summary: string;
  fields: Record<string, JsonSchema>;
  required: string[];
  run(parsed: Parsed, io: Io): Promise<number>;
}

function positionals(parsed: Parsed, names: string[]): string[] {
  if (parsed.positionals.length !== names.length) {
    throw new UsageError(`expected ${names.map((n) => `<${n}>`).join(" ")}`);
  }
  return parsed.positionals;
}

async function sha256(io: Io, path: string): Promise<string> {
  if (io.hashFile) return io.hashFile(path);
  const { stream, size } = await io.openFile(path);
  if (size > 100_000_000) {
    await stream.cancel();
    throw new Failure(
      "sha256_unavailable",
      "A streaming SHA-256 implementation is required for this file",
    );
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    length += chunk.length;
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function uploadRequestId(input: object): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(input)),
  );
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const login: Command = {
  words: ["login"],
  usage: "login --key <key> [--url <url>]",
  summary: "Check a secret key with the API and save it to the config file.",
  fields: { key: string, url: string },
  required: ["key"],
  async run(parsed, io) {
    positionals(parsed, []);
    const { key = io.env.OWNKEY_API_KEY, url } = input(parsed, this.fields) as {
      key?: string;
      url?: string;
    };
    if (!key) throw new UsageError("--key is required");
    const baseUrl = url ?? (io.env.OWNKEY_API_URL || (await io.readConfig())?.url || defaultUrl);
    await createClient({ baseUrl, key, fetch: io.fetch }).call("brands.list", {});
    await io.writeConfig({ url: baseUrl, key });
    io.stdout(`Logged in to ${baseUrl}. The key is saved.\n`);
    return 0;
  },
};

const push: Command = {
  words: ["releases", "push"],
  usage:
    "releases push <product> <version> <file> [--plan-ids a,b] [--replaces <shared file>] [--channel beta]",
  summary: "Upload a file to a product's version, creating the release when it is missing.",
  fields: {
    plan_ids: { type: "array", items: string },
    replaces: string,
    channel: { type: "string", enum: ["stable", "beta"] },
    filename: string,
  },
  required: [],
  async run(parsed, io) {
    const [product, version, file] = positionals(parsed, ["product", "version", "file"]) as [
      string,
      string,
      string,
    ];
    const flags = input(parsed, this.fields) as {
      plan_ids?: string[];
      replaces?: string;
      channel?: "stable" | "beta";
      filename?: string;
    };
    const client = await clientFor(io);
    const local = await sha256(io, file);
    const find = async () =>
      (await client.call("releases.list", { product })).releases.find((r) => r.version === version);
    let release = await find();
    if (!release) {
      try {
        release = await client.call("releases.create", {
          product,
          version,
          ...(flags.channel ? { channel: flags.channel } : {}),
        });
      } catch (error) {
        if (!(error instanceof OwnkeyError && error.status === 409)) throw error;
        release = await find();
        if (!release) throw error;
      }
    }
    const { stream, size } = await io.openFile(file);
    const settings = {
      release: release.id,
      filename: flags.filename ?? (file.split(/[\\/]/).pop() as string),
      ...(flags.plan_ids ? { plan_ids: flags.plan_ids } : {}),
      ...(flags.replaces ? { replaces: flags.replaces } : {}),
    };
    const upload = { body: stream, length: size };
    const asset = await (async () => {
      if (size <= 100_000_000) return client.call("releases.addAsset", settings, upload);
      const intent = { ...settings, size, sha256: local };
      const grant = await client.call("releases.prepareUpload", {
        ...intent,
        request_id: await uploadRequestId(intent),
      });
      if (grant.transfer) await putReleaseFile(grant.transfer, upload, io.fetch);
      return client.call("releases.confirmUpload", { release: release.id, asset: grant.asset_id });
    })().finally(() => stream.cancel().catch(() => {}));
    if (asset.sha256 !== local) {
      throw new Failure(
        "sha256_mismatch",
        `The server stored sha256 ${asset.sha256}, the local file has ${local}`,
      );
    }
    print(io, asset, parsed.json);
    return 0;
  },
};

const maxCalls = 500;
const importParts = [
  "catalog",
  "files",
  "customers",
  "payments",
  "subscriptions",
  "licenses",
] as const;
type ImportPart = (typeof importParts)[number];

const importLemonSqueezy: Command = {
  words: ["import", "lemonsqueezy"],
  usage: `import lemonsqueezy --connection <id> [--only ${importParts.join(",")}] [--rerun] [--dry-run]`,
  summary:
    "Import a Lemon Squeezy store's catalog, files, customers, payments, subscriptions and keys, calling the API until done.",
  fields: {
    connection: string,
    only: { type: "array", items: { type: "string", enum: [...importParts] } },
    dry_run: { type: "boolean" },
    rerun: { type: "boolean" },
    products: { type: "object", additionalProperties: string },
  },
  required: ["connection"],
  async run(parsed, io) {
    positionals(parsed, []);
    const flags = input(parsed, this.fields) as {
      connection?: string;
      only?: ImportPart[];
      dry_run?: boolean;
      rerun?: boolean;
      products?: Record<string, string>;
    };
    if (!flags.connection) throw new UsageError("--connection is required");
    const body = {
      connection: flags.connection,
      parts: [...(flags.only ?? importParts)],
      ...(flags.products ? { products: flags.products } : {}),
    };
    const client = await clientFor(io);
    if (flags.dry_run) {
      print(io, await client.call("imports.lemonsqueezy.plan", body), parsed.json);
      return 0;
    }
    for (let call = 1; call <= maxCalls; call++) {
      const result = await client.call("imports.lemonsqueezy.run", {
        ...body,
        rerun: call === 1 && flags.rerun === true,
      });
      const progress = result.runs.map((r) => {
        const counts = Object.entries(r.counts).map(([k, v]) => ` ${k}=${v}`);
        return `${r.part} ${r.status}${counts.join("")}`;
      });
      io.stderr(`call ${call}: ${progress.join("; ")}\n`);
      if (!result.done) {
        if (result.wait_seconds !== null && result.wait_seconds > 0) {
          io.stderr(`Lemon Squeezy asked to wait ${result.wait_seconds} s\n`);
          await io.sleep(result.wait_seconds * 1000);
        }
        continue;
      }
      print(io, result.runs, parsed.json);
      const failed = result.runs.filter(
        (r) => r.status === "failed" || r.error !== null || (r.counts.files_failed ?? 0) > 0,
      );
      if (failed.length === 0) return 0;
      throw new Failure(
        "import_failed",
        `${failed.map((r) => r.part).join(", ")} reported failures; run the command again with --rerun to retry`,
      );
    }
    throw new Failure(
      "not_done",
      `The import did not finish after ${maxCalls} calls; run the command again to continue`,
    );
  },
};

const uploadEdd: Command = {
  words: ["imports", "edd", "upload"],
  usage: "imports edd upload <job> <file>",
  summary: "Upload a private EDD snapshot and mapping envelope from a JSON file.",
  fields: {},
  required: [],
  async run(parsed, io) {
    const [job, file] = positionals(parsed, ["job", "file"]) as [string, string];
    const client = await clientFor(io);
    const { stream, size } = await io.openFile(file);
    print(
      io,
      await client.call("imports.edd.upload", { job }, { body: stream, length: size }),
      parsed.json,
    );
    return 0;
  },
};

export const commands: Command[] = [login, push, importLemonSqueezy, uploadEdd];
