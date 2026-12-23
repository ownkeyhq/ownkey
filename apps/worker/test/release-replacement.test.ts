import { env, SELF } from "cloudflare:test";
import { sweepStorageReservations } from "@ownkey/core";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/core/src/encoding";
import { latestFor } from "../../../packages/core/src/ops/releases";
import { replaceWithDirectUpload } from "../../../packages/core/src/releases/direct";
import { backgroundContext } from "../src/background";
import { explore } from "./explore";
import { api, callTool, seedCatalog, seedSeller, upload } from "./helpers";

const oldBytes = "old build";
const newBytes = "a longer new build";
const encode = (text: string) => new TextEncoder().encode(text);
const digest = (text: string) => sha256Hex(encode(text));

async function fixture() {
  const seller = await seedSeller();
  await env.DB.prepare("UPDATE sellers SET plan = 'start' WHERE id = ?")
    .bind(seller.sellerId)
    .run();
  const { product, plan } = await seedCatalog(seller);
  const created = await api(seller.admin, "POST", "/v1/releases", {
    product: product.id,
    version: "3.1.6",
  });
  const release = created.body.id as string;
  const path = `/v1/releases/${release}`;
  const stored = await upload(seller.admin, release, "format.zip", encode(oldBytes));
  expect(stored.status).toBe(200);
  const asset = stored.body.id as string;
  const suffix = seller.sellerId.slice(4);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      `cus_${suffix}`,
      seller.sellerId,
      `${suffix}@example.test`,
    ),
    env.DB.prepare(
      "INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'manual')",
    ).bind(
      `lic_${suffix}`,
      seller.sellerId,
      `LZB-${suffix}`,
      `LZB-${suffix.toUpperCase()}`,
      product.id,
      plan.id,
      `cus_${suffix}`,
    ),
  ]);
  const link = await api(seller.admin, "POST", `/v1/assets/${asset}/download-link`, {
    license_id: `lic_${suffix}`,
  });
  const prepare = async (bytes: string, input: object = {}) =>
    api(seller.admin, "POST", `${path}/prepare-upload`, {
      request_id: crypto.randomUUID(),
      filename: "format.zip",
      size: bytes.length,
      sha256: await digest(bytes),
      replace_asset: asset,
      ...input,
    });
  const put = (grant: { transfer: { url: string } }, bytes: string) =>
    env.FILES.put(new URL(grant.transfer.url).pathname.slice("/fixture/".length), bytes, {
      onlyIf: { etagDoesNotMatch: "*" },
    });
  const staged = async (bytes: string, input: object = {}) => {
    const { status, body } = await prepare(bytes, input);
    expect(status).toBe(200);
    await put(body, bytes);
    return body.asset_id as string;
  };
  const replace = (uploadId: string, input: object = {}, key = seller.admin) =>
    api(key, "POST", `${path}/replace-asset`, { asset, upload: uploadId, confirm: true, ...input });
  const served = async () => {
    const response = await SELF.fetch(link.body.url);
    const text = new TextDecoder().decode(await response.arrayBuffer());
    return { text, checksum: response.headers.get("X-Checksum-Sha256") };
  };
  const row = () =>
    env.DB.prepare("SELECT r2_key, size, release_id AS releaseId FROM release_assets WHERE id = ?")
      .bind(asset)
      .first<{ r2_key: string; size: number; releaseId: string }>();
  const usage = async () => {
    const { body } = await api(seller.read, "GET", "/v1/storage/usage");
    return [body.committed_bytes, body.reserved_bytes];
  };
  const expireAndSweep = async () => {
    await env.DB.prepare(
      "UPDATE storage_reservations SET expires_at = '2000-01-01' WHERE seller_id = ?",
    )
      .bind(seller.sellerId)
      .run();
    await sweepStorageReservations(env.DB, env.FILES);
  };
  return {
    seller,
    product,
    plan,
    release,
    path,
    asset,
    link: link.body.url as string,
    prepare,
    put,
    staged,
    replace,
    served,
    row,
    usage,
    expireAndSweep,
  };
}

