import { env, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { accountReleases, latestFor } from "../../../packages/core/src/ops/releases";
import { removeReleaseAsset } from "../../../packages/core/src/releases/removal";
import { backgroundContext } from "../src/background";
import { explore } from "./explore";

import { api, callTool, seedCatalog, seedSeller, upload } from "./helpers";

async function fixture() {
  const seller = await seedSeller();
  const { brand, product, plan } = await seedCatalog(seller);
  const addRelease = async (version: string) => {
    const response = await api(seller.admin, "POST", "/v1/releases", {
      product: product.id,
      version,
    });
    expect(response.status).toBe(200);
    return response.body.id as string;
  };
  const old = await addRelease("1.0.0");
  const stable = await addRelease("2.0.0");
  const add = async (releaseId: string, filename: string, bytes: string) => {
    const response = await upload(
      seller.admin,
      releaseId,
      filename,
      new TextEncoder().encode(bytes),
    );
    expect(response.status).toBe(200);
    return response.body.id as string;
  };
  const asset = await add(old, "product.zip", "old build");
  const extra = await add(old, "supplement.txt", "extra");
  const replacement = await add(stable, "product.zip", "new build");
  const remove = (release: string, id: string, confirm = true, key = seller.admin) =>
    api(key, "POST", `/v1/releases/${release}/remove-asset`, { asset: id, confirm });
  const key = async (id: string) =>
    (await env.DB.prepare("SELECT r2_key FROM release_assets WHERE id = ?")
      .bind(id)
      .first<string>("r2_key")) as string;
  const usage = async () =>
    (await api(seller.admin, "GET", "/v1/storage/usage")).body.committed_bytes;
  return {
    seller,
    brand,
    product,
    plan,
    old,
    stable,
    asset,
    extra,
    replacement,
    remove,
    key,
    usage,
    add,
  };
}

it("removes only the confirmed obsolete file and keeps licensed updates and quota correct", async () => {
  const f = await fixture();
  const key = await f.key(f.asset);
  const usage = await f.usage();
  const other = await seedSeller();
  expect((await f.remove(f.old, f.asset, false)).status).toBe(400);
  expect((await f.remove(f.old, f.asset, true, f.seller.read)).status).toBe(403);
  expect((await f.remove(f.old, f.asset, true, other.admin)).status).toBe(404);
  expect((await f.remove(f.stable, f.replacement)).status).toBe(409);
  expect((await f.remove(f.old, f.extra)).status).toBe(409);
  expect(await env.FILES.head(key)).not.toBeNull();

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES ('cus_remove', ?, 'buyer@example.test')",
    ).bind(f.seller.sellerId),
    env.DB.prepare(
      "INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source) VALUES ('lic_remove', ?, 'LZB-REMOVAL', 'LZB-REMOVAL', ?, ?, 'cus_remove', 'manual')",
    ).bind(f.seller.sellerId, f.product.id, f.plan.id),
  ]);
  const before = await api(f.seller.read, "GET", `/v1/releases?product=${f.product.id}`);
  const oldLink = await api(f.seller.admin, "POST", `/v1/assets/${f.asset}/download-link`, {
    license_id: "lic_remove",
  });
  expect(await (await SELF.fetch(oldLink.body.url)).text()).toBe("old build");
  expect((await f.remove(f.old, f.asset)).status).toBe(200);
  expect((await SELF.fetch(oldLink.body.url)).status).toBe(403);
  expect(await env.FILES.head(key)).toBeNull();
  expect(await f.usage()).toBe(usage - "old build".length);
  const staleCache = {
    match: async () => Response.json([before.body.releases[1]]),
    put: async () => {},
  } as unknown as Cache;
  const ctx = backgroundContext(env, f.seller.sellerId, () => {});
  const latest = await latestFor({ ...ctx, cache: staleCache }, f.product.id, f.plan.id);
  expect(latest.asset?.id).toBe(f.replacement);
  const update = await api(null, "POST", `/v1/products/${f.product.id}/update`, {
    key: "LZB-REMOVAL",
  });
  expect(await (await SELF.fetch(update.body.download_link)).text()).toBe("new build");
  const releases = await api(f.seller.read, "GET", `/v1/releases?product=${f.product.id}`);
  expect(releases.body.releases[1]).toMatchObject({
    id: f.old,
    version: "1.0.0",
    assets: [{ id: f.extra }],
  });

  const reupload = await f.add(f.old, "product.zip", "new archive");
  const retry = await callTool(f.seller.admin, "releases_removeAsset", {
    release: f.old,
    asset: f.asset,
    confirm: true,
  });
  expect(retry.data).toEqual({ ok: true });
  expect(await (await env.FILES.get(await f.key(reupload)))?.text()).toBe("new archive");
});

