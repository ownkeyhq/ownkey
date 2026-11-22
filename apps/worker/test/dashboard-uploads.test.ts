import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, clientIp, type Seller, seedCatalog, seedSeller, upload } from "./helpers";

const assetPath = "/app/uploads/releases.addAsset";
const file = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
const binaryHeaders = {
  "Content-Type": "application/octet-stream",
  "Content-Length": String(file.length),
};

let seller: Seller;
let catalog: Awaited<ReturnType<typeof seedCatalog>>;
let releaseId: string;
let ownerCookie: string;

async function sellerSession(role: "owner" | "support") {
  const user = await seedDashboardUser(role);
  await env.DB.prepare("UPDATE seller_users SET seller_id = ? WHERE id = ?")
    .bind(seller.sellerId, user.membershipId)
    .run();
  return signIn({ ...user, sellerId: seller.sellerId });
}

async function createRelease(admin: string, product: string) {
  const response = await api(admin, "POST", "/v1/releases", { product, version: "1.0.0" });
  expect(response.status).toBe(200);
  return response.body.id as string;
}

beforeAll(async () => {
  seller = await seedSeller();
  catalog = await seedCatalog(seller);
  releaseId = await createRelease(seller.admin, catalog.product.id);
  ownerCookie = await sellerSession("owner");
});

function assetUpload(
  input: ConstructorParameters<typeof URLSearchParams>[0],
  cookie = ownerCookie,
  headers: Record<string, string> = binaryHeaders,
) {
  return dashboard(`${assetPath}?${new URLSearchParams(input)}`, {
    cookie,
    headers,
    body: new Blob([file]).stream(),
  });
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ error: { code } });
}

async function readReleases() {
  const response = await api(seller.read, "GET", `/v1/releases?product=${catalog.product.id}`);
  expect(response.status).toBe(200);
  return response.body.releases;
}