it("serves new bytes under the same version, file and links after one confirmed MCP call", async () => {
  const f = await fixture();
  const oldKey = (await f.row())?.r2_key as string;
  const planBuild = await upload(
    f.seller.admin,
    f.release,
    "format-plan.zip",
    encode("plan build"),
    [f.plan.id],
    "format.zip",
  );
  const before = await api(f.seller.read, "GET", `/v1/releases?product=${f.product.id}`);
  const request_id = crypto.randomUUID();
  const prepared = await callTool(f.seller.admin, "releases_prepareUpload", {
    release: f.release,
    request_id,
    filename: "format.zip",
    size: newBytes.length,
    sha256: await digest(newBytes),
    replace_asset: f.asset,
  });
  expect(prepared.isError).toBe(false);
  await f.put(prepared.data, newBytes);
  const next = prepared.data.asset_id as string;

  const other = await seedSeller();
  expect((await f.replace(next, { confirm: false })).status).toBe(400);
  expect((await f.replace(next, {}, f.seller.read)).status).toBe(403);
  expect((await f.replace(next, {}, other.admin)).status).toBe(404);
  expect((await f.replace(next, { asset: planBuild.body.id })).status).toBe(409);
  const confirm = await api(f.seller.admin, "POST", `${f.path}/confirm-upload`, { asset: next });
  expect(confirm.body.error.message).toContain("releases.replaceAsset");
  expect(await f.served()).toEqual({ text: oldBytes, checksum: await digest(oldBytes) });

  const input = { release: f.release, asset: f.asset, upload: next, confirm: true };
  const done = await callTool(f.seller.admin, "releases_replaceAsset", input);
  expect(done.data).toMatchObject({
    id: f.asset,
    filename: "format.zip",
    size: newBytes.length,
    sha256: await digest(newBytes),
    plan_ids: null,
  });
  expect((await callTool(f.seller.admin, "releases_replaceAsset", input)).data).toEqual(done.data);
  expect(
    (await f.prepare(newBytes, { request_id })).body,
    "a repeated prepare reports the finished upload",
  ).toEqual({ asset_id: next, transfer: null });
  expect(await f.served()).toEqual({ text: newBytes, checksum: await digest(newBytes) });

  const latest = await api(f.seller.read, "GET", `/v1/products/${f.product.id}/releases/latest`);
  expect(latest.body.release.version).toBe("3.1.6");
  expect(latest.body.asset).toEqual(done.data);
  const staleCache = {
    match: async () => Response.json(before.body.releases),
    put: async () => {},
  } as unknown as Cache;
  const ctx = backgroundContext(env, f.seller.sellerId, () => {});
  const elsewhere = await latestFor({ ...ctx, cache: staleCache }, f.product.id, f.plan.id);
  expect(elsewhere.asset?.id).toBe(planBuild.body.id);
  expect(elsewhere.release?.assets.find(({ id }) => id === f.asset)?.sha256).toBe(
    await digest(newBytes),
  );

  const committed = newBytes.length + "plan build".length;
  expect(await f.usage()).toEqual([committed, oldBytes.length]);
  expect(await (await env.FILES.get(oldKey))?.text()).toBe(oldBytes);
  await sweepStorageReservations(env.DB, env.FILES);
  expect(await (await env.FILES.get(oldKey))?.text()).toBe(oldBytes);
  await f.expireAndSweep();
  expect((await env.FILES.head(oldKey))?.size).toBe(0);
  expect(await f.usage()).toEqual([committed, 0]);
  expect((await f.served()).text).toBe(newBytes);
});

it("never joins a resumed download to bytes of a replaced file", async () => {
  const f = await fixture();
  const get = (headers: Record<string, string>) => SELF.fetch(f.link, { headers });
  const range = `bytes=${oldBytes.length - 4}-`;
  const part = await get({ range });
  expect(part.status).toBe(206);
  await part.body?.cancel();
  const oldEtag = part.headers.get("etag") ?? "";

  expect((await f.replace(await f.staged(newBytes))).status).toBe(200);
  for (const unsafe of [range, "bytes=-4", "bytes=1-", "bytes=9999-", "bytes=5-8,9-"]) {
    const refused = await get({ range: unsafe });
    expect(refused.status, unsafe).toBe(428);
    expect(refused.headers.get("cache-control")).toBe("private, no-store");
    expect(await refused.json()).toMatchObject({ error: { code: "file_replaced" } });
  }
  for (const headers of [{ range: "bytes=0-3" }, { range, "if-range": oldEtag }]) {
    const whole = await get(headers);
    expect(whole.status, JSON.stringify(headers)).toBe(200);
    expect(whole.headers.has("content-range")).toBe(false);
    expect(new TextDecoder().decode(await whole.arrayBuffer())).toBe(newBytes);
  }
  const etag = (await get({})).headers.get("etag") ?? "";
  const resumed = await get({ range, "if-range": etag });
  expect(resumed.status).toBe(206);
  expect(new TextDecoder().decode(await resumed.arrayBuffer())).toBe(
    newBytes.slice(oldBytes.length - 4),
  );
});

