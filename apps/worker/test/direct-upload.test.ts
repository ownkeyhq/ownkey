import { env } from "cloudflare:test";
import { sweepStorageReservations } from "@ownkey/core";
import { expect, it } from "vitest";
import { reserveStorage } from "../../../packages/core/src/releases/quota";
import { backgroundContext } from "../src/background";
import { api, callTool, seedCatalog, seedSeller, upload } from "./helpers";

const contents = "fixture file";
const sha256 = "bd5105fea71b97f08de59633869f764339a325a2e67f69b978a6023aadbc9704";

async function setup() {
  const seller = await seedSeller();
  await env.DB.prepare("UPDATE sellers SET plan = 'start' WHERE id = ?")
    .bind(seller.sellerId)
    .run();
  const { product } = await seedCatalog(seller);
  const { body } = await api(seller.admin, "POST", "/v1/releases", {
    product: product.id,
    version: "1.0.0",
    channel: "beta",
  });
  const release = body.id as string;
  const path = `/v1/releases/${release}`;
  const prepare = (input: object = {}) =>
    api(seller.admin, "POST", `${path}/prepare-upload`, {
      request_id: crypto.randomUUID(),
      filename: "file.zip",
      size: contents.length,
      sha256,
      ...input,
    });
  const confirm = (asset: string) => api(seller.admin, "POST", `${path}/confirm-upload`, { asset });
  const publish = (assets: string[]) => api(seller.admin, "POST", `${path}/publish`, { assets });
  const latest = () => api(seller.read, "GET", `/v1/products/${product.id}/releases/latest`);
  return { seller, release, path, prepare, confirm, publish, latest };
}

function objectKey(url: string): string {
  return new URL(url).pathname.slice("/fixture/".length);
}

