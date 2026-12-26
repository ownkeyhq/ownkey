import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex, toBase64Url } from "../../../packages/core/src/encoding";
import { api, clientIp, type Json, origin, seedSeller, upload } from "./helpers";
import { seedLicense, seedWorld, type World } from "./lemonsqueezy";

const bytes = (value: string) => new TextEncoder().encode(value);
const content = async (response: Response) =>
  new TextDecoder().decode(await response.arrayBuffer());
const base64 = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data)));
const sha512 = async (text: string) => base64(await crypto.subtle.digest("SHA-512", bytes(text)));
const fingerprint = "台式機-Å🙂/";
const encoded = toBase64Url(bytes(fingerprint));
const releasedAt = "2026-02-01T18:00:00.000Z";
const notes = 'Improved <files> & "folders" 🗂️\nurl: https://other.invalid/';
const tauri = {
  platform: "linux",
  arch: "x86_64",
  tauri_signature: btoa(
    [
      "untrusted comment: signature from tauri secret key",
      btoa(`ED${"s".repeat(72)}`),
      "trusted comment: timestamp:1769968800\tfile:App.AppImage",
      btoa("g".repeat(64)),
      "",
    ].join("\n"),
  ),
};
const mac = { platform: "darwin", arch: "arm64" };
const sparkle = { ...mac, sparkle_version: "273", sparkle_signature: btoa("s".repeat(64)) };
const tauriFeed = "linux/x86_64/tauri.json";

async function activate(world: World, plan = world.personal) {
  const license = await seedLicense(world, { plan });
  const res = await api(null, "POST", `/v1/products/${world.product.id}/devices/activate`, {
    key: license.key,
    fingerprint,
  });
  expect(res.status).toBe(200);
  const token = res.body.device_token as string;
  const headers = { Authorization: `Bearer ${token}`, "X-Ownkey-Fingerprint": encoded };
  const root = `${origin}/v1/products/${world.product.id}/updates/`;
  const get = (url: string, method = "GET") =>
    SELF.fetch(new URL(url, root), {
      method,
      headers: { ...headers, "CF-Connecting-IP": clientIp() },
      redirect: "manual",
    });
  return { license, token, headers, root, get };
}

async function fixture() {
  const world = await seedWorld();
  const { seller, product } = world;
  const device = await activate(world);
  const create = async (version: string, channel = "stable") => {
    const res = await api(seller.admin, "POST", "/v1/releases", {
      product: product.id,
      version,
      notes,
      channel,
      released_at: releasedAt,
    });
    expect(res.status).toBe(200);
    return res.body.id as string;
  };
  const release = await create("1.10.0");
  const store = async (
    name: string,
    releaseId = release,
    planIds?: string[],
    replaces?: string,
  ) => {
    const res = await upload(seller.admin, releaseId, name, bytes(name), planIds, replaces);
    expect(res.status).toBe(200);
    return res.body;
  };
  const bind = (asset: Json, metadata: object, key = seller.admin) =>
    api(key, "PUT", `/v1/assets/${asset.id}/native-update`, { sha256: asset.sha256, ...metadata });
  const publish = async (name: string, metadata: object, releaseId = release) => {
    const file = await store(name, releaseId);
    expect((await bind(file, metadata)).body).toEqual({ updated: true });
    return file;
  };
  return { world, seller, product, device, create, release, store, bind, publish };
}