it("still resumes a direct upload that never replaced a file", async () => {
  const f = await fixture();
  const next = await f.staged(newBytes, { filename: "extra.zip", replace_asset: undefined });
  const confirmed = await api(f.seller.admin, "POST", `${f.path}/confirm-upload`, { asset: next });
  expect(confirmed.status).toBe(200);
  const link = await api(f.seller.admin, "POST", `/v1/assets/${next}/download-link`, {});
  const part = await SELF.fetch(link.body.url, { headers: { range: "bytes=2-" } });
  expect(part.status).toBe(206);
  expect(new TextDecoder().decode(await part.arrayBuffer())).toBe(newBytes.slice(2));
});

it("keeps the old file when the new one is missing, wrong, or does not match the stored file", async () => {
  const f = await fixture();
  const missing = await f.prepare(newBytes);
  expect((await f.replace(missing.body.asset_id)).body.error.code).toBe("upload_incomplete");
  for (const wrong of ["short", newBytes.toUpperCase()]) {
    const { body } = await f.prepare(newBytes);
    await f.put(body, wrong);
    expect((await f.replace(body.asset_id)).body.error.code).toBe("invalid_upload");
    expect((await f.replace(body.asset_id)).status).toBe(409);
  }
  expect((await f.prepare(newBytes, { filename: "other.zip" })).status).toBe(400);
  expect((await f.prepare(newBytes, { plan_ids: [f.plan.id] })).status).toBe(400);
  expect((await f.prepare(newBytes, { replace_asset: "ast_missing" })).status).toBe(404);
  expect((await f.prepare(newBytes, { replace_asset: undefined })).status).toBe(409);
  expect((await f.replace(f.asset)).status).toBe(409);
  expect(await f.served()).toEqual({ text: oldBytes, checksum: await digest(oldBytes) });
});

it("frees the filename of a replaced file at a legacy storage key", async () => {
  const f = await fixture();
  const legacyKey = `${f.seller.sellerId}/${f.product.id}/3.1.6/format.zip`;
  await env.FILES.put(legacyKey, oldBytes);
  await env.DB.prepare("UPDATE release_assets SET r2_key = ? WHERE id = ?")
    .bind(legacyKey, f.asset)
    .run();
  expect((await f.replace(await f.staged(newBytes))).status).toBe(200);
  await f.expireAndSweep();
  expect(await env.FILES.head(legacyKey)).toBeNull();
  expect((await f.served()).text).toBe(newBytes);
});

it("keeps a file added again while its replaced legacy object waits for cleanup", async () => {
  const f = await fixture();
  const legacyKey = `${f.seller.sellerId}/${f.product.id}/3.1.6/format.zip`;
  await env.FILES.put(legacyKey, oldBytes);
  await env.DB.prepare("UPDATE release_assets SET r2_key = ? WHERE id = ?")
    .bind(legacyKey, f.asset)
    .run();
  expect((await f.replace(await f.staged(newBytes))).status).toBe(200);
  const newer = await api(f.seller.admin, "POST", "/v1/releases", {
    product: f.product.id,
    version: "3.1.7",
  });
  expect((await upload(f.seller.admin, newer.body.id, "format.zip", encode("newer"))).status).toBe(
    200,
  );
  const removal = await api(f.seller.admin, "POST", `${f.path}/remove-asset`, {
    asset: f.asset,
    confirm: true,
  });
  expect(removal.status).toBe(200);
  const request_id = crypto.randomUUID();
  const direct = await f.prepare("another", { request_id, replace_asset: undefined });
  expect(direct.status).toBe(200);
  await api(f.seller.admin, "POST", `${f.path}/cancel-upload`, { request_id });
  const again = await upload(f.seller.admin, f.release, "format.zip", encode(oldBytes));
  expect(again.status).toBe(200);
  await f.expireAndSweep();
  const link = await api(f.seller.admin, "POST", `/v1/assets/${again.body.id}/download-link`, {});
  const response = await SELF.fetch(link.body.url);
  expect(response.status).toBe(200);
  expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(oldBytes);
  expect(await env.FILES.head(legacyKey)).toBeNull();
});

