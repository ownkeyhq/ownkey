import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import recorded from "../../../packages/core/test/fixtures/lemonsqueezy/catalog.json";
import { api, createFixtureConnection, type Json, type Seller, seedSeller } from "./helpers";

type Pages = Record<string, { data: Json; links?: { next: string | null } }>;

const apiKey = "lsq_fixture_api_key_0123456789";

function bodyOf(file: Json, productId: string): string {
  return `${productId}:${file.attributes.version}:${file.attributes.name}`;
}

class FakeLemonSqueezy {
  pages: Pages = structuredClone(recorded) as Pages;
  bodies = new Map<string, string>();
  downloads: string[] = [];
  failing = new Set<string>();
  limited = new Map<string, number>();
  retryAfter: string | null = "0";
  onDownload: (id: string) => Response | undefined = () => undefined;

  constructor() {
    for (const [path, page] of Object.entries(this.pages)) {
      const variant = /filter\[variant_id\]=(\d+)/.exec(path)?.[1];
      if (!variant || !Array.isArray(page.data)) continue;
      const productId = this.productOfVariant(variant);
      for (const file of page.data) this.bodies.set(file.id, bodyOf(file, productId));
    }
  }

  productOfVariant(variantId: string): string {
    for (const [path, page] of Object.entries(this.pages)) {
      if (!path.startsWith("/v1/variants") || !Array.isArray(page.data)) continue;
      const hit = page.data.find((v: Json) => v.id === variantId);
      if (hit) return String(hit.attributes.product_id);
    }
    throw new Error(`no variant ${variantId}`);
  }

  file(fileId: string): Json {
    for (const page of Object.values(this.pages)) {
      if (!Array.isArray(page.data)) continue;
      const hit = page.data.find((f: Json) => f.type === "files" && f.id === fileId);
      if (hit) return hit;
    }
    throw new Error(`no file ${fileId}`);
  }

  setBody(fileId: string, body: string) {
    this.bodies.set(fileId, body);
    this.file(fileId).attributes.size = new TextEncoder().encode(body).length;
  }

  addFile(
    variantId: string,
    file: { id: string; name: string; version: string | null; body: string },
  ) {
    const path = `/v1/files?filter[variant_id]=${variantId}&page[size]=100`;
    const page = this.pages[path] as { data: Json[] };
    page.data.push({
      type: "files",
      id: file.id,
      attributes: {
        variant_id: Number(variantId),
        name: file.name,
        version: file.version,
        size: new TextEncoder().encode(file.body).length,
        status: "published",
        download_url: `https://app.lemonsqueezy.com/download/fixture/${file.id}`,
        createdAt: "2026-01-01T00:00:00.000000Z",
      },
    });
    this.bodies.set(file.id, file.body);
  }

  removeFile(variantId: string, fileId: string) {
    for (const [path, page] of Object.entries(this.pages)) {
      if (path.includes(`variant_id]=${variantId}`) && Array.isArray(page.data)) {
        page.data = page.data.filter((f: Json) => f.id !== fileId);
      }
    }
  }

  install() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "app.lemonsqueezy.com") {
        const id = url.pathname.split("/").pop() as string;
        this.downloads.push(id);
        const override = this.onDownload(id);
        if (override) return override;
        if (this.failing.has(id)) return new Response("gone", { status: 410 });
        const left = this.limited.get(id) ?? 0;
        if (left > 0) {
          this.limited.set(id, left - 1);
          const headers = new Headers({ "X-RateLimit-Limit": "10", "X-RateLimit-Remaining": "0" });
          if (this.retryAfter !== null) headers.set("Retry-After", this.retryAfter);
          return new Response("slow down", { status: 429, headers });
        }
        const body = this.bodies.get(id);
        return body === undefined ? new Response("missing", { status: 404 }) : new Response(body);
      }
      if (url.host !== "api.lemonsqueezy.com") throw new Error(`unexpected fetch ${url.host}`);
      if (new Headers(init?.headers).get("authorization") !== `Bearer ${apiKey}`) {
        return new Response("{}", { status: 401 });
      }
      const page = this.pages[decodeURIComponent(url.pathname + url.search)];
      return page ? Response.json(page) : new Response("{}", { status: 404 });
    });
  }
}

let seller: Seller;
let fake: FakeLemonSqueezy;
let ghostKit: string;
let priorityVision: string;

