import { createExecutionContext, env, SELF } from "cloudflare:test";
import { sealEddDownloadGrant, signDownload } from "@ownkey/core";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { seal } from "../../../packages/core/src/crypto/secretbox";
import worker from "../src/index";
import { api, seedCatalog, seedSeller, upload } from "./helpers";

const origin = "https://api-staging.ownkey.dev";
const zip = "synthetic zip";
const licenseId = "lic_eddtest";
const activationId = "act_eddtest";
let assetId: string;
let releaseId: string;
let sha256: string;
let productId: string;
let sellerId: string;
let planId: string;
let token: string;

function redeem(grant = token, method = "GET") {
  return SELF.fetch(`${origin}/download/edd/${grant}`, { method });
}

async function expectRefused(grant = token) {
  const get = await SELF.fetch(`${origin}/download/edd/${grant}`, {
    headers: { range: "bytes=0-0" },
  });
  expect(get.headers.has("content-range")).toBe(false);
  expect(get.status).toBe(403);
  expect(get.headers.get("cache-control")).toBe("private, no-store");
  expect(await get.json()).toEqual({
    error: { code: "forbidden", message: "This download link is not valid" },
  });
  const head = await redeem(grant, "HEAD");
  expect(head.status).toBe(403);
  expect(head.headers.get("cache-control")).toBe("private, no-store");
  expect(await head.text()).toBe("");
}

function insertActivation(
  id: string,
  license: string,
  product: string,
  seller: string,
  kind: string,
) {
  const site = `https://${id.replace("_", "-")}.example.com`;
  const now = new Date().toISOString();
  return env.DB.prepare(
    "INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url, site_url_normalized, kind, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(id, seller, license, product, id, site, site, kind, now, now);
}

beforeAll(async () => {
  const seller = await seedSeller();
  sellerId = seller.sellerId;
  const { product, plan } = await seedCatalog(seller);
  productId = product.id;
  planId = plan.id;
  const otherProduct = (await seedCatalog(seller, "-other")).product;
  const otherSeller = await seedSeller();
  const release = await api(seller.admin, "POST", "/v1/releases", {
    product: productId,
    version: "1.0.0",
  });
  expect(release.status).toBe(200);
  releaseId = release.body.id;
  const asset = await upload(seller.admin, releaseId, "plugin.zip", new TextEncoder().encode(zip));
  expect(asset.status).toBe(200);
  assetId = asset.body.id;
  sha256 = asset.body.sha256;

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES ('cus_eddtest', ?, 'edd@example.com')",
    ).bind(sellerId),
    ...[licenseId, "lic_other"].map((id) =>
      env.DB.prepare(
        "INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source) VALUES (?, ?, ?, ?, ?, ?, 'cus_eddtest', 'manual')",
      ).bind(id, sellerId, id, id, productId, plan.id),
    ),
    insertActivation(activationId, licenseId, productId, sellerId, "production"),
    insertActivation("act_otherlicense", "lic_other", productId, sellerId, "production"),
    insertActivation("act_otherproduct", licenseId, otherProduct.id, sellerId, "production"),
    insertActivation("act_otherseller", licenseId, productId, otherSeller.sellerId, "production"),
    insertActivation("act_machine", licenseId, productId, sellerId, "machine"),
  ]);
  token = await sealEddDownloadGrant(env.CREDENTIALS_KEY, { assetId, licenseId, activationId });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("serves repeated GET and HEAD after the standard download link expires", async () => {
  const issuedAt = Date.now();
  const standardToken = await signDownload(env.DOWNLOAD_HMAC_KEY, {
    assetId,
    licenseId,
    expiresAt: Math.floor(issuedAt / 1000) + 3600,
  });
  const standardUrl = `${origin}/download/${standardToken}`;
  const standard = await SELF.fetch(standardUrl);
  expect(standard.status).toBe(200);
  expect(new TextDecoder().decode(await standard.arrayBuffer())).toBe(zip);
  vi.setSystemTime(issuedAt + 3601_000);
  expect((await SELF.fetch(standardUrl)).status).toBe(403);
  for (const method of ["GET", "HEAD", "GET", "HEAD"]) {
    const response = await redeem(token, method);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("content-length")).toBe(String(zip.length));
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename=\"plugin.zip\"; filename*=UTF-8''plugin.zip",
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-checksum-sha256")).toBe(sha256);
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(
      method === "GET" ? zip : "",
    );
  }
  expect((await SELF.fetch(`${origin}/download/${token}`)).status).toBe(403);
});