it("removes a yanked release's last file without a newer release and retains the release", async () => {
  const f = await fixture();
  const key = await f.key(f.replacement);
  const usage = await f.usage();
  expect((await f.remove(f.stable, f.replacement)).status).toBe(409);

  const yank = await api(f.seller.admin, "POST", `/v1/releases/${f.stable}/yank`);
  expect(yank.status).toBe(200);
  expect(yank.body.yanked_at).toEqual(expect.any(String));
  const other = await seedSeller();
  expect((await f.remove(f.stable, f.replacement, false)).status).toBe(400);
  expect((await f.remove(f.stable, f.replacement, true, f.seller.read)).status).toBe(403);
  expect((await f.remove(f.stable, f.replacement, true, other.admin)).status).toBe(404);
  expect((await f.remove(f.stable, f.asset)).status).toBe(404);
  expect(await (await env.FILES.get(key))?.text()).toBe("new build");
  expect(await f.usage()).toBe(usage);

  const removal = await f.remove(f.stable, f.replacement);
  expect(removal.status).toBe(200);
  expect(removal.body).toEqual({ ok: true });
  expect((await f.remove(f.stable, f.replacement)).body).toEqual({ ok: true });
  expect(await env.FILES.head(key)).toBeNull();
  expect(await f.usage()).toBe(usage - "new build".length);
  expect(await (await env.FILES.get(await f.key(f.asset)))?.text()).toBe("old build");
  const releases = await api(f.seller.read, "GET", `/v1/releases?product=${f.product.id}`);
  expect(releases.body.releases[0]).toMatchObject({
    id: f.stable,
    version: "2.0.0",
    yanked_at: yank.body.yanked_at,
    assets: [],
  });
});

it("keeps the removal claim and charge when storage fails for a yanked release", async () => {
  const f = await fixture();
  const key = await f.key(f.extra);
  const usage = await f.usage();
  expect((await api(f.seller.admin, "POST", `/v1/releases/${f.old}/yank`)).status).toBe(200);
  const ctx = backgroundContext(env, f.seller.sellerId, () => {});
  const files = {
    delete: async () => {
      throw new Error("Synthetic storage failure");
    },
  } as unknown as R2Bucket;
  await expect(
    removeReleaseAsset({ ...ctx, files }, { id: f.old, productId: f.product.id }, f.extra),
  ).rejects.toMatchObject({ status: 503 });
  expect(await (await env.FILES.get(key))?.text()).toBe("extra");
  expect(await f.key(f.extra)).toBe(key);
  expect(await f.usage()).toBe(usage);
  expect((await f.remove(f.old, f.asset)).status).toBe(409);
  expect((await f.remove(f.old, f.extra)).status).toBe(200);
  expect(await f.key(f.extra)).toBeNull();
  expect(await env.FILES.head(key)).toBeNull();
  expect(await (await env.FILES.get(await f.key(f.asset)))?.text()).toBe("old build");
  expect(await f.usage()).toBe(usage - "extra".length);
});

it("refuses to record a Lemon Squeezy import pointing to a retired file", async () => {
  const f = await fixture();
  await env.DB.prepare(
    "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES ('con_remove', ?, ?, 'lemonsqueezy', 'sandbox', '{}')",
  )
    .bind(f.seller.sellerId, f.brand.id)
    .run();
  expect((await f.remove(f.old, f.asset)).status).toBe(200);
  await expect(
    env.DB.prepare(
      "INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id) VALUES ('ref_remove', ?, 'con_remove', 'lemonsqueezy.file', 'file-retired', ?)",
    )
      .bind(f.seller.sellerId, f.asset)
      .run(),
  ).rejects.toThrow("release file changed during import");
});

