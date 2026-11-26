import { env } from "cloudflare:test";
import { sweepStorageReservations } from "@ownkey/core";
import { expect, it } from "vitest";
import {
  commitStorage,
  reserveStorage,
  storageUsage,
} from "../../../packages/core/src/releases/quota";
import { backgroundContext } from "../src/background";
import { explore } from "./explore";
import { api, callTool, seedCatalog, seedSeller, upload } from "./helpers";

const trialEnd = "2999-01-01T00:00:00.000Z";

async function fixture() {
  const seller = await seedSeller();
  await env.DB.prepare("UPDATE sellers SET trial_ends_at = ? WHERE id = ?")
    .bind(trialEnd, seller.sellerId)
    .run();
  const { product } = await seedCatalog(seller);
  const release = await api(seller.admin, "POST", "/v1/releases", {
    product: product.id,
    version: "1.0.0",
    channel: "beta",
  });
  expect(release.status).toBe(200);
  return { seller, product, releaseId: release.body.id as string };
}

it("shares the budget across simultaneous uploads and reports pre-migration yanked bytes to their owner", async () => {
  const { seller, product, releaseId } = await fixture();
  const baseline = 4_999_999_995;
  await env.DB.batch([
    env.DB.prepare("UPDATE releases SET yanked_at = ? WHERE id = ?").bind(trialEnd, releaseId),
    env.DB.prepare(
      "INSERT INTO release_assets (id, seller_id, release_id, filename, r2_key, sha256, size) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(
      "ast_fixture_old",
      seller.sellerId,
      releaseId,
      "old.zip",
      "fixture/old.zip",
      "synthetic",
      baseline,
    ),
  ]);
  const body = new TextEncoder().encode("12345");
  const results = await Promise.all(
    ["a.zip", "b.zip"].map((name) => upload(seller.admin, releaseId, name, body)),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(results.find((r) => r.status === 409)?.body.error.code).toBe("storage_quota_exceeded");
  expect((await env.FILES.list({ prefix: `${seller.sellerId}/` })).objects).toHaveLength(1);

  const usage = {
    tier: "trial",
    committed_bytes: 5_000_000_000,
    reserved_bytes: 0,
    storage_limit_bytes: 5_000_000_000,
    file_limit_bytes: 1_000_000_000,
    available_bytes: 0,
    products: [{ product_id: product.id, committed_bytes: 5_000_000_000, reserved_bytes: 0 }],
  };
  const mcp = await callTool(seller.read, "releases_storageUsage", {});
  expect(mcp.data).toEqual(usage);
  expect(await api(seller.read, "GET", "/v1/storage/usage")).toMatchObject({
    status: 200,
    body: usage,
  });
  const other = await seedSeller();
  expect((await api(other.read, "GET", "/v1/storage/usage")).body).toMatchObject({
    tier: "operator_managed",
    committed_bytes: 0,
    reserved_bytes: 0,
    available_bytes: null,
    products: [],
  });
  expect((await api(null, "GET", "/v1/storage/usage")).status).toBe(401);
});

it.each([
  ["start", 25_000_000_000],
  ["indie", 50_000_000_000],
  ["grow", 100_000_000_000],
  ["studio", 150_000_000_000],
  ["pro", 250_000_000_000],
  ["business", 400_000_000_000],
  ["scale", 600_000_000_000],
  ["scale_100k", 1_000_000_000_000],
])("reports the %s storage tier from the seller record", async (plan, limit) => {
  const seller = await seedSeller();
  await env.DB.prepare("UPDATE sellers SET plan = ?, trial_ends_at = ? WHERE id = ?")
    .bind(plan, "2000-01-01T00:00:00.000Z", seller.sellerId)
    .run();
  expect((await api(seller.read, "GET", "/v1/storage/usage")).body).toMatchObject({
    tier: plan,
    storage_limit_bytes: limit,
    file_limit_bytes: 5_000_000_000,
    available_bytes: limit,
  });
});

it("refuses new writes after trial expiry and keeps existing assets accessible", async () => {
  const { seller, releaseId } = await fixture();
  const body = new Uint8Array([7]);
  const first = await upload(seller.admin, releaseId, "old.zip", body);
  expect(first.status).toBe(200);
  await env.DB.prepare("UPDATE sellers SET trial_ends_at = ? WHERE id = ?")
    .bind("2000-01-01T00:00:00.000Z", seller.sellerId)
    .run();

  expect(await upload(seller.admin, releaseId, "new.zip", body)).toMatchObject({
    status: 403,
    body: { error: { code: "storage_inactive" } },
  });
  const usage = await api(seller.read, "GET", "/v1/storage/usage");
  expect(usage.body).toMatchObject({ tier: "inactive", committed_bytes: 1, available_bytes: 0 });
  const link = await api(seller.admin, "POST", `/v1/assets/${first.body.id}/download-link`, {});
  expect(link.status).toBe(200);
});

it("sweeps an expired attempt concurrently with adoption and prevents a late create at the old key", async () => {
  const { seller, product, releaseId } = await fixture();
  const staleKey = `${seller.sellerId}/assets/ast_fixture_expired/retry.zip`;
  const legacyKey = `${seller.sellerId}/${product.id}/1.0.0/retry.zip`;
  await env.DB.prepare(
    "INSERT INTO storage_reservations (id, seller_id, product_id, r2_key, size, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(
      "ast_fixture_expired",
      seller.sellerId,
      product.id,
      staleKey,
      5,
      "2000-01-01T00:00:00.000Z",
    )
    .run();
  await env.FILES.put(staleKey, "abandoned");
  await env.FILES.put(legacyKey, "retry");
  const before = await api(seller.read, "GET", "/v1/storage/usage");
  expect(before.body).toMatchObject({ reserved_bytes: 5, committed_bytes: 0 });

  const [retry] = await Promise.all([
    upload(seller.admin, releaseId, "retry.zip", new TextEncoder().encode("retry")),
    sweepStorageReservations(env.DB, env.FILES),
    sweepStorageReservations(env.DB, env.FILES),
  ]);
  expect(retry.status).toBe(200);
  expect(await (await env.FILES.get(legacyKey))?.text()).toBe("retry");
  expect((await env.FILES.head(staleKey))?.size).toBe(0);
  expect(
    await env.FILES.put(staleKey, "late", {
      onlyIf: new Headers({ "If-None-Match": "*" }),
    }),
  ).toBeNull();
  const after = await api(seller.read, "GET", "/v1/storage/usage");
  expect(after.body).toMatchObject({ reserved_bytes: 0, committed_bytes: 5 });
});

it("keeps publication and expiry cleanup exclusive through retried storage steps", async () => {
  const { seller, product, releaseId } = await fixture();
  const ctx = backgroundContext(env, seller.sellerId, () => {});
  const id = "ast_fixture_model";
  const r2Key = `${seller.sellerId}/assets/${id}/test.zip`;
  const reservation = { id, productId: product.id, r2Key, size: 4 };
  const asset = {
    releaseId,
    filename: "test.zip",
    legacyKey: null,
    sha256: "synthetic",
    planIds: null,
    replaces: null,
  };
  const verdict = await explore(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM release_assets WHERE id = ?").bind(id),
      env.DB.prepare("DELETE FROM storage_reservations WHERE id = ?").bind(id),
    ]);
    await env.FILES.delete(r2Key);
    await reserveStorage(ctx, [reservation]);
    let expired = false;
    let swept = false;
    let stored: string | null = null;
    let committed = 0;
    let reserved = 4;
    const observe = async () => {
      const usage = await storageUsage(ctx);
      committed = usage.committed_bytes;
      reserved = usage.reserved_bytes;
      stored = (await (await env.FILES.get(r2Key))?.text()) ?? null;
    };
    return {
      steps: {
        write: async () => {
          await env.FILES.put(r2Key, "file", { onlyIf: new Headers({ "If-None-Match": "*" }) });
          await observe();
        },
        expire: async () => {
          await env.DB.prepare("UPDATE storage_reservations SET expires_at = ? WHERE id = ?")
            .bind("2000-01-01T00:00:00.000Z", id)
            .run();
          expired = true;
          await observe();
        },
        reconcile: async () => {
          await sweepStorageReservations(env.DB, env.FILES);
          swept ||= expired && committed === 0;
          await observe();
        },
        publish: async () => {
          if (stored === "file") {
            const published = await commitStorage(ctx, id, asset);
            if (expired && published) throw new Error("Published an expired attempt");
          }
          await observe();
        },
      },
      checks: {
        "bytes are retained for each published file": () => committed === 0 || stored === "file",
        "the payload is charged once while stored": () =>
          stored !== "file" || committed + reserved === 4,
        "cleanup releases quota and fences subsequent writes": () =>
          !swept || (reserved === 0 && stored === ""),
      },
      fingerprint: () => JSON.stringify([expired, swept, stored, committed, reserved]),
    };
  }, 5);
  if (!verdict.ok) throw new Error(JSON.stringify(verdict));
});