async function tauriUrl(device: Awaited<ReturnType<typeof activate>>) {
  const response = await device.get(tauriFeed);
  expect(response.status).toBe(200);
  return (await response.json<{ url: string }>()).url;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("rule-23: native update feeds and downloads", () => {
  it.each([
    ["windows", "x64", "latest.yml", "Setup.exe"],
    ["darwin", "arm64", "latest-mac.yml", "App-arm64.zip"],
    ["linux", "x64", "latest-linux.yml", "App.AppImage"],
    ["linux", "arm64", "latest-linux-arm64.yml", "App-arm64.AppImage"],
  ])(
    "serves electron-updater %s/%s with a query-independent file URL",
    async (platform, arch, channel, name) => {
      const { device, publish } = await fixture();
      const digest = await sha512(name);
      const asset = await publish(name, { platform, arch, electron_sha512: digest });
      const feed = await device.get(`${platform}/${arch}/${channel}?noCache=now`);
      expect(feed.status).toBe(200);
      expect(feed.headers.get("content-type")).toContain("application/yaml");
      expect(feed.headers.get("cache-control")).toBe("private, no-store");
      const yaml = await content(feed);
      const fileUrl = /^ {2}- url: "([^"]+)"$/m.exec(yaml)?.[1] ?? "";
      expect(yaml).toBe(`version: "1.10.0"
files:
  - url: "${fileUrl}"
    sha512: "${digest}"
    size: ${asset.size}
path: "${fileUrl}"
sha512: "${digest}"
releaseDate: "${releasedAt}"
releaseNotes: ${JSON.stringify(notes)}
`);
      expect(fileUrl.startsWith(device.root)).toBe(true);
      expect(fileUrl.endsWith(`/${name}`)).toBe(true);
      for (const secret of [
        device.token,
        device.license.key,
        device.license.id,
        encoded,
        fingerprint,
      ])
        expect(yaml).not.toContain(secret);
      const resolved = new URL(fileUrl);
      expect(resolved.search).toBe("");
      resolved.search = "?noCache=later";
      const head = await device.get(resolved.href, "HEAD");
      expect(head.headers.get("content-length")).toBe(String(asset.size));
      expect(await head.text()).toBe("");
      const download = await device.get(resolved.href);
      expect(download.status).toBe(200);
      expect(download.headers.get("cache-control")).toBe("private, no-store");
      expect(download.headers.get("x-checksum-sha256")).toBe(asset.sha256);
      expect(await sha512(await content(download))).toBe(digest);
      const part = await SELF.fetch(resolved.href, {
        headers: { ...device.headers, Range: "bytes=1-3" },
      });
      expect(part.status).toBe(206);
      expect(await content(part)).toBe(name.slice(1, 4));
    },
  );

  it("returns Tauri dynamic JSON or 204; filters by exact target, plan, stable channel and numeric version", async () => {
    const { world, device, create, bind, store, publish, release } = await fixture();
    const name = "App.AppImage";
    const shared = await store(name);
    const agency = await activate(world, world.agency);
    const build = await store("Agency.AppImage", release, [world.agency.id], name);
    expect((await bind(build, tauri)).status).toBe(200);
    expect((await device.get(tauriFeed)).status).toBe(204);
    expect(await tauriUrl(agency)).toContain("/Agency.AppImage");
    expect((await bind(shared, tauri)).status).toBe(200);
    await publish(name, tauri, await create("1.9.0"));
    await publish(name, tauri, await create("3.0.0", "beta"));
    await publish("New.AppImage", { ...tauri, arch: "aarch64" }, await create("2.0.0"));
    const response = await device.get(`${tauriFeed}?current_version=1.9.9`);
    expect(response.status).toBe(200);
    const json = await response.json<Json>();
    expect(json).toEqual({
      version: "1.10.0",
      notes,
      pub_date: releasedAt,
      signature: tauri.tauri_signature,
      url: expect.stringMatching(/\/download\/\d+\/[a-zA-Z0-9_-]+\/App\.AppImage$/),
    });
    expect(new URL(json.url).origin).toBe(origin);
    expect(await content(await device.get(json.url))).toBe(name);
    expect(await tauriUrl(agency)).toContain("/Agency.AppImage");
    expect((await agency.get(json.url)).status).toBe(403);
    for (const path of [
      "linux/x64/tauri.json",
      "windows/x86_64/tauri.json",
      `${tauriFeed}?current_version=1.10.0`,
      `${tauriFeed}?current_version=1.10.0%2Bbuild.1`,
      `${tauriFeed}?current_version=4.0.0`,
    ]) {
      expect((await device.get(path)).status).toBe(204);
    }
    expect((await device.get(`${tauriFeed}?current_version=invalid`)).status).toBe(400);
    expect((await device.get("linux/x86_64/latest-linux-x86_64.yml")).status).toBe(404);
  });

  it("emits an escaped Sparkle appcast with a distinct CFBundleVersion and signed enclosure", async () => {
    const { device, publish } = await fixture();
    const name = "App.dmg";
    const keys = (await crypto.subtle.generateKey("Ed25519", false, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const signature = base64(await crypto.subtle.sign("Ed25519", keys.privateKey, bytes(name)));
    const asset = await publish(name, { ...sparkle, sparkle_signature: signature });
    const res = await device.get("darwin/arm64/appcast.xml");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/rss+xml");
    const xml = await res.text();
    expect(xml).toContain('xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"');
    expect(xml).toContain("<sparkle:version>273</sparkle:version>");
    expect(xml).toContain("<sparkle:shortVersionString>1.10.0</sparkle:shortVersionString>");
    expect(xml).toContain("<pubDate>Sun, 01 Feb 2026 18:00:00 GMT</pubDate>");
    expect(xml).toContain(
      'sparkle:format="plain-text">Improved &lt;files&gt; &amp; &quot;folders&quot;',
    );
    const url = /<enclosure url="([^"]+)"/.exec(xml)?.[1] ?? "";
    expect(xml).toContain(
      `sparkle:edSignature="${signature}" length="${asset.size}" type="application/octet-stream"`,
    );
    expect(new URL(url).origin).toBe(origin);
    const archive = await (await device.get(url)).arrayBuffer();
    expect(
      await crypto.subtle.verify(
        "Ed25519",
        keys.publicKey,
        Uint8Array.from(atob(signature), (c) => c.charCodeAt(0)),
        archive,
      ),
    ).toBe(true);
    expect(await (await device.get("darwin/x64/appcast.xml")).text()).not.toContain("<item>");
    expect((await device.get("darwin/arm64/latest-mac.yml")).status).toBe(404);
  });

  it("only binds a seller's own stored bytes, validates updater formats and replaces metadata as one set", async () => {
    const { seller, publish, store, bind, device, release, world } = await fixture();
    const file = await store("App.zip");
    const other = await seedSeller();
    expect((await bind(file, sparkle, other.admin)).status).toBe(404);
    expect((await bind(file, sparkle, seller.read)).status).toBe(403);
    expect((await bind(file, { ...sparkle, sha256: "0".repeat(64) })).status).toBe(409);
    expect((await bind(file, { ...mac, electron_sha512: await sha512("wrong") })).status).toBe(409);
    const extra = await store("Extra.zip", release, [world.personal.id]);
    for (const invalid of [
      mac,
      { ...mac, sparkle_version: "273" },
      { ...mac, sparkle_signature: sparkle.sparkle_signature },
      { ...sparkle, sparkle_signature: "not-a-signature" },
      { ...sparkle, sparkle_version: "<xml>" },
      { ...sparkle, platform: "linux" },
      { ...mac, electron_sha512: file.sha256 },
      { ...mac, tauri_signature: sparkle.sparkle_signature },
      tauri,
      { ...sparkle, url: "https://other.invalid" },
    ]) {
      expect((await bind(file, invalid)).status).toBe(400);
    }
    expect((await bind(extra, sparkle)).status).toBe(400);
    expect((await device.get("darwin/arm64/latest-mac.yml")).status).toBe(404);
    const metadata = { ...sparkle, electron_sha512: await sha512(file.filename) };
    for (let i = 0; i < 2; i++)
      expect((await bind(file, metadata)).body).toEqual({ updated: true });
    expect((await device.get("darwin/arm64/latest-mac.yml")).status).toBe(200);
    expect((await bind(file, sparkle)).status).toBe(200);
    expect((await device.get("darwin/arm64/latest-mac.yml")).status).toBe(404);
    const linux = await publish("App.AppImage", tauri);
    expect((await bind(linux, { ...tauri, tauri_signature: btoa("wrong signature") })).status).toBe(
      400,
    );
    expect(await tauriUrl(device)).toContain(linux.filename);
  });

  it("requires the original device on both requests and rejects other origins, tampering and expired proofs", async () => {
    const { world, device, publish, product } = await fixture();
    await publish("App.AppImage", tauri);
    const other = await activate(world);
    const now = Date.now();
    vi.setSystemTime(now);
    const url = await tauriUrl(device);
    const feed = device.root + tauriFeed;
    for (const path of [feed, url]) {
      expect((await SELF.fetch(path)).status).toBe(401);
      expect(
        (await SELF.fetch(path, { headers: { Authorization: device.headers.Authorization } }))
          .status,
      ).toBe(401);
      for (const [header, status] of [
        ["_w", 401],
        ["%", 401],
        [toBase64Url(bytes("other")), 403],
      ] as const) {
        const bad = await SELF.fetch(path, {
          headers: { ...device.headers, "X-Ownkey-Fingerprint": header },
        });
        expect(bad.status).toBe(status);
        expect(bad.headers.get("cache-control")).toBe("private, no-store");
      }
      expect((await device.get(path.replace(product.id, "prd_other"))).status).toBe(403);
      expect((await device.get(path.replace(origin, "https://elsewhere.invalid"))).status).toBe(
        404,
      );
    }
    expect((await other.get(url)).status).toBe(403);
    expect((await device.get(`${url}.blockmap`)).status).toBe(403);
    const expires = Math.floor(now / 1000) + 900;
    expect(url).toContain(`/download/${expires}/`);
    expect((await device.get(url.replace(String(expires), String(expires - 1)))).status).toBe(403);
    vi.setSystemTime(expires * 1000 - 1);
    expect(await content(await device.get(url))).toBe("App.AppImage");
    vi.setSystemTime(expires * 1000);
    expect((await device.get(url)).status).toBe(403);
    expect(await content(await device.get(await tauriUrl(device)))).toBe("App.AppImage");
  });

  it("does not bind, advertise or stream a missing R2 object", async () => {
    const { device, publish, bind } = await fixture();
    const file = await publish("App.AppImage", tauri);
    const url = await tauriUrl(device);
    const object = await env.DB.prepare("SELECT r2_key FROM release_assets WHERE id = ?")
      .bind(file.id)
      .first<string>("r2_key");
    if (!object) throw new Error("Missing synthetic R2 key");
    await env.FILES.delete(object);
    expect((await bind(file, tauri)).status).toBe(404);
    expect((await device.get(tauriFeed)).status).toBe(404);
    expect((await device.get(url)).status).toBe(404);
  });

  it("rejects stale metadata and links after the same asset ID gets new bytes, then rechecks yanks", async () => {
    const { seller, device, publish, release, bind, store, world } = await fixture();
    await env.DB.prepare("UPDATE sellers SET plan = 'start' WHERE id = ?")
      .bind(seller.sellerId)
      .run();
    const standard = await activate(world, world.agency);
    const shared = await publish("Shared.AppImage", tauri);
    const previous = await tauriUrl(device);
    const file = await store("App.AppImage", release, [world.personal.id], shared.filename);
    expect((await device.get(tauriFeed)).status).toBe(204);
    expect((await device.get(previous)).status).toBe(403);
    expect((await bind(file, tauri)).status).toBe(200);
    const oldUrl = await tauriUrl(device);
    const path = `/v1/releases/${release}`;
    const next = "new updater";
    const prepared = await api(seller.admin, "POST", `${path}/prepare-upload`, {
      replace_asset: file.id,
      request_id: crypto.randomUUID(),
      filename: file.filename,
      size: next.length,
      sha256: await sha256Hex(next),
    });
    expect(prepared.status).toBe(200);
    await env.FILES.put(
      new URL(prepared.body.transfer.url).pathname.slice("/fixture/".length),
      next,
    );
    const replaced = await api(seller.admin, "POST", `${path}/replace-asset`, {
      asset: file.id,
      upload: prepared.body.asset_id,
      confirm: true,
    });
    expect(replaced.status).toBe(200);
    expect((await device.get(tauriFeed)).status).toBe(204);
    expect(await tauriUrl(standard)).toContain("/Shared.AppImage");
    expect((await bind(file, tauri)).status).toBe(409);
    expect((await bind(replaced.body, tauri)).status).toBe(200);
    expect((await device.get(oldUrl)).status).toBe(403);
    const url = await tauriUrl(device);
    expect(await content(await device.get(url))).toBe(next);
    expect((await api(seller.admin, "POST", `${path}/yank`)).status).toBe(200);
    expect((await device.get(url)).status).toBe(403);
    expect((await device.get(tauriFeed)).status).toBe(204);
  });

  it.each(["disabled", "expired", "released", "grant removed"])(
    "rechecks access when %s after the feed was issued",
    async (event) => {
      const { device, publish, world, product } = await fixture();
      await publish("App.AppImage", tauri);
      const url = await tauriUrl(device);
      const id = device.license.id;
      if (event === "disabled")
        await env.DB.prepare("UPDATE licenses SET disabled_at = ? WHERE id = ?")
          .bind(releasedAt, id)
          .run();
      if (event === "expired") {
        await env.DB.batch([
          env.DB.prepare("UPDATE plans SET downloads = 'lifetime' WHERE id = ?").bind(
            world.personal.id,
          ),
          env.DB.prepare("UPDATE licenses SET paid_until = '2000-01-01' WHERE id = ?").bind(id),
        ]);
        const legacy = await api(null, "POST", `/v1/products/${product.id}/update`, {
          key: device.license.key,
          platform: tauri.platform,
          arch: tauri.arch,
        });
        expect(legacy.body.download_link).toContain(`${origin}/download/`);
      }
      if (event === "grant removed")
        await env.DB.prepare("DELETE FROM plan_grants WHERE plan_id = ?")
          .bind(world.personal.id)
          .run();
      if (event === "released") {
        const response = await api(null, "POST", `/v1/products/${product.id}/devices/deactivate`, {
          device_token: device.token,
          fingerprint,
        });
        expect(response.body).toEqual({ deactivated: true });
      }
      expect((await device.get(url)).status).toBe(403);
      expect((await device.get(tauriFeed)).status).toBe(403);
    },
  );
});