async function count(table: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE seller_id = ?`)
    .bind(seller.sellerId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function runUntilDone(connection: string, parts = ["catalog", "files"]) {
  for (let i = 0; i < 10; i++) {
    const res = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection,
      parts,
      rerun: i === 0,
    });
    expect(res.status, res.text).toBe(200);
    if (res.body.done) return res.body;
  }
  throw new Error("import did not finish");
}

async function releasesOf(product: string) {
  return (await api(seller.read, "GET", `/v1/releases?product=${product}`)).body.releases as Json[];
}

beforeEach(async () => {
  seller = await seedSeller();
  fake = new FakeLemonSqueezy();
  fake.install();
  for (const [slug, name] of [
    ["ghost-kit", "Ghost Kit"],
    ["priority-vision", "Priority Vision"],
  ]) {
    await api(seller.admin, "POST", "/v1/brands", { slug, name });
  }
  await api(seller.admin, "POST", "/v1/products", {
    brand: "ghost-kit",
    slug: "ghost-kit-pro",
    name: "Ghost Kit Pro",
  });
  for (const [slug, name] of [
    ["aspect", "Aspect"],
    ["thesis", "Thesis"],
    ["ghost-themes-bundle", "Ghost Themes Bundle"],
  ]) {
    await api(seller.admin, "POST", "/v1/products", {
      brand: "priority-vision",
      slug,
      name,
    });
  }
  const connect = async (brand: string, store: string) =>
    (
      await createFixtureConnection(seller.admin, {
        brand,
        provider: "lemonsqueezy",
        mode: "live",
        api_key: apiKey,
        store_id: store,
      })
    ).body.id as string;
  ghostKit = await connect("ghost-kit", "11111");
  priorityVision = await connect("priority-vision", "44444");
});
afterEach(() => vi.restoreAllMocks());

describe("Lemon Squeezy import, parts catalog and files", () => {
  it("finishes an old five-part import without manufacturing a Files run", async () => {
    const selected = ["catalog", "customers", "payments", "subscriptions", "licenses"];
    const at = "2026-01-01T00:00:00.000Z";
    const insert = env.DB.prepare(
      `INSERT INTO import_runs (id, seller_id, connection_id, source, part, status, started_at, finished_at, error)
       VALUES (?, ?, ?, 'lemonsqueezy', ?, ?, ?, ?, ?)`,
    );
    await env.DB.batch(
      selected.map((part) =>
        insert.bind(`imp_old_${part}`, seller.sellerId, ghostKit, part, "done", at, at, null),
      ),
    );
    const status = () => api(seller.read, "GET", `/v1/imports?connection=${ghostKit}`);
    const initial = await status();
    expect(initial.body.phases.map(({ part, status }: Json) => [part, status])).toEqual([
      ["catalog", "done"],
      ["files", "skipped"],
      ["customers", "done"],
      ["payments", "done"],
      ["subscriptions", "done"],
      ["licenses", "done"],
    ]);
    expect(initial.body.phases[1].run).toBeNull();
    const res = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: ghostKit,
      parts: selected,
    });
    expect(res.body).toMatchObject({ done: true, progress: "done" });
    expect(res.body.runs.map((row: Json) => row.part)).toEqual(selected);
    expect(await count("import_runs")).toBe(5);
    expect(fake.downloads).toEqual([]);

    await insert
      .bind(
        "imp_old_files",
        seller.sellerId,
        ghostKit,
        "files",
        "failed",
        at,
        at,
        "Lemon Squeezy refused the API key",
      )
      .run();
    expect((await status()).body.phases[1]).toMatchObject({
      part: "files",
      status: "failed",
      failure: "unauthorized",
    });
  });

  it("keeps unselected parts and selected parts awaiting work distinct", async () => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 401 }),
    );
    const res = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: ghostKit,
      parts: ["catalog", "payments"],
    });
    expect(res.status).toBe(502);
    const read = await api(seller.read, "GET", `/v1/imports?connection=${ghostKit}`);
    expect(read.body.phases.map(({ part, status }: Json) => [part, status])).toEqual([
      ["catalog", "failed"],
      ["files", "not_selected"],
      ["customers", "not_selected"],
      ["payments", "not_started"],
      ["subscriptions", "not_selected"],
      ["licenses", "not_selected"],
    ]);
  });

  it("keeps the Files omission visible after a narrower import request fails", async () => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 401 }),
    );
    const run = (parts: string[]) =>
      api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", { connection: ghostKit, parts });
    expect(
      (await run(["catalog", "customers", "payments", "subscriptions", "licenses"])).status,
    ).toBe(502);
    expect((await run(["payments", "subscriptions"])).status).toBe(502);
    const { body } = await api(seller.read, "GET", `/v1/imports?connection=${ghostKit}`);
    expect(body.phases.map(({ status }: Json) => status)).toEqual([
      "failed",
      "skipped",
      "not_selected",
      "failed",
      "not_started",
      "not_selected",
    ]);
  });

  it("refuses mixed imports before opening runs and allows imports without files", async () => {
    const marker = "_ops/release-file-writes/paused";
    const fence = "_ops/release-file-writes/quota-required";
    await env.FILES.put(marker, "");
    try {
      const endpoint = "/v1/imports/lemonsqueezy/run";
      const input = { connection: ghostKit, parts: ["catalog", "files"], rerun: true };
      const blocked = await api(seller.admin, "POST", endpoint, input);
      expect(blocked.status).toBe(503);
      expect(blocked.body.error.code).toBe("release_uploads_paused");
      expect(await count("import_runs")).toBe(0);
      expect(await count("releases")).toBe(0);
      expect(fake.downloads).toEqual([]);
      await runUntilDone(ghostKit, ["catalog"]);
      await env.FILES.put(fence, "");
      await env.FILES.delete(marker);
      const imported = await runUntilDone(ghostKit, ["files"]);
      expect(imported.runs[0].counts.files_imported).toBe(6);
      expect(await count("release_assets")).toBeGreaterThan(0);
    } finally {
      await env.FILES.delete([marker, fence]);
    }
  });

  it("dry run maps products by name and slug, lists the plans it would create, and writes nothing", async () => {
    const res = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/plan", {
      connection: priorityVision,
      parts: ["catalog", "files"],
    });
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(
      res.body.catalog.products.map((p: Json) => [p.name, p.product]),
    );
    expect(byName).toEqual({
      "Aspect — Magazine & Co-Author Blog Ghost Theme": "aspect",
      "Thesis — Personal Blog & Writing Ghost Theme": "thesis",
      "Ghost Themes Bundle — Lifetime Access": "ghost-themes-bundle",
      "Support Package": null,
    });
    const aspect = res.body.catalog.products.find((p: Json) => p.product === "aspect");
    expect(aspect.plans).toEqual([
      expect.objectContaining({
        name: "Standard",
        plan_id: null,
        interval: null,
        downloads: "lifetime",
        price_amount: 8900,
      }),
    ]);
    expect(res.body.files).toMatchObject({ files: 7, pending: 7, variant_without_plan: 7 });
    expect(await count("plans")).toBe(0);
    expect(fake.downloads).toEqual([]);
  });

  it("leaves a sales-only product unmapped", async () => {
    await api(seller.admin, "PATCH", "/v1/products/ghost-kit-pro", { sales_only: true });
    const done = await runUntilDone(ghostKit, ["catalog"]);
    expect(done.runs[0].counts).toEqual({ products_unmapped: 1 });
    expect(await count("plans")).toBe(0);
  });

  it("creates one plan per published variant and skips the hidden Default", async () => {
    const done = await runUntilDone(ghostKit, ["catalog"]);
    expect(done.runs[0].counts).toEqual({ products_mapped: 1, plans_created: 3 });
    const plans = (await api(seller.read, "GET", "/v1/plans?product=ghost-kit-pro")).body
      .plans as Json[];
    expect(
      plans.map((p) => [p.name, p.activation_limit, p.interval, p.price_amount, p.downloads]),
    ).toEqual([
      ["Personal", 1, "year", 4700, "while_paid"],
      ["Freelancer", 5, "year", 9700, "while_paid"],
      ["Agency", null, "year", 14700, "while_paid"],
    ]);
    expect(plans.map((p) => p.provider_prices[0].external_price_id)).toEqual([
      "200002",
      "200003",
      "200004",
    ]);
  });

  it("groups the files of every variant by version and sha256 into one asset per release", async () => {
    await runUntilDone(ghostKit);
    const releases = await releasesOf("ghost-kit-pro");
    expect(releases.map((r) => [r.version, r.assets.length, r.assets[0].plan_ids])).toEqual([
      ["3.8.1", 1, null],
      ["3.8.0", 1, null],
    ]);
    const key = await env.DB.prepare("SELECT r2_key FROM release_assets WHERE id = ?")
      .bind(releases[0].assets[0].id)
      .first<string>("r2_key");
    expect(key).toBeTruthy();
    const object = await env.FILES.get(key as string);
    expect(await object?.text()).toBe("100001:3.8.1:ghostkit-pro.zip");
    expect(fake.downloads).toHaveLength(6);
  });

  it.each([0, 2])(
    "refuses an import group before writing when %i bytes are available",
    async (free) => {
      fake.setBody("300001", "aa");
      fake.setBody("300003", "aa");
      fake.setBody("300005", "bb");
      await env.DB.prepare("UPDATE sellers SET trial_ends_at = ? WHERE id = ?")
        .bind("2999-01-01T00:00:00.000Z", seller.sellerId)
        .run();
      await runUntilDone(ghostKit, ["catalog"]);
      const product = (await api(seller.read, "GET", "/v1/products/ghost-kit-pro")).body;
      const release = await api(seller.admin, "POST", "/v1/releases", {
        product: product.id,
        version: "0.1.0",
        channel: "beta",
      });
      expect(release.status).toBe(200);
      await env.DB.prepare(
        "INSERT INTO release_assets (id, seller_id, release_id, filename, r2_key, sha256, size) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(
          `ast_fixture_limit_${free}`,
          seller.sellerId,
          release.body.id,
          "old.zip",
          `fixture/import-limit-${free}`,
          "synthetic",
          5_000_000_000 - free,
        )
        .run();

      const result = await runUntilDone(ghostKit);
      const files = result.runs.find((run: Json) => run.part === "files");
      expect(files.report.failed).toHaveLength(6);
      expect(files.report.failed[0].error).toMatch(/Storage quota exceeded/);
      expect(await count("release_assets")).toBe(1);
      expect((await env.FILES.list({ prefix: `${seller.sellerId}/` })).objects).toEqual([]);
    },
  );

  it("continues a hosted import after the storage migration without an explicit rerun", async () => {
    await env.DB.prepare("UPDATE sellers SET trial_ends_at = ? WHERE id = ?")
      .bind("2999-01-01T00:00:00.000Z", seller.sellerId)
      .run();
    await runUntilDone(ghostKit, ["catalog"]);
    const migration = env.TEST_MIGRATIONS.find(({ name }) => name.startsWith("0023_"));
    if (!migration) throw new Error("Storage migration is missing");
    await env.DB.batch([
      env.DB.prepare("DROP TABLE storage_reservations"),
      env.DB.prepare("DROP INDEX release_assets_seller_idx"),
    ]);
    const run = () =>
      api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
        connection: ghostKit,
        parts: ["files"],
      });
    try {
      expect(await run()).toMatchObject({
        status: 503,
        body: { error: { code: "storage_unavailable" } },
      });
    } finally {
      await env.DB.batch(migration.queries.map((query) => env.DB.prepare(query)));
    }
    const resumed = await run();
    expect(resumed).toMatchObject({ status: 200, body: { done: true } });
    expect(resumed.body.runs[0].counts.files_imported).toBe(6);
    expect(await count("release_assets")).toBe(2);
  });

  it("refuses even a zero-byte import when a trial has expired", async () => {
    await env.DB.prepare("UPDATE sellers SET trial_ends_at = ? WHERE id = ?")
      .bind("2000-01-01T00:00:00.000Z", seller.sellerId)
      .run();
    for (const file of ["300001", "300002", "300003", "300004", "300005", "300006"]) {
      fake.setBody(file, "");
    }
    const result = await runUntilDone(ghostKit);
    const files = result.runs.find((run: Json) => run.part === "files");
    expect(files.report.failed).toHaveLength(6);
    expect(files.report.failed[0].error).toMatch(/An active trial or hosted plan is required/);
    expect(await count("release_assets")).toBe(0);
    expect((await env.FILES.list({ prefix: `${seller.sellerId}/` })).objects).toEqual([]);
  });

  it("rule-18: a rerun after done creates nothing and downloads nothing", async () => {
    fake.setBody("300010", "100002:2.1.4:aspect.zip");
    fake.setBody("300011", "100005:2.1.4:thesis.zip");
    await runUntilDone(ghostKit);
    await runUntilDone(priorityVision);
    const before = Object.fromEntries(
      await Promise.all(
        [
          "plans",
          "plan_grants",
          "provider_prices",
          "releases",
          "release_assets",
          "external_refs",
        ].map(async (t) => [t, await count(t)] as const),
      ),
    );
    const objects = (await env.FILES.list({ prefix: `${seller.sellerId}/` })).objects.map(
      (o) => o.etag,
    );
    fake.downloads = [];
    const again = await runUntilDone(ghostKit);
    await runUntilDone(priorityVision);
    expect(again.runs.map((r: Json) => r.counts)).toEqual([
      { products_mapped: 1, plans_unchanged: 3 },
      { files_failed: 0, files_unplaced: 0 },
    ]);
    for (const [table, n] of Object.entries(before)) expect(await count(table), table).toBe(n);
    expect(
      (await env.FILES.list({ prefix: `${seller.sellerId}/` })).objects.map((o) => o.etag),
    ).toEqual(objects);
    expect(fake.downloads).toEqual([]);
  });

  it("places a bundle file without a version on the theme asset with the same bytes, and reports one it cannot place", async () => {
    fake.setBody("300010", "100002:2.1.4:aspect.zip");
    fake.setBody("300011", "bytes no theme release has");
    const done = await runUntilDone(priorityVision);
    const files = done.runs[1];
    expect(files.counts).toMatchObject({ files_imported: 6, files_unplaced: 1 });
    expect(files.report.unplaced).toEqual([
      {
        ls_file_id: "300011",
        name: "thesis.zip",
        reason: "no version and no stored file with its sha256",
      },
    ]);
    const refs = await env.DB.prepare(
      "SELECT r.target_id, a.filename, rel.version FROM external_refs r JOIN release_assets a ON a.id = r.target_id JOIN releases rel ON rel.id = a.release_id WHERE r.external_id = '300010'",
    ).first<Json>();
    expect(refs).toMatchObject({ filename: "aspect.zip", version: "2.1.4" });
    expect(await releasesOf("ghost-themes-bundle")).toEqual([]);
  });

  it("never turns the files of a bundle variant into a release of the bundle", async () => {
    await runUntilDone(priorityVision, ["catalog"]);
    const [plan] = (await api(seller.read, "GET", "/v1/plans?product=ghost-themes-bundle")).body
      .plans;
    expect(
      (await api(seller.admin, "PATCH", `/v1/plans/${plan.id}`, { kind: "bundle" })).status,
    ).toBe(200);
    fake.addFile("200006", {
      id: "300020",
      name: "ghost-themes-bundle.zip",
      version: "1.0.0",
      body: "every theme in one archive",
    });
    fake.downloads = [];
    const done = await runUntilDone(priorityVision, ["files"]);
    expect(done.runs[0].counts).toMatchObject({ files_skipped_bundle: 3, files_imported: 5 });
    expect(await releasesOf("ghost-themes-bundle")).toEqual([]);
    expect(fake.downloads).not.toContain("300020");
    fake.downloads = [];
    const again = await runUntilDone(priorityVision, ["files"]);
    expect(again.runs[0].counts.files_skipped_bundle).toBe(3);
    expect(fake.downloads).toEqual([]);
    const dry = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/plan", {
      connection: priorityVision,
      parts: ["files"],
    });
    expect(dry.body.files).toMatchObject({ pending: 0, bundle_variant: 3 });
    expect(
      (await api(seller.admin, "PATCH", `/v1/plans/${plan.id}`, { kind: "single" })).status,
    ).toBe(200);
    await runUntilDone(priorityVision, ["files"]);
    expect((await releasesOf("ghost-themes-bundle")).map((r) => r.version)).toEqual(["1.0.0"]);
  });

  it("imports a draft-only version as a yanked release and keeps its file", async () => {
    await runUntilDone(priorityVision);
    const thesis = await releasesOf("thesis");
    const draft = thesis.find((r) => r.version === "1.13.0");
    expect(draft.yanked_at).not.toBeNull();
    expect(draft.assets).toHaveLength(1);
    const latest = await api(seller.read, "GET", "/v1/products/thesis/releases/latest");
    expect(latest.body.release.version).toBe("2.1.4");
  });

  it("restricts bytes only some variants have to their plans, and ignores a variant with no file", async () => {
    fake.removeFile("200002", "300002");
    fake.setBody("300005", "agency build of 3.8.1");
    fake.addFile("200004", {
      id: "900001",
      name: "agency-addon.zip",
      version: "3.8.1",
      body: "addon",
    });
    await runUntilDone(ghostKit);
    const plans = (await api(seller.read, "GET", "/v1/plans?product=ghost-kit-pro")).body
      .plans as Json[];
    const agency = plans.find((p) => p.name === "Agency").id;
    const personal = plans.find((p) => p.name === "Personal").id;
    const freelancer = plans.find((p) => p.name === "Freelancer").id;
    const releases = await releasesOf("ghost-kit-pro");
    const v381 = releases.find((r) => r.version === "3.8.1");
    expect(v381.assets.map((a: Json) => [a.filename, a.plan_ids])).toEqual([
      ["agency-addon.zip", [agency]],
      ["ghostkit-pro-agency.zip", [agency]],
      ["ghostkit-pro.zip", [freelancer, personal].sort()],
    ]);
    const v380 = releases.find((r) => r.version === "3.8.0");
    expect(v380.assets.map((a: Json) => [a.filename, a.plan_ids])).toEqual([
      ["ghostkit-pro.zip", null],
    ]);
    const forAgency = await api(
      seller.read,
      "GET",
      `/v1/products/ghost-kit-pro/releases/latest?plan=${agency}`,
    );
    expect(forAgency.body.asset.filename).toBe("agency-addon.zip");
    // Agency has two files, so the seller chooses its update.
    expect(v381.assets.map((a: Json) => a.replaces)).toEqual([null, null, "ghostkit-pro.zip"]);
  });

  it("updates every plan to its own build when no build is shared", async () => {
    fake.setBody("300005", "agency build of 3.8.1");
    await runUntilDone(ghostKit);
    const plans = (await api(seller.read, "GET", "/v1/plans?product=ghost-kit-pro")).body
      .plans as Json[];
    const product = (await api(seller.read, "GET", "/v1/products/ghost-kit-pro")).body.id;
    const customer = `cus_builds_${seller.sellerId}`;
    await env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES (?, ?, 'b@example.test')",
    )
      .bind(customer, seller.sellerId)
      .run();
    const updates = await Promise.all(
      plans.map(async ({ id, name }) => {
        const key = `BUILD-${name}-${seller.sellerId}`.toUpperCase();
        await env.DB.prepare(
          `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'manual')`,
        )
          .bind(`lic_${id.slice(4)}`, seller.sellerId, key, key, product, id, customer)
          .run();
        const { body } = await api(null, "POST", `/v1/products/${product}/update`, { key });
        const file = body.download_link && (await (await SELF.fetch(body.download_link)).text());
        return [name, body.version, file];
      }),
    );
    const shared = fake.bodies.get("300003");
    expect(updates.sort()).toEqual([
      ["Agency", "3.8.1", "agency build of 3.8.1"],
      ["Freelancer", "3.8.1", shared],
      ["Personal", "3.8.1", shared],
    ]);
  });

  it.each([
    ["the plans' builds share a name", false],
    ["each plan's build has its own name", true],
  ])("leaves the update to the seller when every plan has two files and %s", async (_, named) => {
    for (const [variant, file] of [
      ["200002", "300001"],
      ["200003", "300003"],
      ["200004", "300005"],
    ] as const) {
      if (named) {
        fake.removeFile(variant, file);
        const name = `ghostkit-pro-${variant}.zip`;
        fake.addFile(variant, { id: `8${variant}`, name, version: "3.8.1", body: name });
      } else fake.setBody(file, `build ${variant}`);
    }
    for (const variant of ["200002", "200003", "200004"]) {
      const id = `9${variant}`;
      fake.addFile(variant, { id, name: "help.pdf", version: "3.8.1", body: `manual ${variant}` });
    }
    await runUntilDone(ghostKit);
    const v381 = (await releasesOf("ghost-kit-pro")).find((r) => r.version === "3.8.1");
    expect(v381.assets.map((a: Json) => a.replaces)).toEqual(Array(6).fill(null));
  });

  it("updates a plan to the only file it got after the other plans' builds were imported", async () => {
    fake.setBody("300003", "freelancer build of 3.8.1");
    fake.removeFile("200004", "300005");
    await runUntilDone(ghostKit);
    fake.addFile("200004", {
      id: "900005",
      name: "ghostkit-pro.zip",
      version: "3.8.1",
      body: "agency build of 3.8.1",
    });
    await runUntilDone(ghostKit, ["files"]);
    const v381 = (await releasesOf("ghost-kit-pro")).find((r) => r.version === "3.8.1");
    expect(v381.assets).toHaveLength(3);
    for (const asset of v381.assets) expect(asset.replaces).toBe(asset.filename);
  });

  it("leaves a plan's second file unmarked when another plan gets the plan's first one", async () => {
    fake.setBody("300003", "freelancer build of 3.8.1");
    fake.removeFile("200004", "300005");
    await runUntilDone(ghostKit);
    const add = (variant: string, id: string, name: string, body: string) =>
      fake.addFile(variant, { id, name, version: "3.8.1", body });
    add("200004", "900006", "ghostkit-pro.zip", "freelancer build of 3.8.1");
    add("200003", "900007", "a-manual.zip", "manual");
    await runUntilDone(ghostKit, ["files"]);
    const v381 = (await releasesOf("ghost-kit-pro")).find((r) => r.version === "3.8.1");
    const manual = v381.assets.find((a: Json) => a.filename === "a-manual.zip");
    expect(manual.replaces).toBeNull();
  });

  it("marks the build of every plan when an interrupted import runs again", async () => {
    fake.setBody("300005", "agency build of 3.8.1");
    await runUntilDone(ghostKit);
    const builds = async () => {
      const v381 = (await releasesOf("ghost-kit-pro")).find((r) => r.version === "3.8.1");
      return v381.assets.map((a: Json) => [a.id, a.filename, a.replaces]) as string[][];
    };
    const [first, second] = await builds();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM external_refs WHERE target_id IN (?, ?)").bind(
        first?.[0],
        second?.[0],
      ),
      env.DB.prepare("DELETE FROM release_assets WHERE id = ?").bind(second?.[0]),
    ]);
    await runUntilDone(ghostKit, ["files"]);
    const again = await builds();
    expect(again).toHaveLength(2);
    for (const [, filename, replaces] of again) expect(replaces).toBe(filename);
  });

  it("names the versions some plans have no file for, before and after the import", async () => {
    fake.removeFile("200002", "300002");
    const gaps = [{ product: "Ghost Kit Pro", version: "3.8.0", plans: ["Personal"] }];
    const planned = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/plan", {
      connection: ghostKit,
      parts: ["catalog", "files"],
    });
    expect(planned.body.files.versions_without_file).toEqual(gaps);
    const imported = await runUntilDone(ghostKit);
    expect(imported.runs[1].report.versions_without_file).toEqual(gaps);
  });

  it("resumes after a failed download and adopts an R2 object a crashed run left without a row", async () => {
    fake.failing.add("300003");
    const first = await runUntilDone(ghostKit);
    expect(first.runs[1].counts).toMatchObject({ files_imported: 3, files_failed: 3 });
    expect(first.runs[1].report.failed.map((f: Json) => f.ls_file_id).sort()).toEqual([
      "300001",
      "300003",
      "300005",
    ]);
    const before = await api(seller.read, "GET", `/v1/imports?connection=${ghostKit}`);
    expect(before.body.phases[1]).toMatchObject({ status: "failed", run: { status: "done" } });
    const product = (await api(seller.read, "GET", "/v1/products/ghost-kit-pro")).body;
    await env.FILES.put(
      `${seller.sellerId}/${product.id}/3.8.1/ghostkit-pro.zip`,
      "100001:3.8.1:ghostkit-pro.zip",
    );
    fake.failing.clear();
    fake.downloads = [];
    const second = await runUntilDone(ghostKit);
    expect(second.runs[1].counts).toMatchObject({ files_imported: 3, assets_created: 1 });
    expect(second.runs[1].report.failed).toEqual([]);
    const after = await api(seller.read, "GET", `/v1/imports?connection=${ghostKit}`);
    expect(after.body.phases[1]).toMatchObject({ status: "done" });
    expect(fake.downloads.sort()).toEqual(["300001", "300003", "300005"]);
    expect((await releasesOf("ghost-kit-pro")).map((r) => r.assets.length)).toEqual([1, 1]);
  });

  it("stops a call at a 429 with Lemon Squeezy's Retry-After, and resumes on the next call", async () => {
    fake.limited.set("300001", 1);
    fake.retryAfter = "37";
    const first = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: ghostKit,
    });
    expect(first.body.done).toBe(false);
    expect(first.body.wait_seconds).toBe(37);
    const files = first.body.runs.at(-1);
    expect(files.counts.files_failed).toBe(0);
    expect(files.report.rate_limited).toMatchObject({
      retry_after: "37",
      limit: "10",
      remaining: "0",
    });
    const done = await runUntilDone(ghostKit);
    expect(done.wait_seconds).toBeNull();
    expect(done.runs[1].counts).toMatchObject({ files_imported: 6, files_failed: 0 });
    expect(done.runs[1].report.rate_limited).toBeUndefined();
  });

  it("keeps the wait when the call runs out of time after a 429", async () => {
    await runUntilDone(ghostKit, ["catalog"]);
    const realNow = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    fake.limited.set("300002", 1);
    fake.retryAfter = "45";
    fake.onDownload = (id) => {
      if (id === "300002") skew += 30_000;
      return undefined;
    };
    const res = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: ghostKit,
      parts: ["files"],
    });
    expect(res.body).toMatchObject({ done: false, wait_seconds: 45 });
  });

  it("waits 60 seconds when a 429 carries no Retry-After", async () => {
    fake.limited.set("300001", 1);
    fake.retryAfter = null;
    const first = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: ghostKit,
    });
    expect(first.body.wait_seconds).toBe(60);
  });

  it("defers an entire version on a 429 and imports other versions", async () => {
    fake.limited.set("300005", 1000);
    fake.retryAfter = "83826";
    const res = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: ghostKit,
    });
    expect(res.body).toMatchObject({ done: false, wait_seconds: 3600 });
    expect(res.body.runs[1].counts).toMatchObject({ files_imported: 3, files_failed: 0 });
    expect(res.body.runs[1].report.rate_limited).toMatchObject({ retry_after: "83826" });
    expect(fake.downloads.filter((id) => id === "300003")).toHaveLength(1);
    expect((await releasesOf("ghost-kit-pro")).map((release) => release.version)).toEqual([
      "3.8.0",
    ]);
    fake.limited.clear();
    const done = await runUntilDone(ghostKit);
    expect(done.runs[1].counts).toMatchObject({ files_imported: 6 });
    expect(fake.downloads.filter((id) => id === "300003")).toHaveLength(2);
    const releases = await releasesOf("ghost-kit-pro");
    expect(releases.map((r) => [r.version, r.assets.map((a: Json) => a.plan_ids)])).toEqual([
      ["3.8.1", [null]],
      ["3.8.0", [null]],
    ]);
  });

  it("keeps a draft file out of a published version, and stores new bytes under a free name", async () => {
    await runUntilDone(ghostKit);
    fake.addFile("200004", {
      id: "900010",
      name: "ghostkit-pro.zip",
      version: "3.8.1",
      body: "draft build",
    });
    fake.file("900010").attributes.status = "draft";
    fake.addFile("200003", {
      id: "900011",
      name: "ghostkit-pro.zip",
      version: "3.8.1",
      body: "freelancer rebuild",
    });
    const again = await runUntilDone(ghostKit);
    expect(again.runs[1].report.unplaced).toEqual([]);
    expect(again.runs[1].counts.files_skipped_draft).toBe(1);
    expect(again.runs[1].report.failed).toEqual([]);
    const plans = (await api(seller.read, "GET", "/v1/plans?product=ghost-kit-pro")).body
      .plans as Json[];
    const freelancer = plans.find((p) => p.name === "Freelancer").id;
    const v381 = (await releasesOf("ghost-kit-pro")).find((r) => r.version === "3.8.1");
    expect(v381.assets.map((a: Json) => [a.filename, a.plan_ids])).toEqual([
      ["ghostkit-pro-freelancer.zip", [freelancer]],
      ["ghostkit-pro.zip", null],
    ]);
  });

  it("adds a plan to a restricted asset when another variant later carries the same bytes", async () => {
    fake.setBody("300005", "agency build of 3.8.1");
    await runUntilDone(ghostKit);
    fake.addFile("200003", {
      id: "900020",
      name: "ghostkit-pro.zip",
      version: "3.8.0",
      body: "100001:3.8.0:ghostkit-pro.zip",
    });
    fake.addFile("200002", {
      id: "900021",
      name: "ghostkit-pro.zip",
      version: "3.8.1",
      body: "agency build of 3.8.1",
    });
    await runUntilDone(ghostKit);
    const plans = (await api(seller.read, "GET", "/v1/plans?product=ghost-kit-pro")).body
      .plans as Json[];
    const id = (name: string) => plans.find((p) => p.name === name).id;
    const v381 = (await releasesOf("ghost-kit-pro")).find((r) => r.version === "3.8.1");
    const agency = v381.assets.find((a: Json) => a.filename === "ghostkit-pro-agency.zip");
    expect(agency.plan_ids).toEqual([id("Agency"), id("Personal")].sort());
  });

  it("stores a Lemon Squeezy file name with quotes and non-ASCII under a safe name", async () => {
    fake.addFile("200002", {
      id: "900030",
      name: 'Thing "Pro" – 1.zip',
      version: "9.9.9",
      body: "odd name",
    });
    fake.addFile("200003", { id: "900031", name: "日本語.zip", version: "9.9.9", body: "kanji" });
    await runUntilDone(ghostKit);
    const v999 = (await releasesOf("ghost-kit-pro")).find((r) => r.version === "9.9.9");
    expect(v999.assets.map((a: Json) => a.filename).sort()).toEqual([
      "Thing-Pro-1.zip",
      "file.zip",
    ]);
  });

  it("refuses to import with a key Lemon Squeezy rejects and records the failed run", async () => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 401 }),
    );
    const res = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: ghostKit,
    });
    expect(res.status).toBe(502);
    expect(res.text).not.toContain(apiKey);
    const status = await api(seller.read, "GET", `/v1/imports?connection=${ghostKit}`);
    expect(status.body.runs[0]).toMatchObject({ part: "catalog", status: "failed" });
  });

  it("records an unreachable provider without exposing the transport error", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("synthetic-transport-detail"));
    const res = await api(seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: ghostKit,
      parts: ["catalog"],
    });
    expect(res).toMatchObject({ status: 502, body: { error: { code: "provider_error" } } });
    const status = await api(seller.read, "GET", `/v1/imports?connection=${ghostKit}`);
    expect(status.body.phases[0]).toMatchObject({ status: "failed", failure: "provider" });
    expect(res.text + status.text).not.toContain("synthetic-transport-detail");
  });

  it("stops reading a file as soon as its download exceeds the declared size", async () => {
    fake.setBody("300003", "aa");
    const cancel = vi.fn();
    fake.onDownload = (id) => {
      if (id !== "300003") return;
      let chunks = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(Uint8Array.of(1, 2, 3));
            if (++chunks === 4) controller.close();
          },
          cancel,
        }),
      );
    };

    const result = await runUntilDone(ghostKit);
    expect(result.runs[1].counts).toMatchObject({ files_imported: 3, files_failed: 3 });
    expect(cancel).toHaveBeenCalledOnce();
    expect((await releasesOf("ghost-kit-pro")).map((release) => release.version)).toEqual([
      "3.8.0",
    ]);
  });

  it.each(["request", "body"])(
    "records a failed file download %s without exposing the transport error",
    async (stage) => {
      fake.onDownload = (id) => {
        if (id !== "300003") return;
        const error = new TypeError("synthetic-download-detail");
        if (stage === "request") throw error;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(error);
            },
          }),
        );
      };
      const result = await runUntilDone(ghostKit);
      const files = result.runs[1];
      expect(files.counts.files_failed).toBe(3);
      expect(files.report.failed).toContainEqual(
        expect.objectContaining({
          ls_file_id: "300003",
          error: "Lemon Squeezy could not be reached",
        }),
      );
      const status = await api(seller.read, "GET", `/v1/imports?connection=${ghostKit}`);
      expect(status.body.phases[1].status).toBe("failed");
      expect(JSON.stringify(result) + status.text).not.toContain("synthetic-download-detail");
    },
  );
});