it("keeps operator writes available and refuses unmetered hosted writes before the migration", async () => {
  const hosted = await fixture();
  const operator = await fixture();
  await env.DB.prepare("UPDATE sellers SET trial_ends_at = NULL WHERE id = ?")
    .bind(operator.seller.sellerId)
    .run();
  const migration = env.TEST_MIGRATIONS.find(({ name }) => name.startsWith("0023_"));
  if (!migration) throw new Error("Storage migration is missing");
  await env.DB.batch([
    env.DB.prepare("DROP TABLE storage_reservations"),
    env.DB.prepare("DROP INDEX release_assets_seller_idx"),
  ]);
  try {
    const content = new Uint8Array([1]);
    expect(
      await upload(operator.seller.admin, operator.releaseId, "old.zip", content),
    ).toMatchObject({ status: 200, body: { size: 1 } });
    expect(
      await upload(hosted.seller.admin, hosted.releaseId, "hosted.zip", content),
    ).toMatchObject({ status: 503, body: { error: { code: "storage_unavailable" } } });
    expect(await api(hosted.seller.read, "GET", "/v1/storage/usage")).toMatchObject({
      status: 503,
      body: { error: { code: "storage_unavailable" } },
    });
    await expect(sweepStorageReservations(env.DB, env.FILES)).resolves.toBeUndefined();
  } finally {
    await env.DB.batch(migration.queries.map((query) => env.DB.prepare(query)));
  }
  const usage = await api(operator.seller.read, "GET", "/v1/storage/usage");
  expect(usage.body).toMatchObject({
    committed_bytes: 1,
    reserved_bytes: 0,
    tier: "operator_managed",
  });
});
