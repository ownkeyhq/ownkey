import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Config, type Io, run } from "../../../packages/cli/src/main.ts";
import recorded from "../../../packages/core/test/fixtures/lemonsqueezy/catalog.json";
import {
  api,
  callTool,
  createFixtureConnection,
  type Json,
  origin,
  type Seller,
  seedCatalog,
  seedSeller,
} from "./helpers";
import {
  drain,
  fakeLemonSqueezyApi,
  order,
  post,
  seedWorld,
  variants,
  webhookBody,
} from "./lemonsqueezy";

interface Session {
  io: Io;
  config: Config | null;
  slept: number[];
  stdout: string;
  stderr: string;
}

function session(env: Record<string, string> = {}, files: Record<string, string> = {}): Session {
  const s: Session = {
    config: null,
    slept: [],
    stdout: "",
    stderr: "",
    io: {
      stdout: (text) => {
        s.stdout += text;
      },
      stderr: (text) => {
        s.stderr += text;
      },
      env,
      fetch: (input, init) => SELF.fetch(input, init),
      readConfig: async () => s.config,
      writeConfig: async (config) => {
        s.config = config;
      },
      sleep: async (ms) => {
        s.slept.push(ms);
      },
      openFile: async (path) => {
        const text = files[path];
        if (text === undefined) throw new Error(`no file ${path}`);
        const bytes = new TextEncoder().encode(text);
        return { stream: new Blob([bytes]).stream(), size: bytes.length };
      },
    },
  };
  return s;
}

async function ownkey(key: string, argv: string[], files: Record<string, string> = {}) {
  const s = session({ OWNKEY_API_URL: origin, OWNKEY_API_KEY: key }, files);
  const code = await run(argv, s.io);
  expect(s.stdout + s.stderr).not.toContain(key);
  return { code, stdout: s.stdout, stderr: s.stderr };
}

