import { createExecutionContext, env, SELF } from "cloudflare:test";
import { signDownload } from "@ownkey/core";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { api, type Json, type Seller, seedCatalog, seedSeller, upload } from "./helpers";

let seller: Seller;
let catalog: Awaited<ReturnType<typeof seedCatalog>>;
let lifetimePlan: Json;
let otherProductPlan: Json;
let release: Json;
let asset: Json;
let restricted: Json;

const day = 24 * 60 * 60 * 1000;
const iso = (offset: number) => new Date(Date.now() + offset).toISOString();
let seq = 0;

async function license(
  planId: string,
  fields: { paidUntil?: string | null; disabledAt?: string | null } = {},
) {
  seq += 1;
  const id = `lic_r12x${seq}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO customers (id, seller_id, email) VALUES ('cus_r12', ?, 'r12@example.com')",
    ).bind(seller.sellerId),
    env.DB.prepare(
      "INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source, paid_until, disabled_at) SELECT ?, ?, ?, ?, product_id, id, 'cus_r12', 'manual', ?, ? FROM plans WHERE id = ?",
    ).bind(
      id,
      seller.sellerId,
      `LZB-TEST-${seq}`,
      `LZB-TEST-${seq}`,
      fields.paidUntil === undefined ? iso(30 * day) : fields.paidUntil,
      fields.disabledAt ?? null,
      planId,
    ),
  ]);
  return id;
}

async function link(assetId: string, licenseId: string | null) {
  return api(seller.admin, "POST", `/v1/assets/${assetId}/download-link`, {
    license_id: licenseId,
  });
}

async function fetchToken(urlOrToken: string) {
  const url = urlOrToken.startsWith("https://")
    ? urlOrToken
    : `https://api-staging.ownkey.dev/download/${urlOrToken}`;
  return SELF.fetch(url);
}

beforeAll(async () => {
  seller = await seedSeller();
  catalog = await seedCatalog(seller);
  lifetimePlan = (
    await api(seller.admin, "POST", "/v1/plans", {
      product: catalog.product.id,
      name: "Lifetime",
      activation_limit: null,
      interval: null,
      downloads: "lifetime",
    })
  ).body;
  otherProductPlan = (await seedCatalog(seller, "-other")).plan;
  release = (
    await api(seller.admin, "POST", "/v1/releases", {
      product: catalog.product.id,
      version: "4.2.0",
    })
  ).body;
  asset = (
    await upload(
      seller.admin,
      release.id,
      "lazy-blocks-pro.zip",
      new TextEncoder().encode("the zip"),
    )
  ).body;
  restricted = (
    await upload(seller.admin, release.id, "agency-addon.zip", new TextEncoder().encode("addon"), [
      lifetimePlan.id,
    ])
  ).body;
});

