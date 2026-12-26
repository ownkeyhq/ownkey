import {
  type JsonSchema,
  type Operation,
  OwnkeyError,
  operations,
  type Upload,
} from "@ownkeyhq/sdk";
import { flagOf, input, type Parsed, parse, typeLabel, UsageError } from "./args.ts";
import { type Command, commands } from "./commands.ts";
import { clientFor, Failure, type Io, print } from "./context.ts";

export type { Config, Io } from "./context.ts";

function kebab(word: string): string {
  return word.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function generic(op: Operation): Command {
  const params = op.pathParams.map((p) => `<${p}>`).join(" ");
  const words = op.name.split(".").map(kebab);
  const directUpload = op.upload && op.name !== "releases.addAsset";
  const fields: Record<string, JsonSchema> = directUpload
    ? { ...op.fields, file: { type: "string" } }
    : op.fields;
  return {
    words,
    usage: [...words, params, directUpload ? "--file <file>" : ""].filter(Boolean).join(" "),
    summary: op.summary,
    fields,
    required: directUpload ? [...op.required, "file"] : op.required,
    async run(parsed, io) {
      const body = input(parsed, fields);
      const file = directUpload ? body.file : undefined;
      if (directUpload && (typeof file !== "string" || !file)) {
        throw new UsageError("--file is required");
      }
      if (directUpload) delete body.file;
      if (parsed.positionals.length > op.pathParams.length) {
        throw new UsageError(`unexpected argument "${parsed.positionals[op.pathParams.length]}"`);
      }
      for (const [index, param] of op.pathParams.entries()) {
        const value = parsed.positionals[index];
        if (value !== undefined) {
          if (body[param] !== undefined) throw new UsageError(`<${param}> is given twice`);
          body[param] = value;
        }
        if (body[param] === undefined) throw new UsageError(`<${param}> is required`);
      }
      if (op.name === "releases.addAsset" || op.name === "releases.prepareUpload")
        throw new UsageError("this sends a file: use ownkey releases push");
      const client = await clientFor(io, op.scope === "public");
      const call = client.call as (
        name: string,
        input: Record<string, unknown>,
        upload?: Upload,
      ) => Promise<unknown>;
      if (typeof file === "string") {
        const { stream, size } = await io.openFile(file);
        try {
          print(io, await call(op.name, body, { body: stream, length: size }), parsed.json);
        } finally {
          await stream.cancel().catch(() => {});
        }
      } else {
        print(io, await call(op.name, body), parsed.json);
      }
      return 0;
    },
  };
}

const all: Command[] = [
  ...commands,
  ...operations()
    .filter(
      (op) =>
        ["admin", "read", "public"].includes(op.scope) &&
        !commands.some((command) => command.words.join(".") === op.name),
    )
    .map(generic),
];

function find(argv: string[]): Command | undefined {
  let best: Command | undefined;
  for (const command of all) {
    const matches = command.words.every((word, i) => argv[i] === word);
    if (matches && command.words.length > (best?.words.length ?? 0)) best = command;
  }
  return best;
}

function firstSentence(text: string): string {
  const end = text.indexOf(". ");
  return end === -1 ? text : text.slice(0, end + 1);
}

function help(): string {
  const width = Math.max(...all.map((c) => c.usage.length));
  return [
    "Usage: ownkey <command> [--flag value] [--json]",
    "",
    "Commands:",
    ...all.map((c) => `  ${c.usage.padEnd(width)}  ${firstSentence(c.summary)}`),
    "",
    "Run ownkey <command> --help for its flags.",
    "",
  ].join("\n");
}

function flagLine(field: string, schema: JsonSchema, required: boolean): string {
  const type = typeLabel(schema);
  return `  --${flagOf(field)} ${type === "boolean" ? "" : `<${type}>`}${required ? " (required)" : ""}`;
}

function commandHelp(command: Command): string {
  const required = new Set(command.required);
  return [
    `Usage: ownkey ${command.usage}`,
    "",
    command.summary,
    "",
    "Flags:",
    ...Object.entries(command.fields).map(([f, s]) => flagLine(f, s, required.has(f))),
    "  --json  print the JSON as returned",
    "",
  ].join("\n");
}

export async function run(argv: string[], io: Io): Promise<number> {
  try {
    const [first] = argv;
    if (first === undefined || first === "help" || first === "--help" || first === "-h") {
      io.stdout(help());
      return 0;
    }
    const command = find(argv);
    if (!command) {
      throw new UsageError(`unknown command "${argv.filter((a) => !a.startsWith("-")).join(" ")}"`);
    }
    const parsed: Parsed = parse(argv.slice(command.words.length), command.fields);
    if (parsed.help) {
      io.stdout(commandHelp(command));
      return 0;
    }
    return await command.run(parsed, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`usage: ${error.message}\nRun ownkey help for the commands.\n`);
      return 2;
    }
    if (error instanceof OwnkeyError || error instanceof Failure) {
      io.stderr(`error ${error.code}: ${error.message}\n`);
      return 1;
    }
    io.stderr(`error failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
