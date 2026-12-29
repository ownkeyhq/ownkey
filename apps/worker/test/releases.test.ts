import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  api,
  callTool,
  type Json,
  origin,
  type Seller,
  seedCatalog,
  seedSeller,
  upload,
} from "./helpers";

let seller: Seller;
let catalog: Awaited<ReturnType<typeof seedCatalog>>;
beforeAll(async () => {
  seller = await seedSeller();
  catalog = await seedCatalog(seller);
});

const bytes = (text: string) => new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;

async function sha256(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function release(version: string, extra: Record<string, unknown> = {}) {
  const res = await api(seller.admin, "POST", "/v1/releases", {
    product: catalog.product.id,
    version,
    ...extra,
  });
  expect(res.status).toBe(200);
  return res.body;
}

async function storedObject(id: string) {
  const key = await env.DB.prepare("SELECT r2_key FROM release_assets WHERE id = ?")
    .bind(id)
    .first<string>("r2_key");
  if (!key) throw new Error("Missing stored asset");
  return env.FILES.get(key);
}

describe("releases and assets", () => {
  it("rejects REST and MCP writes during the pause and keeps buyer delivery available", async () => {
    const rel = await release("0.9.0");
    const existing = await upload(seller.admin, rel.id, "existing.zip", bytes("existing"));
    expect(existing.status).toBe(200);
    const link = await api(
      seller.admin,
      "POST",
      `/v1/assets/${existing.body.id}/download-link`,
      {},
    );
    expect(link.status).toBe(200);
    const marker = "_ops/release-file-writes/paused";
    const fence = "_ops/release-file-writes/quota-required";
    const prefix = `${seller.sellerId}/assets/`;
    const before = (await env.FILES.list({ prefix })).objects.map((object) => object.key);
    expect(before).toHaveLength(1);
    await env.FILES.put(marker, "");
    try {
      const rest = await upload(seller.admin, rel.id, "rest.zip", bytes("rest"));
      expect(rest).toMatchObject({
        status: 503,
        body: { error: { code: "release_uploads_paused" } },
      });
      const mcp = await callTool(seller.admin, "releases_addAsset", {
        release: rel.id,
        filename: "mcp.zip",
        content_base64: btoa("mcp"),
      });
      expect(mcp).toMatchObject({
        isError: true,
        data: { error: { code: "release_uploads_paused" } },
      });
      const list = await api(seller.read, "GET", `/v1/releases?product=${catalog.product.id}`);
      expect(list.body.releases).toContainEqual(
        expect.objectContaining({
          id: rel.id,
          assets: [expect.objectContaining({ filename: "existing.zip" })],
        }),
      );
      expect((await env.FILES.list({ prefix })).objects.map((object) => object.key)).toEqual(
        before,
      );
      const download = await SELF.fetch(link.body.url);
      expect(download.status).toBe(200);
      expect(await download.text()).toBe("existing");
      await env.FILES.put(fence, "");
      await env.FILES.delete(marker);
      const resumed = await upload(seller.admin, rel.id, "rest.zip", bytes("rest"));
      expect(resumed.status).toBe(200);
      expect(await (await storedObject(resumed.body.id))?.text()).toBe("rest");
    } finally {
      await env.FILES.delete([marker, fence]);
    }
  });

  it("stores an upload once with its sha256 and a readable object", async () => {
    const rel = await release("1.0.0");
    const zip = bytes("zip one");
    const res = await upload(seller.admin, rel.id, "lazy-blocks-pro.zip", zip);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      filename: "lazy-blocks-pro.zip",
      size: zip.length,
      plan_ids: null,
    });
    expect(res.body.sha256).toBe(await sha256(zip));
    const object = await storedObject(res.body.id);
    expect(await object?.text()).toBe("zip one");
  });

  it("refuses a second upload of the same file name and keeps the first bytes", async () => {
    const rel = await release("1.0.1");
    const first = await upload(seller.admin, rel.id, "lazy-blocks-pro.zip", bytes("first"));
    const again = await upload(seller.admin, rel.id, "lazy-blocks-pro.zip", bytes("second"));
    expect(again.status).toBe(409);
    const object = await storedObject(first.body.id);
    expect(await object?.text()).toBe("first");
  });

  it("adopts an R2 object left without a row when the same bytes come again, and refuses other bytes", async () => {
    const rel = await release("1.0.2");
    const key = `${seller.sellerId}/${catalog.product.id}/1.0.2/`;
    await env.FILES.put(`${key}a.zip`, "same");
    await env.FILES.put(`${key}b.zip`, "old");
    expect((await upload(seller.admin, rel.id, "a.zip", bytes("same"))).status).toBe(200);
    const other = await upload(seller.admin, rel.id, "b.zip", bytes("new"));
    expect(other.status).toBe(409);
    expect(await (await env.FILES.get(`${key}b.zip`))?.text()).toBe("old");
  });

  it("gives one of several concurrent uploads of a file name, and 409 to the rest", async () => {
    const rel = await release("1.0.3");
    const results = await Promise.all(
      ["a", "b", "c", "d"].map((x) => upload(seller.admin, rel.id, "race.zip", bytes(`race ${x}`))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    const winner = results.find((r) => r.status === 200)?.body;
    const object = await storedObject(winner.id);
    expect(await sha256(new Uint8Array(await (object as R2ObjectBody).arrayBuffer()))).toBe(
      winner.sha256,
    );
  });

  it("refuses an upload without a Content-Length, an unsafe file name, and plans of another product", async () => {
    const rel = await release("1.0.4");
    const chunked = await SELF.fetch(`${origin}/v1/releases/${rel.id}/assets?filename=x.zip`, {
      method: "POST",
      headers: { Authorization: `Bearer ${seller.admin}` },
      body: new ReadableStream({
        start(c) {
          c.enqueue(bytes("x"));
          c.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect(chunked.status).toBe(411);
    for (const name of ["../x.zip", ".hidden", "a/b.zip", "a..zip"]) {
      expect((await upload(seller.admin, rel.id, name, bytes("x"))).status).toBe(400);
    }
    const other = await seedCatalog(seller, "-other");
    expect((await upload(seller.admin, rel.id, "x.zip", bytes("x"), [other.plan.id])).status).toBe(
      400,
    );
    expect((await upload(seller.read, rel.id, "x.zip", bytes("x"))).status).toBe(403);
  });

  it("uploads through MCP with base64 content", async () => {
    const rel = await release("1.0.5");
    const res = await callTool(seller.admin, "releases_addAsset", {
      release: rel.id,
      filename: "mcp.zip",
      content_base64: btoa("from mcp"),
    });
    expect(res.isError).toBe(false);
    expect(res.data.sha256).toBe(await sha256(bytes("from mcp")));
    const big = new Uint8Array(5_000_000).fill(65);
    let binary = "";
    for (let i = 0; i < big.length; i += 50_000) {
      binary += String.fromCharCode(...big.subarray(i, i + 50_000));
    }
    const large = await callTool(seller.admin, "releases_addAsset", {
      release: rel.id,
      filename: "large.zip",
      content_base64: btoa(binary),
    });
    expect(large.isError).toBe(false);
    expect(large.data.size).toBe(5_000_000);
    const empty = await callTool(seller.admin, "releases_addAsset", {
      release: rel.id,
      filename: "empty.zip",
      content_base64: "",
    });
    expect(empty.isError).toBe(true);
    expect(empty.data.error.message).toBe("The file is empty");
    const bad = await callTool(seller.admin, "releases_addAsset", {
      release: rel.id,
      filename: "bad.zip",
      content_base64: "%%%",
    });
    expect(bad.isError).toBe(true);
  });
});

describe("releases.latest", () => {
  let product: Json;
  let personal: Json;
  let agency: Json;
  beforeAll(async () => {
    const c = await seedCatalog(seller, "-latest");
    product = c.product;
    personal = c.plan;
    agency = (
      await api(seller.admin, "POST", "/v1/plans", {
        product: product.id,
        name: "Agency",
        activation_limit: null,
        interval: "year",
      })
    ).body;
  });

  const add = async (version: string, files: Record<string, string[]>, extra = {}) => {
    const rel = await api(seller.admin, "POST", "/v1/releases", {
      product: product.id,
      version,
      ...extra,
    });
    for (const [name, plans] of Object.entries(files)) {
      expect(
        (await upload(seller.admin, rel.body.id, name, bytes(`${version} ${name}`), plans)).status,
      ).toBe(200);
    }
    return rel.body;
  };
  const latest = async (plan?: string) =>
    (
      await api(
        seller.read,
        "GET",
        `/v1/products/${product.id}/releases/latest${plan ? `?plan=${plan}` : ""}`,
      )
    ).body;

  it("picks the highest stable semver with a file, skipping beta, yanked and empty releases", async () => {
    await add("1.9.0", { "p.zip": [] });
    await add("1.10.0", { "p.zip": [] });
    await add("2.0.0-beta.1", { "p.zip": [] }, { channel: "beta" });
    await api(seller.admin, "POST", "/v1/releases", { product: product.id, version: "3.0.0" });
    expect((await latest()).release.version).toBe("1.10.0");
    const yanked = await add("1.11.0", { "p.zip": [] });
    expect((await latest()).release.version).toBe("1.11.0");
    await api(seller.admin, "POST", `/v1/releases/${yanked.id}/yank`);
    expect((await latest()).release.version).toBe("1.10.0");
  });

  it("gives a plan its own build of a file, and keeps other plan-only files as extras", async () => {
    await add("1.12.0", { "p.zip": [], "p-agency.zip": [] });
    const rel = (await latest()).release;
    expect(rel.version).toBe("1.12.0");
    const build = await add("1.13.0", { "p.zip": [] });
    await upload(
      seller.admin,
      build.id,
      "p-agency.zip",
      bytes("agency build"),
      [agency.id],
      "p.zip",
    );
    await upload(seller.admin, build.id, "extra.zip", bytes("agency only"), [agency.id]);
    const forAgency = await latest(agency.id);
    expect(forAgency.asset.filename).toBe("p-agency.zip");
    expect(forAgency.release.assets.map((a: Json) => a.filename)).toEqual([
      "extra.zip",
      "p-agency.zip",
      "p.zip",
    ]);
    const forPersonal = await latest(personal.id);
    expect(forPersonal.asset.filename).toBe("p.zip");
    expect(forPersonal.release.assets.map((a: Json) => a.filename)).toEqual(["p.zip"]);
  });

  it("keeps a plan's build when the plan is renamed, and refuses replaces without a shared file", async () => {
    await api(seller.admin, "PATCH", `/v1/plans/${agency.id}`, { name: "Studio" });
    expect((await latest(agency.id)).asset.filename).toBe("p-agency.zip");
    await api(seller.admin, "PATCH", `/v1/plans/${agency.id}`, { name: "Agency" });
    const rel = await add("1.13.0-rc.1", { "p.zip": [] }, { channel: "beta" });
    const bad = await upload(seller.admin, rel.id, "q.zip", bytes("q"), [agency.id], "missing.zip");
    expect(bad.status).toBe(400);
    const noPlans = await upload(seller.admin, rel.id, "q.zip", bytes("q"), [], "p.zip");
    expect(noPlans.status).toBe(400);
  });

  it("never updates a plan to an extra file", async () => {
    const addOn = await add("1.13.1", { "p.zip": [] });
    await upload(seller.admin, addOn.id, "p-addon.zip", bytes("add-on"), [agency.id]);
    expect((await latest(agency.id)).asset.filename).toBe("p.zip");
  });

  it("updates each plan to its own build when a release has no shared file", async () => {
    const release = await add("1.13.2", {});
    const put = (name: string, plan: string, replaces?: string) =>
      upload(seller.admin, release.id, name, bytes(`${name} 1.13.2`), [plan], replaces);
    expect((await put("a-extra.zip", agency.id)).status).toBe(200);
    for (const [name, plan] of [
      ["p-agency.zip", agency.id],
      ["p-personal.zip", personal.id],
    ] as const) {
      const stored = await put(name, plan, name);
      expect(stored).toMatchObject({ status: 200, body: { plan_ids: [plan], replaces: name } });
    }
    expect((await latest(agency.id)).asset.filename).toBe("p-agency.zip");
    expect((await latest(personal.id)).asset.filename).toBe("p-personal.zip");
    const shared = await upload(seller.admin, release.id, "p.zip", bytes("p"), [], "p.zip");
    expect(shared.status).toBe(400);
    await api(seller.admin, "POST", `/v1/releases/${release.id}/yank`);
  });

  it("serves a new release at once although the previous answer is cached", async () => {
    expect((await latest()).release.version).toBe("1.13.1");
    await add("1.14.0", { "p.zip": [] });
    expect((await latest()).release.version).toBe("1.14.0");
  });

  it("moves a release between channels", async () => {
    const res = await api(seller.read, "GET", `/v1/releases?product=${product.id}`);
    const top = res.body.releases.find((r: Json) => r.version === "1.14.0");
    await api(seller.admin, "PUT", `/v1/releases/${top.id}/channel`, { channel: "beta" });
    expect((await latest()).release.version).toBe("1.13.1");
    expect(res.body.releases[0].version).toBe("3.0.0");
  });
});