describe("rule-12: /download streams only what the license may download, and checks again before streaming", () => {
  it("mints links for an admin key only", async () => {
    const res = await api(seller.read, "POST", `/v1/assets/${asset.id}/download-link`, {});
    expect(res.status).toBe(403);
  });

  it("streams the file with Content-Disposition for a link without a license, valid for 1 hour", async () => {
    const res = await link(asset.id, null);
    expect(res.status).toBe(200);
    expect(Date.parse(res.body.expires_at) - Date.now()).toBeGreaterThan(3590 * 1000);
    expect(Date.parse(res.body.expires_at) - Date.now()).toBeLessThanOrEqual(3600 * 1000);
    expect(res.body.url).toMatch(
      /^https:\/\/api-staging\.ownkey\.dev\/download\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?expires=[0-9]+$/,
    );
    expect(new URL(res.body.url).searchParams.get("expires")).toBe(
      String(Date.parse(res.body.expires_at) / 1000),
    );
    const file = await fetchToken(res.body.url);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toBe(
      `attachment; filename="lazy-blocks-pro.zip"; filename*=UTF-8''lazy-blocks-pro.zip`,
    );
    expect(file.headers.get("content-type")).toBe("application/zip");
    expect(file.headers.get("cache-control")).toBe("private, no-store");
    expect(file.headers.get("x-checksum-sha256")).toBe(asset.sha256);
    expect(await file.text()).toBe("the zip");
  });

  it.each([
    ["bytes=0-2", "bytes 0-2/7", "the"],
    ["bytes=4-999", "bytes 4-6/7", "zip"],
    ["bytes=4-", "bytes 4-6/7", "zip"],
    ["bytes=-3", "bytes 4-6/7", "zip"],
  ])("serves the requested bytes for %s", async (range, contentRange, bytes) => {
    const { body } = await link(asset.id, await license(catalog.plan.id));
    const response = await SELF.fetch(body.url, { headers: { range } });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(contentRange);
    expect(response.headers.get("content-length")).toBe(String(bytes.length));
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(bytes);
  });

  it("returns 416 without sending bytes and ignores ranges for HEAD and unsupported forms", async () => {
    const { body } = await link(asset.id, null);
    for (const range of ["bytes=7-", "bytes=-0", "bytes=6-4", "bytes=999999999999999999999-"]) {
      const response = await SELF.fetch(body.url, { headers: { range } });
      expect(response.status).toBe(416);
      expect(response.headers.get("content-range")).toBe("bytes */7");
      expect(await response.text()).toBe("");
    }
    const head = await SELF.fetch(body.url, { method: "HEAD", headers: { range: "bytes=0-1" } });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("7");
    expect(await head.text()).toBe("");
    const etag = head.headers.get("etag");
    if (!etag) throw new Error("Expected an ETag");
    const match = await SELF.fetch(body.url, { headers: { range: "bytes=0-1", "if-range": etag } });
    expect(match.status).toBe(206);
    expect(new TextDecoder().decode(await match.arrayBuffer())).toBe("th");
    for (const headers of [
      { range: "bytes=0-1,3-4" },
      { range: "items=0-1" },
      { range: "bytes=0-1", "if-range": '"stale"' },
    ]) {
      const response = await SELF.fetch(body.url, { headers });
      expect(response.status).toBe(200);
      expect(new TextDecoder().decode(await response.arrayBuffer())).toBe("the zip");
    }
  });

  it("isolates repeated delivery by client and license and meters the resulting responses", async () => {
    const { body } = await link(asset.id, await license(catalog.plan.id));
    const other = (await link(asset.id, await license(catalog.plan.id))).body;
    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv = {
      ...env,
      DELIVERY_METRICS: { writeDataPoint: (point: AnalyticsEngineDataPoint) => points.push(point) },
    };
    const get = (url: string, ip: string, range?: string) =>
      worker.fetch(
        new Request(url, { headers: { "cf-connecting-ip": ip, ...(range ? { range } : {}) } }),
        testEnv,
        createExecutionContext(),
      );
    await env.DB.prepare("UPDATE sellers SET plan = 'grow' WHERE id = ?")
      .bind(seller.sellerId)
      .run();
    try {
      for (let index = 0; index < 120; index += 1) {
        const response = await get(body.url, "192.0.2.10", "bytes=0-0");
        expect(response.status).toBe(206);
        expect(new TextDecoder().decode(await response.arrayBuffer())).toBe("t");
      }
      const [blocked, differentIp, differentLicense, invalid] = await Promise.all([
        get(body.url, "192.0.2.10", "bytes=0-0"),
        get(body.url, "192.0.2.11"),
        get(other.url, "192.0.2.10"),
        get("https://api-staging.ownkey.dev/download/invalid", "192.0.2.10", "bytes=0-0"),
      ]);
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("retry-after")).toBe("60");
      expect(new TextDecoder().decode(await differentIp.arrayBuffer())).toBe("the zip");
      expect(new TextDecoder().decode(await differentLicense.arrayBuffer())).toBe("the zip");
      expect(invalid.status).toBe(403);
      const index = points[0]?.indexes?.[0];
      expect(index).toMatch(/^[A-Za-z0-9+/]{43}=$/);
      expect(points).toHaveLength(124);
      expect(points).toContainEqual({
        indexes: [index],
        blobs: ["signed", "GET", "range"],
        doubles: [429, 250_000],
      });
      expect(points).toContainEqual({
        indexes: [index],
        blobs: ["signed", "GET", "plain"],
        doubles: [200, 250_000],
      });
      expect(points).toContainEqual({
        indexes: ["unattributed"],
        blobs: ["signed", "GET", "range"],
        doubles: [403, 0],
      });
    } finally {
      await env.DB.prepare("UPDATE sellers SET plan = NULL WHERE id = ?")
        .bind(seller.sellerId)
        .run();
    }
  });

  it("serves a valid license whose plan grants the product, and a lapsed lifetime-downloads license", async () => {
    for (const licenseId of [
      await license(catalog.plan.id),
      await license(catalog.plan.id, { paidUntil: null }),
      await license(lifetimePlan.id, { paidUntil: iso(-day) }),
    ]) {
      const res = await link(asset.id, licenseId);
      expect(res.status).toBe(200);
      expect((await fetchToken(res.body.url)).status).toBe(200);
    }
  });

  it.each([
    ["a disabled license", () => license(catalog.plan.id, { disabledAt: iso(-day) })],
    ["a lapsed while-paid license", () => license(catalog.plan.id, { paidUntil: iso(-1000) })],
    ["a plan that does not grant the product", () => license(otherProductPlan.id)],
  ])("refuses a link for %s", async (_case, make) => {
    const res = await link(asset.id, await make());
    expect(res.status).toBe(403);
  });

  it("refuses a file restricted to other plans and serves it to its own plan", async () => {
    expect((await link(restricted.id, await license(catalog.plan.id))).status).toBe(403);
    const own = await link(restricted.id, await license(lifetimePlan.id, { paidUntil: iso(-day) }));
    expect((await fetchToken(own.body.url)).status).toBe(200);
  });

  it("checks the license again at download: disabled or lapsed after the link was made gets 403", async () => {
    const disabled = await license(catalog.plan.id);
    const lapsed = await license(catalog.plan.id);
    const a = await link(asset.id, disabled);
    const b = await link(asset.id, lapsed);
    await env.DB.prepare("UPDATE licenses SET disabled_at = ? WHERE id = ?")
      .bind(iso(0), disabled)
      .run();
    await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
      .bind(iso(-1000), lapsed)
      .run();
    for (const url of [a.body.url, b.body.url]) {
      const res = await SELF.fetch(url, { headers: { range: "bytes=0-0" } });
      expect(res.status).toBe(403);
      expect(res.headers.has("content-range")).toBe(false);
      expect(await res.json()).toEqual({
        error: { code: "forbidden", message: "This download link is not valid" },
      });
    }
  });

  it("refuses a release yanked after the link was made", async () => {
    const rel = (
      await api(seller.admin, "POST", "/v1/releases", {
        product: catalog.product.id,
        version: "4.2.1",
      })
    ).body;
    const file = (await upload(seller.admin, rel.id, "p.zip", new TextEncoder().encode("p"))).body;
    const res = await link(file.id, null);
    await api(seller.admin, "POST", `/v1/releases/${rel.id}/yank`);
    expect((await fetchToken(res.body.url)).status).toBe(403);
    expect((await link(file.id, null)).status).toBe(403);
  });

  it("refuses tampered, expired, over-long and malformed tokens with the same 403", async () => {
    const good = new URL((await link(asset.id, null)).body.url).pathname.split(
      "/download/",
    )[1] as string;
    const [payload, mac] = good.split(".") as [string, string];
    const flip = (s: string, i: number) =>
      s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
    const key = env.DOWNLOAD_HMAC_KEY;
    const now = Math.floor(Date.now() / 1000);
    const forged = await signDownload("not-the-server-key-not-the-server-key", {
      assetId: asset.id,
      licenseId: null,
      expiresAt: now + 600,
    });
    const tokens = [
      `${flip(payload, 3)}.${mac}`,
      `${payload}.${flip(mac, 3)}`,
      `${payload}.${mac}x`,
      `${payload}.${mac}.extra`,
      payload,
      forged,
      `${await signDownload(key, { assetId: asset.id, licenseId: null, expiresAt: now - 1 })}?expires=${now + 600}`,
      await signDownload(key, { assetId: asset.id, licenseId: null, expiresAt: now + 7200 }),
      await signDownload(key, { assetId: "ast_missing", licenseId: null, expiresAt: now + 600 }),
      await signDownload(key, {
        assetId: asset.id,
        licenseId: "lic_missing",
        expiresAt: now + 600,
      }),
      "%00",
      "a".repeat(500),
    ];
    for (const token of tokens) {
      const res = await fetchToken(token);
      expect(res.status, token).toBe(403);
      expect(await res.json()).toEqual({
        error: { code: "forbidden", message: "This download link is not valid" },
      });
    }
  });

  it("answers HEAD without a body and allows the same link again within its hour", async () => {
    const url = (await link(asset.id, null)).body.url;
    const head = await SELF.fetch(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const results = await Promise.all(Array.from({ length: 5 }, () => fetchToken(url)));
    expect(await Promise.all(results.map((r) => r.text()))).toEqual(Array(5).fill("the zip"));
  });
});

