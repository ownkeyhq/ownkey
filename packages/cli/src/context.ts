import { type Client, createClient, type Fetch } from "@ownkeyhq/sdk";
import { render } from "./output.ts";

export interface Config {
  url: string;
  key: string;
}

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  env: Record<string, string | undefined>;
  fetch: Fetch;
  readConfig(): Promise<Config | null>;
  writeConfig(config: Config): Promise<void>;
  hashFile?(path: string): Promise<string>;
  openFile(path: string): Promise<{ stream: ReadableStream<Uint8Array>; size: number }>;
  sleep(ms: number): Promise<void>;
}

export const defaultUrl = "https://api.ownkey.dev";

export class Failure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function clientFor(io: Io, allowAnonymous = false): Promise<Client> {
  const config = await io.readConfig();
  const key = io.env.OWNKEY_API_KEY || config?.key;
  if (!key && !allowAnonymous) {
    throw new Failure("no_key", "No API key. Run ownkey login --key <key>, or set OWNKEY_API_KEY.");
  }
  const baseUrl = io.env.OWNKEY_API_URL || config?.url || defaultUrl;
  const options = { baseUrl, fetch: io.fetch };
  return key ? createClient({ ...options, key }) : createClient(options);
}

export function print(io: Io, value: unknown, json: boolean): void {
  io.stdout(json ? `${JSON.stringify(value, null, 2)}\n` : render(value));
}