it("reserves one object for a repeated request and publishes only after all expected files pass", async () => {
  const { prepare, confirm, publish, latest, seller, path } = await setup();
  const request_id = crypto.randomUUID();
  const [one, two] = await Promise.all([
    prepare({ request_id, sha256 }),
    prepare({ request_id, sha256 }),
  ]);
  expect([one.status, two.status]).toEqual([200, 200]);
  const { asset_id: asset, transfer } = one.body;
  expect(two.body.asset_id).toBe(asset);
  const signed = new URL(transfer.url);
  expect(signed.searchParams.get("X-Amz-Expires")).toBe("1800");
  const expiry = await env.DB.prepare("SELECT expires_at FROM storage_reservations WHERE id = ?")
    .bind(asset)
    .first<string>("expires_at");
  expect(Date.parse(expiry ?? "") - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
  expect(signed.searchParams.get("X-Amz-SignedHeaders")).toBe(
    "content-length;content-type;host;if-none-match",
  );
  const key = objectKey(transfer.url);
  expect(objectKey(two.body.transfer.url) === key).toBe(true);
  expect(one.headers.get("Cache-Control")).toBe("no-store");
  const usage = await api(seller.read, "GET", "/v1/storage/usage");
  expect(usage.body.reserved_bytes).toBe(contents.length);

  expect((await publish([asset])).status).toBe(409);
  expect((await api(seller.admin, "PUT", `${path}/channel`, { channel: "stable" })).status).toBe(
    409,
  );
  expect((await confirm(asset)).body.error.code).toBe("upload_incomplete");
  await env.FILES.put(key, contents);
  expect((await prepare({ request_id, sha256 })).body).toEqual({ asset_id: asset, transfer: null });
  const [confirmed, replay] = await Promise.all([confirm(asset), confirm(asset)]);
  expect([confirmed.status, replay.status]).toEqual([200, 200]);
  expect(confirmed.body).toMatchObject({ id: asset, sha256, size: contents.length });
  expect((await prepare({ request_id, sha256 })).body).toEqual({ asset_id: asset, transfer: null });
  expect((await latest()).body.release).toBeNull();
  expect((await publish([asset, "ast_missing"])).status).toBe(409);
  const discardedRequest = crypto.randomUUID();
  const discarded = await prepare({ request_id: discardedRequest, filename: "discarded.zip" });
  expect(discarded.status).toBe(200);
  expect((await publish([asset])).body.channel).toBe("stable");
  expect(
    (await api(seller.admin, "POST", `${path}/cancel-upload`, { request_id: discardedRequest }))
      .status,
  ).toBe(200);
  expect((await latest()).body.asset.sha256).toBe(sha256);
  const finalUsage = await api(seller.read, "GET", "/v1/storage/usage");
  expect(finalUsage.body).toMatchObject({ committed_bytes: contents.length, reserved_bytes: 0 });
});

it("rejects other owners, wrong length, wrong SHA-256 and conflicting registrations", async () => {
  const { prepare, confirm, path, latest } = await setup();
  const transfers = await Promise.all([
    prepare(),
    prepare({ sha256: "218db6e2a25aaad98bc1ead3312431d938566c57e2b656afa9c021875c66269f" }),
    prepare({ filename: "bad.zip", sha256 }),
  ]);
  for (const { status } of transfers) expect(status).toBe(200);
  const [one, two, bad] = transfers.map(({ body }) => body);
  const stranger = await seedSeller();
  expect(
    (await api(stranger.admin, "POST", `${path}/confirm-upload`, { asset: one.asset_id })).status,
  ).toBe(404);

  await env.FILES.put(objectKey(bad.transfer.url), "too short");
  expect((await confirm(bad.asset_id)).body.error.code).toBe("invalid_upload");
  expect((await env.FILES.head(objectKey(bad.transfer.url)))?.size).toBe(0);
  const wrongDigest = await prepare({ filename: "wrong-digest.zip" });
  await env.FILES.put(objectKey(wrongDigest.body.transfer.url), "changed file");
  expect((await confirm(wrongDigest.body.asset_id)).body.error.message).toContain("SHA-256");
  expect((await latest()).body.release).toBeNull();

  await env.FILES.put(objectKey(one.transfer.url), contents);
  await env.FILES.put(objectKey(two.transfer.url), "changed file");
  const results = await Promise.all([confirm(one.asset_id), confirm(two.asset_id)]);
  expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
  const winner = results.find(({ status }) => status === 200)?.body;
  expect([one.asset_id, two.asset_id]).toContain(winner.id);
  expect((await confirm(winner.id)).body).toEqual(winner);
});

it("keeps pending uploads registered during pause and fences them before reclaiming quota", async () => {
  const { prepare, confirm, seller } = await setup();
  const { body } = await prepare();
  const key = objectKey(body.transfer.url);
  const prefix = "_ops/release-file-writes";
  const writer = `${prefix}/active/${key}`;
  await env.FILES.put(key, contents);
  await env.FILES.put(`${prefix}/paused`, "");
  expect((await prepare({ filename: "other.zip" })).body.error.code).toBe("release_uploads_paused");
  expect((await confirm(body.asset_id)).body.error.code).toBe("release_uploads_paused");
  expect((await env.FILES.head(writer)) !== null).toBe(true);
  expect((await api(seller.read, "GET", "/v1/storage/usage")).body.reserved_bytes).toBe(
    contents.length,
  );

  await env.DB.prepare("UPDATE storage_reservations SET expires_at = '2000-01-01' WHERE id = ?")
    .bind(body.asset_id)
    .run();
  await sweepStorageReservations(env.DB, env.FILES);
  expect(await env.FILES.head(writer)).toBeNull();
  expect((await env.FILES.head(key))?.size).toBe(0);
  expect(await env.FILES.put(key, contents, { onlyIf: { etagDoesNotMatch: "*" } })).toBeNull();
  expect((await api(seller.read, "GET", "/v1/storage/usage")).body.reserved_bytes).toBe(0);
  await env.FILES.delete(`${prefix}/paused`);
  expect((await confirm(body.asset_id)).status).toBe(409);
});

it("uses MCP metadata for a 5 GB grant and rejects an over-limit request", async () => {
  const { release, prepare, seller } = await setup();
  const result = await callTool(seller.admin, "releases_prepareUpload", {
    release,
    filename: "large.zip",
    request_id: crypto.randomUUID(),
    size: 5_000_000_000,
    sha256,
  });
  expect(result.isError).toBe(false);
  expect(typeof result.data.asset_id).toBe("string");
  expect((await prepare({ size: 5_000_000_001 })).status).toBe(400);
  expect((await api(seller.read, "GET", "/v1/storage/usage")).body.reserved_bytes).toBe(
    5_000_000_000,
  );
});

it("issues only five concurrent 5 GB grants on the Start plan", async () => {
  const { prepare, seller } = await setup();
  const requests = Array.from({ length: 6 }, (_, index) =>
    prepare({ filename: `file-${index}.zip`, size: 5_000_000_000 }),
  );
  const statuses = (await Promise.all(requests)).map(({ status }) => status).sort();
  expect(statuses).toEqual([200, 200, 200, 200, 200, 409]);
  const usage = await api(seller.read, "GET", "/v1/storage/usage");
  expect(usage.body.reserved_bytes).toBe(25_000_000_000);
});

it("cancels an owned grant during pause without changing a confirmed file", async () => {
  const { prepare, confirm, seller, path } = await setup();
  const request_id = crypto.randomUUID();
  const stored = await prepare({ request_id, filename: "stored.zip" });
  const storedKey = objectKey(stored.body.transfer.url);
  await env.FILES.put(storedKey, contents);
  expect((await confirm(stored.body.asset_id)).status).toBe(200);

  const abandonedId = crypto.randomUUID();
  const abandoned = await prepare({ request_id: abandonedId });
  const abandonedKey = objectKey(abandoned.body.transfer.url);
  await env.FILES.put(abandonedKey, contents);
  await env.FILES.put("_ops/release-file-writes/paused", "");
  const cancel = (request_id: string) =>
    api(seller.admin, "POST", `${path}/cancel-upload`, { request_id });
  expect((await cancel(abandonedId)).status).toBe(200);
  expect((await cancel(abandonedId)).status).toBe(200);
  expect((await cancel(request_id)).status).toBe(200);
  expect((await env.FILES.head(storedKey))?.size).toBe(contents.length);
  expect((await env.FILES.head(abandonedKey))?.size).toBe(0);
  expect(
    await env.FILES.put(abandonedKey, contents, { onlyIf: { etagDoesNotMatch: "*" } }),
  ).toBeNull();
  expect((await api(seller.read, "GET", "/v1/storage/usage")).body.reserved_bytes).toBe(0);
  await env.FILES.delete("_ops/release-file-writes/paused");
});

it("retries a reservation whose ambiguous admission was fenced", async () => {
  const { prepare, confirm } = await setup();
  const request_id = crypto.randomUUID();
  const first = await prepare({ request_id });
  expect(first.status).toBe(200);
  const fenced = objectKey(first.body.transfer.url);
  await env.FILES.put(fenced, "");

  const retry = await prepare({ request_id });
  expect(retry.status).toBe(200);
  expect(retry.body.asset_id).toBe(first.body.asset_id);
  const available = objectKey(retry.body.transfer.url);
  expect(available !== fenced).toBe(true);
  expect(await env.FILES.put(fenced, contents, { onlyIf: { etagDoesNotMatch: "*" } })).toBeNull();
  await env.FILES.put(available, contents);
  expect((await confirm(retry.body.asset_id)).body.sha256).toBe(sha256);
});

it.each(["active", "yanked"])("fences a retired transfer (%s release)", async (state) => {
  const { prepare, confirm, publish, seller, path } = await setup();
  const request_id = crypto.randomUUID();
  const { body } = await prepare({ request_id });
  const key = objectKey(body.transfer.url);
  await env.FILES.put(key, contents);
  expect((await confirm(body.asset_id)).status).toBe(200);
  const published = await publish([body.asset_id]);
  expect(published.status).toBe(200);
  if (state === "active") {
    const newer = await api(seller.admin, "POST", "/v1/releases", {
      product: published.body.product_id,
      version: "2.0.0",
    });
    const response = await upload(
      seller.admin,
      newer.body.id,
      "file.zip",
      new TextEncoder().encode("replacement"),
    );
    expect(response.status).toBe(200);
  } else {
    expect((await api(seller.admin, "POST", `${path}/yank`)).status).toBe(200);
  }
  const removal = await api(seller.admin, "POST", `${path}/remove-asset`, {
    asset: body.asset_id,
    confirm: true,
  });
  expect(removal.status).toBe(200);
  expect(await env.FILES.head(key)).toMatchObject({ size: 0, customMetadata: { retired: "true" } });
  expect(await env.FILES.put(key, contents, { onlyIf: { etagDoesNotMatch: "*" } })).toBeNull();
  expect((await prepare({ request_id })).status).toBe(409);
  const ctx = backgroundContext(env, seller.sellerId, () => {});
  await expect(
    reserveStorage(
      ctx,
      [
        {
          id: body.asset_id,
          productId: published.body.product_id,
          r2Key: "synthetic/retired/upload.zip",
          size: contents.length,
        },
      ],
      "{}",
    ),
  ).rejects.toMatchObject({ status: 409 });
  const next = await prepare();
  expect(next.status).toBe(200);
  expect(objectKey(next.body.transfer.url)).not.toBe(key);
});