describe("rule-12: /update returns download_link only when the license may download, to a release not yanked", () => {
  async function update(licenseId: string | null) {
    const key =
      licenseId === null
        ? ""
        : ((
            await env.DB.prepare("SELECT key FROM licenses WHERE id = ?").bind(licenseId).first<{
              key: string;
            }>()
          )?.key ?? "");
    // These keys answer in EDD's words, which link only a site the key is active on.
    if (key !== "") {
      await api(null, "POST", `/v1/products/${catalog.product.id}/licenses/activate`, {
        key,
        site_url: "https://example.com",
      });
    }
    const res = await SELF.fetch(
      `https://api-staging.ownkey.dev/wp/v1/${catalog.product.id}/update`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ license: key, url: "https://example.com", version: "4.0.0" }),
      },
    );
    return { status: res.status, body: (await res.json()) as Json };
  }

  it("links a valid license's plan file, which downloads, and the link lives 1 hour", async () => {
    const res = await update(await license(catalog.plan.id));
    expect(res.body).toMatchObject({ success: true, name: "Lazy Blocks Pro", version: "4.2.0" });
    const url = new URL(res.body.download_link as string);
    const token = url.pathname.split("/download/")[1] as string;
    const [payload] = token.split(".");
    const [, , exp] = JSON.parse(atob((payload as string).replace(/-/g, "+").replace(/_/g, "/")));
    expect(url.searchParams.get("expires")).toBe(String(exp));
    expect(exp - Date.now() / 1000).toBeGreaterThan(3590);
    expect(exp - Date.now() / 1000).toBeLessThanOrEqual(3600);
    const file = await fetchToken(res.body.download_link);
    expect(await file.text()).toBe("the zip");
  });

  it("links a lapsed lifetime-downloads license to the shared file, never to its extra", async () => {
    const res = await update(await license(lifetimePlan.id, { paidUntil: iso(-day) }));
    const file = await fetchToken(res.body.download_link);
    expect(file.headers.get("x-checksum-sha256")).toBe(asset.sha256);
  });

  it.each([
    ["a disabled license", () => license(catalog.plan.id, { disabledAt: iso(-day) })],
    ["a lapsed while-paid license", () => license(catalog.plan.id, { paidUntil: iso(-1000) })],
    ["a plan that does not grant the product", () => license(otherProductPlan.id)],
    ["no key", async () => null],
  ])("gives the version and no link for %s", async (_case, make) => {
    const res = await update(await make());
    expect(res).toEqual({
      status: 200,
      body: { success: true, name: "Lazy Blocks Pro", version: "4.2.0", download_link: "" },
    });
  });

  it("skips a yanked release", async () => {
    const valid = await license(catalog.plan.id);
    const rel = (
      await api(seller.admin, "POST", "/v1/releases", {
        product: catalog.product.id,
        version: "4.3.0",
      })
    ).body;
    await upload(seller.admin, rel.id, "lazy-blocks-pro.zip", new TextEncoder().encode("4.3.0"));
    expect((await update(valid)).body.version).toBe("4.3.0");
    await api(seller.admin, "POST", `/v1/releases/${rel.id}/yank`);
    const res = await update(valid);
    expect(res.body.version).toBe("4.2.0");
    expect(await (await fetchToken(res.body.download_link)).text()).toBe("the zip");
  });
});