it("serves an EDD range while the site's activation is valid", async () => {
  const result = await SELF.fetch(`${origin}/download/edd/${token}`, {
    headers: { range: "bytes=0-8" },
  });
  expect(result.status).toBe(206);
  expect(result.headers.get("content-range")).toBe(`bytes 0-8/${zip.length}`);
  expect(new TextDecoder().decode(await result.arrayBuffer())).toBe("synthetic");
});

it.each(["missing", "otherlicense", "otherproduct", "otherseller", "machine"])(
  "refuses an activation that is %s",
  async (suffix) => {
    const grant = await sealEddDownloadGrant(env.CREDENTIALS_KEY, {
      assetId,
      licenseId,
      activationId: `act_${suffix}`,
    });
    await expectRefused(grant);
  },
);

it("rejects tampering, malformed segments, wrong ID shapes, and another sealed context", async () => {
  const [version, iv, ciphertext] = token.split(".") as [string, string, string];
  const payload = JSON.stringify([assetId, licenseId, activationId]);
  const context = "ownkey:download:edd:v1";
  for (const invalid of [
    `${version}.${iv}.${ciphertext[0] === "A" ? "B" : "A"}${ciphertext.slice(1)}`,
    `${token}.extra`,
    `v2.${iv}.${ciphertext}`,
    `${version}.${iv.slice(1)}.${ciphertext}`,
    `${version}.${iv}.`,
    "a".repeat(257),
    await seal(env.CREDENTIALS_KEY, payload, "different-context"),
    await seal(env.CREDENTIALS_KEY, JSON.stringify([assetId, activationId, licenseId]), context),
    await seal(
      env.CREDENTIALS_KEY,
      JSON.stringify([assetId, licenseId, activationId, "extra"]),
      context,
    ),
  ]) {
    await expectRefused(invalid);
  }
});

it("redacts the nested download path from request logs", async () => {
  const sink = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const response = await worker.fetch(
    new Request(`${origin}/download/edd/${token}`, { method: "HEAD" }),
    env,
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  const logs = sink.mock.calls.flat().join("\n");
  expect(logs).toContain("/download/[redacted]");
  expect(logs).not.toContain(token);
});

it.each([
  ["site deactivation", "UPDATE activations SET deactivated_at = ? WHERE id = ?", activationId],
  ["license revocation", "UPDATE licenses SET disabled_at = ? WHERE id = ?", licenseId],
  ["release yank", "UPDATE releases SET yanked_at = ? WHERE id = ?", () => releaseId],
] as const)("refuses a previously redeemed grant after %s", async (_label, sql, target) => {
  expect((await redeem(token, "HEAD")).status).toBe(200);
  const id = typeof target === "function" ? target() : target;
  await env.DB.prepare(sql).bind(new Date().toISOString(), id).run();
  try {
    await expectRefused();
  } finally {
    await env.DB.prepare(sql).bind(null, id).run();
  }
});

it("rechecks paid eligibility, the asset's plan restriction, and the product grant", async () => {
  const cases = [
    ["UPDATE licenses SET paid_until = ? WHERE id = ?", "2000-01-01T00:00:00.000Z", licenseId],
    ["UPDATE release_assets SET plan_ids = ? WHERE id = ?", '["pln_other"]', assetId],
  ] as const;
  for (const [sql, value, id] of cases) {
    await env.DB.prepare(sql).bind(value, id).run();
    try {
      await expectRefused();
    } finally {
      await env.DB.prepare(sql).bind(null, id).run();
    }
  }
  await env.DB.prepare("DELETE FROM plan_grants WHERE plan_id = ? AND product_id = ?")
    .bind(planId, productId)
    .run();
  try {
    await expectRefused();
  } finally {
    await env.DB.prepare(
      "INSERT INTO plan_grants (id, seller_id, plan_id, product_id) VALUES ('pgr_eddtest', ?, ?, ?)",
    )
      .bind(sellerId, planId, productId)
      .run();
  }
});