function cells(line: string): string[] {
  return line.trim().split(/\s{2,}/);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let seller: Seller;

beforeEach(async () => {
  seller = await seedSeller();
});
afterEach(() => vi.restoreAllMocks());

it("keeps the dedicated Zapier connection and private callback fields out of seller commands", async () => {
  const { stdout } = await ownkey(seller.admin, ["--help"]);
  expect(stdout).toContain("brands");
  expect(stdout).not.toContain("automation");
});

describe("ownkey login", () => {
  it("checks the key, saves it with the URL, and uses the saved config afterwards", async () => {
    const s = session();
    const code = await run(["login", "--key", seller.admin, "--url", origin], s.io);
    expect(code).toBe(0);
    expect(s.config).toEqual({ url: origin, key: seller.admin });
    expect(s.stdout).toBe(`Logged in to ${origin}. The key is saved.\n`);
    expect(await run(["brands", "list", "--json"], s.io)).toBe(0);
    expect(s.stdout).toContain('"brands": []');
    expect(s.stdout + s.stderr).not.toContain(seller.admin);
  });

  it("refuses a key the API rejects and saves nothing", async () => {
    const s = session();
    const bad = `ok_test_${"a".repeat(32)}`;
    expect(await run(["login", "--key", bad, "--url", origin], s.io)).toBe(1);
    expect(s.stderr).toBe("error invalid_key: The secret key is not valid\n");
    expect(s.config).toBeNull();
    expect(s.stdout).toBe("");
  });

  it("names the missing key before any request", async () => {
    const s = session();
    s.io.fetch = () => Promise.reject(new Error("no request expected"));
    expect(await run(["brands", "list"], s.io)).toBe(1);
    expect(s.stderr).toBe(
      "error no_key: No API key. Run ownkey login --key <key>, or set OWNKEY_API_KEY.\n",
    );
  });
});

it("uploads a private EDD envelope from a file using the saved CLI configuration", async () => {
  const { brand } = await seedCatalog(seller);
  const source = await api(seller.admin, "POST", "/v1/imports/edd/sources", {
    brand: brand.id,
    slug: "edd-fixture",
  });
  const s = session({}, { "snapshot.json": '{"snapshot":"fixture only"}' });
  s.config = { url: origin, key: seller.admin };
  expect(await run(["imports", "edd", "reserve", "--source", source.body.id, "--json"], s.io)).toBe(
    0,
  );
  const job = JSON.parse(s.stdout).id;
  s.stdout = "";
  expect(await run(["imports", "edd", "upload", "--help"], s.io)).toBe(0);
  expect(s.stdout).toContain("Usage: ownkey imports edd upload <job> <file>");
  s.stdout = "";
  expect(await run(["imports", "edd", "upload", job, "snapshot.json", "--json"], s.io)).toBe(0);
  expect(JSON.parse(s.stdout)).toMatchObject({ id: job, status: "ready", phase: "entitlements" });
  expect(s.stdout).not.toContain("fixture only");
  expect(s.stderr).toBe("");
});

describe("generic commands", () => {
  it("creates a brand, then lists it as JSON and as a table", async () => {
    const created = await ownkey(seller.admin, [
      "brands",
      "create",
      "--slug",
      "ghost-kit",
      "--name",
      "Ghost Kit",
      "--domain=ghostkit.com",
    ]);
    expect(created.code).toBe(0);
    const rows = Object.fromEntries(created.stdout.trimEnd().split("\n").map(cells));
    expect(rows).toMatchObject({ slug: "ghost-kit", name: "Ghost Kit", domain: "ghostkit.com" });
    expect(rows.embed_origins).toBe("-");

    const json = await ownkey(seller.read, ["brands", "list", "--json"]);
    expect(JSON.parse(json.stdout).brands.map((b: Json) => b.slug)).toEqual(["ghost-kit"]);

    const table = await ownkey(seller.read, ["brands", "list"]);
    const [header, row, extra] = table.stdout.trimEnd().split("\n");
    expect(cells(header as string)).toEqual([
      "id",
      "slug",
      "name",
      "domain",
      "account_url",
      "from_email",
      "from_name",
      "logo_url",
      "colors",
      "embed_origins",
      "checkout_connection_id",
      "created_at",
      "updated_at",
    ]);
    expect(cells(row as string).slice(1, 4)).toEqual(["ghost-kit", "Ghost Kit", "ghostkit.com"]);
    expect(extra).toBeUndefined();
  });

  it("fills the single path parameter from the first positional", async () => {
    await api(seller.admin, "POST", "/v1/brands", { slug: "ghost-kit", name: "Ghost Kit" });
    const res = await ownkey(seller.read, ["brands", "get", "ghost-kit", "--json"]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ slug: "ghost-kit", name: "Ghost Kit" });
    const twice = await ownkey(seller.read, ["brands", "get", "ghost-kit", "--brand", "x"]);
    expect(twice).toMatchObject({ code: 2, stderr: expect.stringContaining("usage: <brand> is") });
  });

  it("coerces integers, null, arrays and records by the field's schema", async () => {
    await api(seller.admin, "POST", "/v1/brands", { slug: "ghost-kit", name: "Ghost Kit" });
    await api(seller.admin, "POST", "/v1/products", {
      brand: "ghost-kit",
      slug: "ghost-kit-pro",
      name: "Ghost Kit Pro",
    });
    const plan = await ownkey(seller.admin, [
      "plans",
      "create",
      "--product",
      "ghost-kit-pro",
      "--name",
      "Agency",
      "--activation-limit",
      "null",
      "--interval",
      "year",
      "--price-amount",
      "14700",
      "--currency",
      "USD",
      "--json",
    ]);
    expect(plan.code, plan.stderr).toBe(0);
    expect(JSON.parse(plan.stdout)).toMatchObject({
      name: "Agency",
      activation_limit: null,
      price_amount: 14700,
    });

    const brand = await ownkey(seller.admin, [
      "brands",
      "update",
      "ghost-kit",
      "--embed-origins",
      "https://ghostkit.com,https://docs.ghostkit.com",
      "--embed-origins",
      "https://shop.ghostkit.com",
      "--colors",
      "primary=#112233",
      "--colors",
      "accent=#445566",
      "--json",
    ]);
    expect(brand.code, brand.stderr).toBe(0);
    expect(JSON.parse(brand.stdout)).toMatchObject({
      embed_origins: [
        "https://ghostkit.com",
        "https://docs.ghostkit.com",
        "https://shop.ghostkit.com",
      ],
      colors: { primary: "#112233", accent: "#445566" },
    });

    const fromJson = await ownkey(seller.admin, [
      "brands",
      "update",
      "ghost-kit",
      "--colors",
      '{"primary":"#000000"}',
      "--json",
    ]);
    expect(JSON.parse(fromJson.stdout).colors).toEqual({ primary: "#000000" });

    const notNumber = await ownkey(seller.admin, ["plans", "create", "--price-amount", "lots"]);
    expect(notNumber.code).toBe(2);
    expect(notNumber.stderr).toBe(
      "usage: --price-amount takes a number\nRun ownkey help for the commands.\n",
    );
  });

  it("prints a refusal as error <code>: <message> and exits 1", async () => {
    const res = await ownkey(seller.read, ["brands", "create", "--slug", "x", "--name", "X"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toBe('error forbidden: "brands.create" needs an admin key\n');
  });

  it("rejects an unknown flag and an unknown command with exit 2", async () => {
    const flag = await ownkey(seller.read, ["brands", "list", "--bogus", "1"]);
    expect(flag.code).toBe(2);
    expect(flag.stderr).toBe("usage: unknown flag --bogus\nRun ownkey help for the commands.\n");
    const command = await ownkey(seller.read, ["brands", "explode"]);
    expect(command.code).toBe(2);
    expect(command.stderr).toContain('usage: unknown command "brands explode"');
  });
});

it("reads and replays the same incoming event through REST, MCP and CLI", async () => {
  const world = await seedWorld();
  world.items.set("1000", variants.personal);
  fakeLemonSqueezyApi(world);
  const { admin, read } = world.seller;
  const delivery = await post(
    world.connection,
    webhookBody("order_created", "orders", "100", order("100")),
  );
  expect(delivery.status).toBe(200);
  await drain(world.connection);

  const listed = await api(read, "GET", `/v1/provider-events?connection=${world.connection}`);
  expect(listed.status).toBe(200);
  expect(listed.body.events).toEqual([
    expect.objectContaining({ type: "order_created", status: "processed" }),
  ]);
  const event = listed.body.events[0];
  const path = `/v1/provider-events/${event.id}`;
  const readEvent = async () => {
    const result = await api(read, "GET", path);
    expect(result.status).toBe(200);
    return result.body;
  };
  expect(await readEvent()).toEqual(event);
  const tool = await callTool(read, "providerEvents_get", { event: event.id });
  expect(tool.isError).toBe(false);
  expect(tool.data).toEqual(event);
  const command = await ownkey(read, ["provider-events", "get", event.id, "--json"]);
  expect(command.code, command.stderr).toBe(0);
  expect(JSON.parse(command.stdout)).toEqual(event);

  const replayed = { id: event.id, status: "pending", attempts: 0, error: null };
  const restReplay = await api(admin, "POST", `${path}/replay`);
  expect(restReplay).toMatchObject({ status: 200, body: replayed });
  await drain(world.connection);
  expect(await readEvent()).toMatchObject({ id: event.id, status: "processed" });

  const mcpReplay = await callTool(admin, "providerEvents_replay", { event: event.id });
  expect(mcpReplay).toMatchObject({ isError: false, data: expect.objectContaining(replayed) });
  await drain(world.connection);
  expect(await readEvent()).toMatchObject({ id: event.id, status: "processed" });

  const cliReplay = await ownkey(admin, ["provider-events", "replay", event.id, "--json"]);
  expect(cliReplay.code, cliReplay.stderr).toBe(0);
  expect(JSON.parse(cliReplay.stdout)).toEqual(expect.objectContaining(replayed));
  await drain(world.connection);
  expect(await readEvent()).toMatchObject({ id: event.id, status: "processed" });
});

describe("ownkey releases push", () => {
  it("creates the release, uploads the file, checks sha256, and refuses the same file twice", async () => {
    const { plan } = await seedCatalog(seller);
    const file = "build/lazy-blocks-pro.zip";
    const files = { [file]: "zip bytes of 4.2.0", "build/addon.zip": "addon bytes" };
    const first = await ownkey(
      seller.admin,
      ["releases", "push", "lazy-blocks-pro", "4.2.0", file, "--json"],
      files,
    );
    expect(first.code, first.stderr).toBe(0);
    const asset = JSON.parse(first.stdout);
    expect(asset).toMatchObject({
      filename: "lazy-blocks-pro.zip",
      sha256: await sha256("zip bytes of 4.2.0"),
      size: 18,
      plan_ids: null,
    });

    const addon = await ownkey(
      seller.admin,
      [
        "releases",
        "push",
        "lazy-blocks-pro",
        "4.2.0",
        "build/addon.zip",
        "--plan-ids",
        plan.id,
        "--filename",
        "lazy-blocks-addon.zip",
        "--json",
      ],
      files,
    );
    expect(addon.code, addon.stderr).toBe(0);
    expect(JSON.parse(addon.stdout)).toMatchObject({
      filename: "lazy-blocks-addon.zip",
      plan_ids: [plan.id],
    });

    const again = await ownkey(
      seller.admin,
      ["releases", "push", "lazy-blocks-pro", "4.2.0", file],
      files,
    );
    expect(again.code).toBe(1);
    expect(again.stderr).toBe("error conflict: This release already has lazy-blocks-pro.zip\n");

    const releases = (await api(seller.read, "GET", "/v1/releases?product=lazy-blocks-pro")).body
      .releases as Json[];
    expect(releases.map((r) => [r.version, r.assets.map((a: Json) => a.filename)])).toEqual([
      ["4.2.0", ["lazy-blocks-addon.zip", "lazy-blocks-pro.zip"]],
    ]);
  });
});

describe("ownkey import lemonsqueezy waits", () => {
  it("sleeps the seconds the server asks for before the next call", async () => {
    const s = session({ OWNKEY_API_URL: origin, OWNKEY_API_KEY: `ok_test_${"0".repeat(32)}` });
    const answers = [
      { done: false, wait_seconds: 7, runs: [] },
      { done: true, wait_seconds: null, runs: [] },
    ];
    s.io.fetch = async () => Response.json(answers.shift());
    const code = await run(["import", "lemonsqueezy", "--connection", "con_x"], s.io);
    expect(code).toBe(0);
    expect(s.slept).toEqual([7000]);
    expect(s.stderr).toContain("Lemon Squeezy asked to wait 7 s");
  });
});

describe("ownkey import lemonsqueezy", () => {
  const lsKey = "lsq_fixture_api_key_0123456789";
  let connection: string;
  let skew: number;

  beforeEach(async () => {
    type Page = { data: Json };
    const pages = recorded as Record<string, Page>;
    const variantProduct = new Map<string, string>();
    for (const [path, page] of Object.entries(pages)) {
      if (!path.startsWith("/v1/variants") || !Array.isArray(page.data)) continue;
      for (const v of page.data) variantProduct.set(v.id, String(v.attributes.product_id));
    }
    const bodies = new Map<string, string>();
    for (const page of Object.values(pages)) {
      if (!Array.isArray(page.data)) continue;
      for (const f of page.data.filter((d: Json) => d.type === "files")) {
        const product = variantProduct.get(String(f.attributes.variant_id));
        bodies.set(f.id, `${product}:${f.attributes.version}:${f.attributes.name}`);
      }
    }
    skew = 0;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "app.lemonsqueezy.com") {
        skew += 30_000;
        const body = bodies.get(url.pathname.split("/").pop() as string);
        return body === undefined ? new Response("missing", { status: 404 }) : new Response(body);
      }
      if (new Headers(init?.headers).get("authorization") !== `Bearer ${lsKey}`) {
        return new Response("{}", { status: 401 });
      }
      const page = pages[decodeURIComponent(url.pathname + url.search)];
      return page ? Response.json(page) : new Response("{}", { status: 404 });
    });
    await api(seller.admin, "POST", "/v1/brands", { slug: "ghost-kit", name: "Ghost Kit" });
    await api(seller.admin, "POST", "/v1/products", {
      brand: "ghost-kit",
      slug: "ghost-kit-pro",
      name: "Ghost Kit Pro",
    });
    connection = (
      await createFixtureConnection(seller.admin, {
        brand: "ghost-kit",
        provider: "lemonsqueezy",
        mode: "live",
        api_key: lsKey,
        store_id: "11111",
      })
    ).body.id;
  });

  it("prints the dry-run plan without importing", async () => {
    const res = await ownkey(seller.admin, [
      "import",
      "lemonsqueezy",
      "--connection",
      connection,
      "--only",
      "catalog,files",
      "--dry-run",
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(0);
    const plan = JSON.parse(res.stdout);
    expect(plan.catalog.products.map((p: Json) => p.product)).toEqual(["ghost-kit-pro"]);
    expect(skew).toBe(0);
  });

  it("calls the run until done, one progress line per call, and prints the runs", async () => {
    const res = await ownkey(seller.admin, [
      "import",
      "lemonsqueezy",
      "--connection",
      connection,
      "--only",
      "catalog,files",
    ]);
    expect(res.code, res.stderr).toBe(0);
    const progress = res.stderr.trimEnd().split("\n");
    expect(progress[0]).toBe(
      "call 1: catalog done products_mapped=1 plans_created=3; files running files_downloaded=3 bytes_downloaded=87 assets_created=1 files_imported=3 files_failed=0 files_unplaced=0",
    );
    expect(progress).toHaveLength(2);
    expect(progress[1]).toBe(
      "call 2: catalog done products_mapped=1 plans_created=3; files done files_downloaded=6 bytes_downloaded=174 assets_created=2 files_imported=6 files_failed=0 files_unplaced=0",
    );
    const [header, ...runs] = res.stdout.trimEnd().split("\n");
    expect(cells(header as string).slice(0, 5)).toEqual([
      "id",
      "connection_id",
      "part",
      "status",
      "counts",
    ]);
    expect(runs.map((line) => cells(line).slice(2, 4))).toEqual([
      ["catalog", "done"],
      ["files", "done"],
    ]);
    const releases = (await api(seller.read, "GET", "/v1/releases?product=ghost-kit-pro")).body
      .releases as Json[];
    expect(releases.map((r) => r.version)).toEqual(["3.8.1", "3.8.0"]);
  });
});

it("creates a seller export with the generated CLI command", async () => {
  const runId = crypto.randomUUID();
  const result = await ownkey(seller.admin, ["export", "run", "--run-id", runId, "--json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    export_id: runId,
    json: { api_url: `${origin}/v1/exports/${runId}/json` },
    csv: { api_url: `${origin}/v1/exports/${runId}/csv` },
  });
});