describe("dashboard upload route", () => {
  it("requires a session before looking up the operation", async () => {
    for (const path of [assetPath, "/app/uploads/releases.create"]) {
      await expectError(await dashboard(path), 401, "signed_out");
    }
  });

  it("requires the app host and an exact Origin header", async () => {
    const wrongHost = await dashboard(assetPath, { cookie: ownerCookie, host: env.API_ORIGIN });
    const wrongOrigin = await dashboard(assetPath, {
      cookie: ownerCookie,
      headers: { Origin: "https://foreign.example.test" },
    });
    const missingOrigin = await SELF.fetch(`${env.APP_ORIGIN}${assetPath}`, {
      method: "POST",
      headers: { Cookie: ownerCookie, "CF-Connecting-IP": clientIp() },
    });
    for (const response of [wrongHost, wrongOrigin, missingOrigin]) {
      await expectError(response, 404, "not_found");
    }
  });

  it("refuses support before storing anything in D1 or R2", async () => {
    const support = await sellerSession("support");
    const response = await assetUpload({ release: releaseId, filename: "support.zip" }, support);
    await expectError(response, 403, "forbidden");
    expect(await readReleases()).toEqual([expect.objectContaining({ id: releaseId, assets: [] })]);
    const prefix = `${seller.sellerId}/${catalog.product.id}/1.0.0/`;
    expect((await env.FILES.list({ prefix })).objects).toEqual([]);
  });

  it("refuses an owner upload during the pause without creating an asset", async () => {
    const marker = "_ops/release-file-writes/paused";
    await env.FILES.put(marker, "");
    try {
      await expectError(
        await assetUpload({ release: releaseId, filename: "paused.zip" }),
        503,
        "release_uploads_paused",
      );
      expect(await readReleases()).toEqual([
        expect.objectContaining({ id: releaseId, assets: [] }),
      ]);
      const prefix = `${seller.sellerId}/${catalog.product.id}/1.0.0/`;
      expect((await env.FILES.list({ prefix })).objects).toEqual([]);
    } finally {
      await env.FILES.delete(marker);
    }
  });

  it("dispatches only uploads, and keeps them out of the JSON route", async () => {
    const options = { cookie: ownerCookie };
    await expectError(await dashboard("/app/uploads/releases.create", options), 404, "unknown_op");
    await expectError(await dashboard("/app/ops/releases.addAsset", options), 404, "unknown_op");
  });

  it.each([
    [{ "Content-Type": binaryHeaders["Content-Type"] }, 411, "length_required"],
    [{ ...binaryHeaders, "Content-Length": "100000001" }, 413, "too_large"],
    [{ ...binaryHeaders, "Content-Type": "text/plain" }, 415, "unsupported_media_type"],
    [{ "Content-Length": binaryHeaders["Content-Length"] }, 415, "unsupported_media_type"],
  ] satisfies [Record<string, string>, number, string][])(
    "refuses upload headers %j with %i %s",
    async (headers, status, code) => {
      const response = await assetUpload(
        { release: releaseId, filename: "file.zip" },
        ownerCookie,
        headers,
      );
      await expectError(response, status, code);
    },
  );

  it("stores the owner's upload with its SHA-256 and returns it through REST", async () => {
    const filename = "stored.zip";
    const response = await assetUpload({ release: releaseId, filename }, ownerCookie, {
      ...binaryHeaders,
      "Content-Type": "Application/Octet-Stream; charset=binary",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const digest = await crypto.subtle.digest("SHA-256", file);
    const sha256 = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const asset = { release_id: releaseId, filename, sha256, size: file.length };
    expect(await response.json()).toMatchObject(asset);
    expect(await readReleases()).toMatchObject([{ id: releaseId, assets: [asset] }]);
  });

  it("stores both plan restrictions and the shared filename the upload replaces", async () => {
    const agency = await api(seller.admin, "POST", "/v1/plans", {
      product: catalog.product.id,
      name: "Agency",
      activation_limit: null,
      interval: "year",
    });
    expect(agency.status).toBe(200);
    const replaces = "shared.zip";
    expect((await upload(seller.admin, releaseId, replaces, file)).status).toBe(200);
    const planIds = [String(catalog.plan.id), String(agency.body.id)];
    const query = new URLSearchParams({ release: releaseId, filename: "plan-only.zip", replaces });
    for (const planId of planIds) query.append("plan_ids", planId);
    const response = await assetUpload(query);
    expect(response.status).toBe(200);
    const asset = { filename: "plan-only.zip", plan_ids: planIds.sort(), replaces };
    expect(await response.json()).toMatchObject(asset);
    expect(await readReleases()).toMatchObject([
      { id: releaseId, assets: expect.arrayContaining([expect.objectContaining(asset)]) },
    ]);
  });

  it("refuses a second upload with the same filename", async () => {
    const query = { release: releaseId, filename: "duplicate.zip" };
    expect((await assetUpload(query)).status).toBe(200);
    await expectError(await assetUpload(query), 409, "conflict");
  });

  it("hides another seller's release", async () => {
    const foreign = await seedSeller();
    const { product } = await seedCatalog(foreign);
    const release = await createRelease(foreign.admin, product.id);
    await expectError(await assetUpload({ release, filename: "foreign.zip" }), 404, "not_found");
  });

  it("applies the EDD job's own 10 MiB upload limit", async () => {
    const source = await api(seller.admin, "POST", "/v1/imports/edd/sources", {
      brand: catalog.brand.id,
      slug: "synthetic-edd",
    });
    expect(source.status).toBe(200);
    const job = await api(seller.admin, "POST", "/v1/imports/edd/jobs", { source: source.body.id });
    expect(job.status).toBe(200);
    const response = await dashboard(`/app/uploads/imports.edd.upload?job=${job.body.id}`, {
      cookie: ownerCookie,
      headers: { ...binaryHeaders, "Content-Length": "10485761" },
      body: new Blob([file]).stream(),
    });
    await expectError(response, 413, "too_large");
  });
});
