import { env, SELF } from "cloudflare:test";
import { verifyDownload } from "@ownkey/core";
import { beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../../../packages/sdk/src/index.ts";
import { api, clientIp, origin, type Seller, seedCatalog, seedSeller, upload } from "./helpers";

let seller: Seller;
let desktop: string;
let legacy: string;
let paidPlan: string;
let otherPlan: string;
let bundlePlan: string;
let release: string;
let desktopAsset: string;
let nextLicense = 0;

const notes = "Desktop fixes • sürüm 1.10";
const metadata = { version: "1.10", notes, download_link: null };
const empty = { version: null, notes: null, download_link: null };
const updatePath = (id: string) => `/v1/products/${id}/update`;
const linuxArm = { platform: "linux", arch: "arm64" };

async function createRelease(
  product: string,
  version: string,
  options: { channel?: "beta"; notes?: string } = {},
): Promise<string> {
  const res = await api(seller.admin, "POST", "/v1/releases", { product, version, ...options });
  expect(res.status).toBe(200);
  return res.body.id;
}

async function addFile(
  releaseId: string,
  name: string,
  target?: { platform: string | null; arch: string | null },
  planIds?: string[],
  replaces?: string,
): Promise<string> {
  const res = await upload(
    seller.admin,
    releaseId,
    name,
    new TextEncoder().encode(name),
    planIds,
    replaces,
  );
  expect(res.status).toBe(200);
  if (target) {
    await env.DB.prepare("UPDATE release_assets SET platform = ?, arch = ? WHERE id = ?")
      .bind(target.platform, target.arch, res.body.id)
      .run();
  }
  return res.body.id;
}

async function license(
  plan: string,
  paidUntil: string | null = null,
  disabledAt: string | null = null,
) {
  nextLicense += 1;
  const id = `lic_update${nextLicense}`;
  const key = `TEST-UPDATE-${nextLicense}`;
  await env.DB.prepare(
    "INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source, paid_until, disabled_at) SELECT ?, seller_id, ?, ?, product_id, id, 'cus_update', 'manual', ?, ? FROM plans WHERE id = ?",
  )
    .bind(id, key, key, paidUntil, disabledAt, plan)
    .run();
  return { id, key };
}

async function fileAt(link: string) {
  const response = await SELF.fetch(link);
  expect(response.status).toBe(200);
  return new TextDecoder().decode(await response.arrayBuffer());
}

beforeAll(async () => {
  seller = await seedSeller();
  const catalog = await seedCatalog(seller);
  legacy = catalog.product.id;
  otherPlan = catalog.plan.id;
  const app = await api(seller.admin, "POST", "/v1/products", {
    brand: catalog.brand.id,
    slug: "synthetic-desktop",
    name: "Synthetic Desktop",
    key_prefix: "DESK",
  });
  expect(app.status).toBe(200);
  desktop = app.body.id;

  const paid = await api(seller.admin, "POST", "/v1/plans", {
    product: desktop,
    name: "While paid",
    activation_limit: 1,
    interval: "year",
  });
  expect(paid.status).toBe(200);
  paidPlan = paid.body.id;
  const bundle = await api(seller.admin, "POST", "/v1/plans", {
    product: legacy,
    name: "Bundle",
    kind: "bundle",
    activation_limit: null,
    interval: null,
    downloads: "lifetime",
  });
  expect(bundle.status).toBe(200);
  bundlePlan = bundle.body.id;
  const grants = await api(seller.admin, "PUT", `/v1/plans/${bundlePlan}/grants`, {
    products: [desktop],
  });
  expect(grants.status).toBe(200);
  await env.DB.prepare(
    "INSERT INTO customers (id, seller_id, email) VALUES ('cus_update', ?, 'update@example.test')",
  )
    .bind(seller.sellerId)
    .run();

  release = await createRelease(desktop, "1.10", { notes });
  await addFile(release, "a-universal.zip");
  await addFile(release, "b-linux.zip", { platform: "linux", arch: null });
  desktopAsset = await addFile(release, "c-linux-arm64.zip", linuxArm);
  await addFile(release, "d-windows-arm64.zip", { platform: "windows", arch: "arm64" });
  await addFile(release, "aa-linux-bundle.zip", undefined, [bundlePlan], "c-linux-arm64.zip");
  await addFile(release, "e-linux-bundle.zip", linuxArm, [bundlePlan], "c-linux-arm64.zip");
  await addFile(release, "f-windows-bundle.zip", undefined, [bundlePlan], "d-windows-arm64.zip");
  await addFile(await createRelease(desktop, "1.9"), "old.zip");
  await addFile(await createRelease(desktop, "2.0", { channel: "beta" }), "beta.zip");
  await createRelease(desktop, "3.0");
});

describe("rule-12: public update", () => {
  it("returns the newest published stable metadata for absent and ineligible keys", async () => {
    const lapsed = "2000-01-01T00:00:00.000Z";
    const expired = await license(paidPlan, lapsed);
    const disabled = await license(bundlePlan, null, lapsed);
    const ungranted = await license(otherPlan);
    const anonymous = await api(null, "POST", updatePath(desktop));
    expect(anonymous.status).toBe(200);
    expect(anonymous.body).toEqual(metadata);
    for (const key of ["", "unknown", "É".repeat(200), expired.key, disabled.key, ungranted.key]) {
      const result = await api(null, "POST", updatePath(desktop), { key, ...linuxArm });
      expect(result.status).toBe(200);
      expect(result.body).toEqual(metadata);
    }
  });

  it("signs the selected asset for the paid license for one hour and streams that file", async () => {
    const paid = await license(paidPlan, "2099-01-01T00:00:00.000Z");
    const before = Math.floor(Date.now() / 1000);
    const response = await api(null, "POST", updatePath(desktop), { key: paid.key, ...linuxArm });
    expect(response.status).toBe(200);
    const link = response.body.download_link as string;
    expect(response.body).toEqual({ ...metadata, download_link: expect.any(String) });
    const url = new URL(link);
    expect(url.origin).toBe(origin);
    const now = Math.floor(Date.now() / 1000);
    const verdict = await verifyDownload(
      env.DOWNLOAD_HMAC_KEY,
      url.pathname.split("/")[2] ?? "",
      now,
    );
    expect(verdict).toMatchObject({
      ok: true,
      claim: { assetId: desktopAsset, licenseId: paid.id },
    });
    if (!verdict.ok) throw new Error("The update returned an invalid link");
    expect(url.searchParams.get("expires")).toBe(String(verdict.claim.expiresAt));
    expect(verdict.claim.expiresAt).toBeGreaterThanOrEqual(before + 3600);
    expect(verdict.claim.expiresAt).toBeLessThanOrEqual(now + 3600);
    expect(await fileAt(link)).toBe("c-linux-arm64.zip");

    await env.DB.prepare("UPDATE licenses SET disabled_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), paid.id)
      .run();
    const revoked = await SELF.fetch(link);
    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toEqual({
      error: { code: "forbidden", message: "This download link is not valid" },
    });
  });

  it("prefers matching tags, preserves generic assets, and serves a lapsed lifetime bundle its replacement", async () => {
    const perpetual = await license(paidPlan);
    const bundle = await license(bundlePlan, "2000-01-01T00:00:00.000Z");
    const cases: Array<[string, { platform?: string; arch?: string }, string]> = [
      [perpetual.key, {}, "a-universal.zip"],
      [perpetual.key, { arch: "arm64" }, "a-universal.zip"],
      [perpetual.key, { platform: "linux", arch: "x64" }, "b-linux.zip"],
      [perpetual.key, { platform: "windows", arch: "arm64" }, "d-windows-arm64.zip"],
      [perpetual.key, { platform: "Linux", arch: "arm64" }, "a-universal.zip"],
      [bundle.key, linuxArm, "e-linux-bundle.zip"],
      [bundle.key, { platform: "windows", arch: "arm64" }, "f-windows-bundle.zip"],
    ];
    for (const [key, target, filename] of cases) {
      const { status, body } = await api(null, "POST", updatePath(desktop), { key, ...target });
      expect(status).toBe(200);
      expect(body).toEqual({ ...metadata, download_link: expect.any(String) });
      expect(await fileAt(body.download_link)).toBe(filename);
    }
  });

  it("reports current metadata even when the matching file is only on an older release", async () => {
    const paid = await license(otherPlan);
    await addFile(await createRelease(legacy, "1.0"), "old-portable.zip");
    const latest = await createRelease(legacy, "2.0", { notes: "Linux build" });
    await addFile(latest, "linux.zip", linuxArm);
    await addFile(latest, "extra.zip", { platform: "windows", arch: "x64" }, [otherPlan]);
    const res = await api(null, "POST", updatePath(legacy), {
      key: paid.key,
      platform: "windows",
      arch: "x64",
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ version: "2.0", notes: "Linux build", download_link: null });
  });

  it("gives each plan the build that names itself, and never a plan-only extra", async () => {
    const version = await createRelease(desktop, "1.11");
    await addFile(version, "a-paid-extra.zip", undefined, [paidPlan]);
    await addFile(version, "paid.zip", undefined, [paidPlan], "paid.zip");
    await addFile(version, "b-bundle-extra.zip", undefined, [bundlePlan]);
    const files = [];
    for (const plan of [paidPlan, bundlePlan]) {
      const { key } = await license(plan, "2099-01-01T00:00:00.000Z");
      const { body } = await api(null, "POST", updatePath(desktop), { key });
      files.push([body.version, body.download_link && (await fileAt(body.download_link))]);
    }
    expect(files).toEqual([
      ["1.11", "paid.zip"],
      ["1.11", null],
    ]);
    await api(seller.admin, "POST", `/v1/releases/${version}/yank`);
  });

  it("ignores a yanked version even when the seller's edge cache still has it", async () => {
    const latest = await createRelease(desktop, "2.1");
    await addFile(latest, "yanked.zip");
    const paid = await license(paidPlan);
    const update = await api(null, "POST", updatePath(desktop), { key: paid.key });
    expect(update.body.version).toBe("2.1");
    const sellerLatest = `/v1/products/${desktop}/releases/latest`;
    expect((await api(seller.read, "GET", sellerLatest)).body.release.version).toBe("2.1");

    // A yank handled by another data center leaves this data center's cached result intact.
    await env.DB.prepare("UPDATE releases SET yanked_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), latest)
      .run();

    expect((await api(seller.read, "GET", sellerLatest)).body.release.version).toBe("2.1");
    expect((await api(null, "POST", updatePath(desktop))).body).toEqual(metadata);
    const denied = await SELF.fetch(update.body.download_link);
    expect(denied.status).toBe(403);
    await denied.arrayBuffer();
    expect((await api(null, "POST", updatePath(desktop), { key: paid.key })).body.version).toBe(
      "1.10",
    );
  });
});

describe("public update API", () => {
  it("publishes an unauthenticated operation and calls it through the generated SDK without credentials", async () => {
    const spec = await api(null, "GET", "/openapi.json");
    expect(spec.body.paths["/v1/products/{product_id}/update"].post).toMatchObject({
      operationId: "releases.checkUpdate",
      security: [],
      "x-scope": "public",
    });
    const paid = await license(paidPlan);
    const client = createClient({
      baseUrl: origin,
      fetch: (url, init) => {
        const request = new Request(url, init);
        expect(request.method).toBe("POST");
        expect(request.headers.get("authorization")).toBeNull();
        expect(new URL(url).search).toBe("");
        request.headers.set("CF-Connecting-IP", clientIp());
        return SELF.fetch(request);
      },
    });
    const activated = await client.call("licenses.activateMachine", {
      product_id: desktop,
      key: paid.key,
      fingerprint: "synthetic-linux-device",
    });
    expect(activated).toEqual({ instance_id: expect.any(String), kind: "machine", created: true });
    const result = await client.call("releases.checkUpdate", {
      product_id: desktop,
      key: paid.key,
      ...linuxArm,
    });
    expect(result).toEqual({ ...metadata, download_link: expect.any(String) });
    expect(await fileAt(result.download_link ?? "")).toBe("c-linux-arm64.zip");
  });

  it("returns empty metadata for unknown products and catalogs with no release", async () => {
    const otherSeller = await seedSeller("Synthetic second seller");
    const other = await seedCatalog(otherSeller);
    const key = (await license(paidPlan)).key;
    for (const productId of ["prd_unknown", other.product.id]) {
      const res = await api(null, "POST", updatePath(productId), { key });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(empty);
    }
  });

  it("validates JSON and field boundaries before looking up a product", async () => {
    const boundary = await api(null, "POST", updatePath("x".repeat(80)), {
      key: "k".repeat(200),
      platform: "p".repeat(80),
      arch: "a".repeat(80),
    });
    expect(boundary.status).toBe(200);
    expect(boundary.body).toEqual(empty);
    const cases: Array<[string, unknown, string]> = [
      [desktop, "{", "invalid_json"],
      [desktop, "null", "invalid_input"],
      [desktop, { key: "k".repeat(201) }, "invalid_input"],
      [desktop, { platform: null }, "invalid_input"],
      [desktop, { arch: "a".repeat(81) }, "invalid_input"],
      ["x".repeat(81), {}, "invalid_input"],
    ];
    for (const [id, payload, code] of cases) {
      const res = await api(null, "POST", updatePath(id), payload);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(code);
    }
  });

  it("shares the anonymous IP and normalized key buckets with public licensing", async () => {
    const ip = { "CF-Connecting-IP": "203.0.113.89" };
    const anonymous = await Promise.all(
      Array.from({ length: 120 }, () => api(null, "POST", updatePath("prd_unknown"), {}, ip)),
    );
    expect(anonymous.map((res) => res.status)).toEqual(Array(120).fill(200));
    const validate = `/v1/products/${desktop}/licenses/validate`;
    const limitedIp = await api(null, "POST", validate, { key: "other" }, ip);
    expect(limitedIp.status).toBe(429);
    expect(limitedIp.body.error.code).toBe("rate_limited");

    const sameKey = "synthetic-unknown-for-update-limit";
    const keyed = await Promise.all(
      Array.from({ length: 60 }, () =>
        api(null, "POST", updatePath("prd_unknown"), { key: sameKey }),
      ),
    );
    expect(keyed.map((res) => res.status)).toEqual(Array(60).fill(200));
    const limitedKey = await api(null, "POST", validate, { key: ` ${sameKey.toUpperCase()} ` });
    expect(limitedKey.status).toBe(429);
    expect(limitedKey.body.error.code).toBe("rate_limited");
    const limitedUpdate = await api(null, "POST", updatePath(desktop), { key: sameKey });
    expect(limitedUpdate.status).toBe(429);
    expect(limitedUpdate.body.error.code).toBe("rate_limited");
  });
});