it("keeps the historical plan build selected when removing a shared file would change it", async () => {
  const f = await fixture();
  for (const release of [f.old, f.stable]) {
    await f.add(release, "a-supplement.zip", "supplement");
    expect(
      (
        await upload(
          f.seller.admin,
          release,
          "product-plan.zip",
          new TextEncoder().encode("plan archive"),
          [f.plan.id],
          "product.zip",
        )
      ).status,
    ).toBe(200);
  }
  const ctx = backgroundContext(env, f.seller.sellerId, () => {});
  const historical = () => accountReleases(ctx, f.product.id, f.plan.id, "1.0.0");
  expect((await historical())[0]?.asset.filename).toBe("product-plan.zip");
  expect((await f.remove(f.old, f.asset)).status).toBe(409);
  expect((await historical())[0]?.asset.filename).toBe("product-plan.zip");
});

it("refreshes a cached release when a secondary file is retired", async () => {
  const f = await fixture();
  await f.add(f.stable, "supplement.txt", "new supplement");
  const before = await api(f.seller.read, "GET", `/v1/releases?product=${f.product.id}`);
  const cached = before.body.releases.find((row: { id: string }) => row.id === f.old);
  const staleCache = {
    match: async () => Response.json([cached]),
    put: async () => {},
  } as unknown as Cache;
  expect((await f.remove(f.old, f.extra)).status).toBe(200);
  const ctx = backgroundContext(env, f.seller.sellerId, () => {});
  const latest = await latestFor({ ...ctx, cache: staleCache }, f.product.id, f.plan.id);
  expect(latest.asset?.id).toBe(f.replacement);
  expect(latest.release?.assets.some((asset) => asset.id === f.extra)).toBe(false);
});

it("serializes upload admission and removal for the same product", async () => {
  const f = await fixture();
  const ctx = backgroundContext(env, f.seller.sellerId, () => {});
  const request_id = crypto.randomUUID();
  const prepare = () =>
    api(f.seller.admin, "POST", `/v1/releases/${f.old}/prepare-upload`, {
      request_id,
      filename: "new.zip",
      size: 1,
      sha256: "0".repeat(64),
    });
  expect((await prepare()).status).toBe(200);
  expect((await f.remove(f.old, f.asset)).status).toBe(409);
  expect(
    (await api(f.seller.admin, "POST", `/v1/releases/${f.old}/cancel-upload`, { request_id }))
      .status,
  ).toBe(200);
  const files = {
    head: env.FILES.head.bind(env.FILES),
    delete: async (key: string) => {
      expect((await prepare()).status).toBe(409);
      const binary = await upload(f.seller.admin, f.old, "other.zip", new Uint8Array([1]));
      expect(binary.status).toBe(409);
      await env.FILES.delete(key);
    },
  } as unknown as R2Bucket;
  await removeReleaseAsset({ ...ctx, files }, { id: f.old, productId: f.product.id }, f.asset);
  expect((await prepare()).status).toBe(200);
});

it.each([
  ["plan", "UPDATE release_assets SET plan_ids = '[\"pln_unrelated\"]' WHERE id = ?"],
  ["platform", "UPDATE release_assets SET platform = 'linux' WHERE id = ?"],
  ["architecture", "UPDATE release_assets SET arch = 'arm64' WHERE id = ?"],
  ["missing bytes", null],
])("refuses a replacement with uncovered %s", async (_, mutate) => {
  const f = await fixture();
  if (mutate) await env.DB.prepare(mutate).bind(f.replacement).run();
  else await env.FILES.delete(await f.key(f.replacement));
  expect((await f.remove(f.old, f.asset)).status).toBe(409);
  expect(await env.FILES.head(await f.key(f.asset))).not.toBeNull();
});

