import { type JsonSchema, type Operation, OwnkeyError, operations } from "@ownkeyhq/sdk";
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
  return {
    words,
    usage: [...words, params].filter(Boolean).join(" "),
    summary: op.summary,
    fields: op.fields,
    required: op.required,
    async run(parsed, io) {
      const body = input(parsed, op.fields);
      const [param] = op.pathParams;
      if (parsed.positionals.length > 0) {
        const [first, extra] = parsed.positionals;
        if (op.pathParams.length !== 1 || extra !== undefined || param === undefined) {
          throw new UsageError(`unexpected argument "${extra ?? first}"`);
        }
        if (body[param] !== undefined) throw new UsageError(`<${param}> is given twice`);
        body[param] = first;
      }
      for (const p of op.pathParams) {
        if (body[p] === undefined) throw new UsageError(`<${p}> is required`);
      }
      if (op.upload || op.name === "releases.prepareUpload")
        throw new UsageError("this sends a file: use ownkey releases push");
      const client = await clientFor(io);
      const call = client.call as (
        name: string,
        input: Record<string, unknown>,
      ) => Promise<unknown>;
      print(io, await call(op.name, body), parsed.json);
      return 0;
    },
  };
}

const all: Command[] = [
  ...commands,
  ...operations()
    .filter(
      (op) =>
        op.scope !== "customer" && !commands.some((command) => command.words.join(".") === op.name),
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