it("lets a removal go ahead while the replaced bytes wait for cleanup", async () => {
  const f = await fixture();
  expect((await f.replace(await f.staged(newBytes))).status).toBe(200);
  expect((await api(f.seller.admin, "POST", `${f.path}/yank`)).status).toBe(200);
  const removal = await api(f.seller.admin, "POST", `${f.path}/remove-asset`, {
    asset: f.asset,
    confirm: true,
  });
  expect(removal.status).toBe(200);
  await f.expireAndSweep();
  expect(await f.usage()).toEqual([0, 0]);
});

it.each(["cancel", "expiry", "a started cleanup", "another replacement", "the same call"] as const)(
  "never switches to unusable bytes when %s lands during verification",
  async (event) => {
    const f = await fixture();
    const request_id = crypto.randomUUID();
    const next = await f.staged(newBytes, { request_id });
    const rival = event === "another replacement" ? await f.staged("rival build") : next;
    const stored = await f.row();
    if (!stored) throw new Error("Missing fixture file");
    const files = {
      head: env.FILES.head.bind(env.FILES),
      put: env.FILES.put.bind(env.FILES),
      delete: env.FILES.delete.bind(env.FILES),
      get: async (key: string) => {
        const object = await env.FILES.get(key);
        const bytes = await object?.arrayBuffer();
        if (event === "expiry") await f.expireAndSweep();
        else if (event === "a started cleanup")
          await env.DB.prepare("UPDATE storage_reservations SET reclaiming = 1 WHERE id = ?")
            .bind(next)
            .run();
        else if (event === "cancel")
          await api(f.seller.admin, "POST", `${f.path}/cancel-upload`, { request_id });
        else expect((await f.replace(rival)).status).toBe(200);
        return { size: bytes?.byteLength, body: new Response(bytes).body };
      },
    } as unknown as R2Bucket;
    const ctx = backgroundContext(env, f.seller.sellerId, () => {});
    await expect(
      replaceWithDirectUpload({ ...ctx, files }, next, {
        id: f.asset,
        releaseId: f.release,
        r2Key: stored.r2_key,
        size: stored.size,
      }),
    ).rejects.toMatchObject({ status: 409 });
    const expected =
      event === "another replacement"
        ? "rival build"
        : event === "the same call"
          ? newBytes
          : oldBytes;
    expect(await f.served()).toEqual({ text: expected, checksum: await digest(expected) });
    await f.expireAndSweep();
    expect((await f.served()).text).toBe(expected);
    expect(await f.usage()).toEqual([expected.length, 0]);
  },
);

it("always serves the recorded file and charges every stored byte across replacement sequences", async () => {
  const builds = { first: "first new build", second: "the second new build" };
  const verdict = await explore(async () => {
    const f = await fixture();
    const requests = { first: crypto.randomUUID(), second: crypto.randomUUID() };
    let text = oldBytes;
    let truthful = true;
    let usage = await f.usage();
    const uploads: { [name: string]: string } = {};
    const observe = async () => {
      const file = await f.served();
      text = file.text;
      truthful = file.checksum === (await digest(file.text));
      usage = await f.usage();
    };
    const stage = (name: keyof typeof builds) => async () => {
      const { status, body } = await f.prepare(builds[name], { request_id: requests[name] });
      if (status === 200) {
        uploads[name] = body.asset_id;
        if (body.transfer) await f.put(body, builds[name]);
      }
      await observe();
    };
    const replace = (name: keyof typeof builds) => async () => {
      const id = uploads[name];
      if (id) {
        const result = await f.replace(id);
        expect([200, 409]).toContain(result.status);
        await observe();
        if (result.status === 200) expect(text).toBe(builds[name]);
      }
    };
    return {
      steps: {
        stageFirst: stage("first"),
        stageSecond: stage("second"),
        replaceFirst: replace("first"),
        replaceSecond: replace("second"),
        cancelFirst: async () => {
          await api(f.seller.admin, "POST", `${f.path}/cancel-upload`, {
            request_id: requests.first,
          });
          await observe();
        },
        sweep: async () => {
          await f.expireAndSweep();
          await observe();
        },
      },
      checks: {
        "a complete known build is served": () =>
          [oldBytes, ...Object.values(builds)].includes(text),
        "the checksum matches the bytes": () => truthful,
        "the served file is the only committed one": () => usage[0] === text.length,
      },
      fingerprint: () => JSON.stringify({ text, usage, uploads: Object.keys(uploads).sort() }),
      home: () => usage[1] === 0,
    };
  }, 4);
  expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
}, 60_000);