it.each(["demote", "yank", "compete", "retry"] as const)(
  "preserves quota and coverage when %s interleaves with an R2 failure",
  async (competitor) => {
    const f = await fixture();
    await f.add(f.stable, "supplement.txt", "new supplement");
    const usage = await f.usage();
    const key = await f.key(f.asset);
    const ctx = backgroundContext(env, f.seller.sellerId, () => {});
    const files = {
      head: env.FILES.head.bind(env.FILES),
      delete: async () => {
        if (competitor === "retry") {
          const retry = await f.remove(f.old, f.asset);
          expect(retry.status).toBe(200);
          await f.add(f.old, "product.zip", "copy");
          await env.FILES.delete(key);
          return;
        }
        const res =
          competitor === "compete"
            ? await f.remove(f.old, f.extra)
            : await api(
                f.seller.admin,
                competitor === "yank" ? "POST" : "PUT",
                `/v1/releases/${f.stable}/${competitor === "yank" ? "yank" : "channel"}`,
                { channel: "beta" },
              );
        expect(res.status).toBe(409);
        throw new Error("Synthetic storage failure");
      },
    } as unknown as R2Bucket;
    if (competitor === "retry") {
      await removeReleaseAsset({ ...ctx, files }, { id: f.old, productId: f.product.id }, f.asset);
      expect(await env.FILES.head(key)).toBeNull();
      expect(await f.usage()).toBe(usage - "old build".length + "copy".length);
      return;
    }
    await expect(
      removeReleaseAsset({ ...ctx, files }, { id: f.old, productId: f.product.id }, f.asset),
    ).rejects.toMatchObject({ status: 503 });
    expect(await f.usage()).toBe(usage);
    expect(await env.FILES.head(key)).not.toBeNull();
    expect((await f.remove(f.old, f.asset)).status).toBe(200);
    expect(await f.usage()).toBe(usage - "old build".length);
  },
);

it("fails the catalog comparison when the replacement moves during its storage check", async () => {
  const f = await fixture();
  const ctx = backgroundContext(env, f.seller.sellerId, () => {});
  const files = {
    head: async (key: string) => {
      expect(
        (await api(f.seller.admin, "PUT", `/v1/releases/${f.stable}/channel`, { channel: "beta" }))
          .status,
      ).toBe(200);
      return env.FILES.head(key);
    },
  } as unknown as R2Bucket;
  await expect(
    removeReleaseAsset({ ...ctx, files }, { id: f.old, productId: f.product.id }, f.asset),
  ).rejects.toMatchObject({ status: 409 });
  expect(await env.FILES.head(await f.key(f.asset))).not.toBeNull();
});

it("keeps a usable replacement and charged bytes across bounded removal sequences", async () => {
  const verdict = await explore(async () => {
    const f = await fixture();
    const key = await f.key(f.asset);
    const initialUsage = await f.usage();
    const ctx = backgroundContext(env, f.seller.sellerId, () => {});
    const files = {
      head: env.FILES.head.bind(env.FILES),
      delete: async () => {
        throw new Error("Synthetic storage failure");
      },
    } as unknown as R2Bucket;
    const release = { id: f.old, productId: f.product.id };
    let stored = true;
    let registered = true;
    let covered = true;
    let pending = false;
    let billed = initialUsage;
    let removedWithoutCoverage = false;

    const observe = async () => {
      const wasRegistered = registered;
      const row = await env.DB.prepare("SELECT channel, yanked_at FROM releases WHERE id = ?")
        .bind(f.stable)
        .first<{ channel: string; yanked_at: string | null }>();
      covered = row?.channel === "stable" && row.yanked_at === null;
      stored = (await env.FILES.head(key)) !== null;
      registered = (await f.key(f.asset)) !== null;
      pending =
        (await env.DB.prepare(
          "SELECT 1 FROM release_asset_removals WHERE id = ? AND completed_at IS NULL",
        )
          .bind(f.asset)
          .first()) !== null;
      billed = await f.usage();
      removedWithoutCoverage ||= wasRegistered && !registered && !covered;
    };

    return {
      steps: {
        remove: async () => {
          await f.remove(f.old, f.asset);
          await observe();
        },
        storageFailure: async () => {
          try {
            await removeReleaseAsset({ ...ctx, files }, release, f.asset);
          } catch (e) {
            expect([409, 503]).toContain((e as { status: number }).status);
          }
          await observe();
        },
        demote: async () => {
          await api(f.seller.admin, "PUT", `/v1/releases/${f.stable}/channel`, { channel: "beta" });
          await observe();
        },
        yank: async () => {
          await api(f.seller.admin, "POST", `/v1/releases/${f.stable}/yank`);
          await observe();
        },
      },
      checks: {
        "storage bytes stay charged": () => !stored || billed === initialUsage,
        "a pending removal keeps its replacement": () => !pending || covered,
        "only a covered file can be removed": () => !removedWithoutCoverage,
        "completed removal clears the charge": () =>
          registered || billed === initialUsage - "old build".length,
      },
      fingerprint: () => JSON.stringify({ registered, stored, pending, covered, billed }),
      home: () => !pending,
    };
  }, 4);
  expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
});
