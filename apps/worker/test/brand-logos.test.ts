import { env, SELF } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { expect, it, vi } from "vitest";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, seedSeller } from "./helpers";

function imageFixture(base64: string) {
  return Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
}

const png = imageFixture(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgcPgPAAGDAUDj26nXAAAAAElFTkSuQmCC",
);
const jpeg = imageFixture(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAACP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKgACRcP/9k=",
);
const webp = imageFixture(
  "UklGRjwAAABXRUJQVlA4IDAAAAAQAgCdASoCAAIAAUAmJaACdLoB+AH4AAPIAP7tKt/998Mt7t/7r//sq+EyP/ZIAAA=",
);
const externalUrl = "https://brand.example.test/logo.png";
const initialRevision = "2026-01-01T00:00:00.000Z";

async function fixture(role: "owner" | "admin" | "support" = "owner", logo = externalUrl) {
  const user = await seedDashboardUser(role);
  const id = newId("brd");
  await env.DB.prepare(
    "INSERT INTO brands (id, seller_id, slug, name, logo_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(id, user.sellerId, id, "Synthetic brand", logo || null, initialRevision)
    .run();
  return { id, cookie: await signIn(user), sellerId: user.sellerId };
}

function uploadLogo(
  brand: string,
  cookie: string,
  data: Uint8Array,
  expected_updated_at = initialRevision,
  bindings = env,
  length = data.length,
) {
  const query = new URLSearchParams({ brand, expected_updated_at });
  return dashboard(`/app/uploads/brands.uploadLogo?${query}`, {
    cookie,
    body: new Blob([new Uint8Array(data)]).stream(),
    headers: { "Content-Type": "application/octet-stream", "Content-Length": String(length) },
    bindings,
  });
}

function removeLogo(brand: string, cookie: string, expected_updated_at: string, bindings = env) {
  return dashboard("/app/ops/brands.removeLogo", {
    cookie,
    body: { brand, expected_updated_at },
    bindings,
  });
}

async function savedLogo(id: string) {
  return env.DB.prepare("SELECT logo_url FROM brands WHERE id = ?")
    .bind(id)
    .first<string | null>("logo_url");
}

async function savedRevision(id: string) {
  const revision = await env.DB.prepare("SELECT updated_at FROM brands WHERE id = ?")
    .bind(id)
    .first<string>("updated_at");
  if (!revision) throw new Error("Synthetic brand revision was missing");
  return revision;
}

async function returnedLogo(response: Response) {
  expect(response.status).toBe(200);
  return (await response.json<{ logo_url: string }>()).logo_url;
}

async function bytesAt(url: string, contentType: string) {
  const response = await SELF.fetch(url);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(contentType);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("cache-control")).toBe("no-store");
  return new Uint8Array(await response.arrayBuffer());
}

it.each([
  ["image/png", png],
  ["image/jpeg", jpeg],
  ["image/webp", webp],
] as const)(
  "publishes an admin upload as %s and returns the same version on retry",
  async (type, bytes) => {
    const { cookie, id, sellerId } = await fixture("admin");
    const url = await returnedLogo(await uploadLogo(id, cookie, bytes));
    expect(url).toBe(await savedLogo(id));
    expect(await bytesAt(url, type)).toEqual(bytes);
    expect(await returnedLogo(await uploadLogo(id, cookie, bytes))).toBe(url);
    expect((await env.FILES.list({ prefix: `brand-logos/${sellerId}/` })).objects).toHaveLength(1);
    const account = await SELF.fetch(`${env.API_ORIGIN}/account/${id}`);
    expect(await account.text()).toContain(url);
  },
);

it.each([
  [
    "wrong type",
    new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    422,
    "unsupported_image",
  ],
  ["truncated PNG", png.subarray(0, -12), 422, "invalid_image"],
  ["truncated JPEG", jpeg.subarray(0, -2), 422, "invalid_image"],
  ["truncated WebP", webp.subarray(0, -2), 422, "invalid_image"],
  ["too large", new Uint8Array(1_000_001), 413, "too_large"],
] as const)("refuses %s and keeps the existing HTTPS logo", async (_name, data, status, code) => {
  const { cookie, id, sellerId } = await fixture();
  const response = await uploadLogo(id, cookie, data);
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
  expect(await savedLogo(id)).toBe(externalUrl);
  expect((await env.FILES.list({ prefix: `brand-logos/${sellerId}/` })).objects).toEqual([]);
});

it("applies the 1 MB limit to actual bytes and accepts a valid 1 MB body", async () => {
  const { cookie, id } = await fixture();
  const exact = new Uint8Array(1_000_000);
  exact.set(webp);
  const view = new DataView(exact.buffer);
  view.setUint32(4, exact.length - 8, true);
  view.setUint32(webp.length, 0x4a554e4b);
  view.setUint32(webp.length + 4, exact.length - webp.length - 8, true);
  expect(await returnedLogo(await uploadLogo(id, cookie, exact))).toContain("/brand-logos/");
  const oversized = new Uint8Array(1_000_001);
  const response = await uploadLogo(id, cookie, oversized, initialRevision, env, exact.length);
  expect(response.status).toBe(413);
});

it("keeps the current logo on failed storage, replaces it on retry, then removes the replacement", async () => {
  const { cookie, id, sellerId } = await fixture();
  const first = await returnedLogo(await uploadLogo(id, cookie, png));
  const firstRevision = await savedRevision(id);
  const files = new Proxy(env.FILES, {
    get(target, key) {
      if (key === "put")
        return async (...args: Parameters<R2Bucket["put"]>) => {
          await target.put(...args);
          throw new Error("Synthetic R2 acknowledgement failure");
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  expect((await uploadLogo(id, cookie, jpeg, firstRevision, { ...env, FILES: files })).status).toBe(
    500,
  );
  expect(await savedLogo(id)).toBe(first);
  expect(await bytesAt(first, "image/png")).toEqual(png);
  expect((await env.FILES.list({ prefix: `brand-logos/${sellerId}/` })).objects).toHaveLength(1);

  const second = await returnedLogo(await uploadLogo(id, cookie, jpeg, firstRevision));
  expect(second).not.toBe(first);
  expect(await bytesAt(second, "image/jpeg")).toEqual(jpeg);
  expect((await SELF.fetch(first)).status).toBe(404);
  expect((await removeLogo(id, cookie, firstRevision)).status).toBe(409);
  expect(await savedLogo(id)).toBe(second);
  const secondRevision = await savedRevision(id);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await removeLogo(id, cookie, secondRevision);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ logo_url: null });
  }
  expect((await SELF.fetch(second)).status).toBe(404);
  expect((await env.FILES.list({ prefix: `brand-logos/${sellerId}/` })).objects).toEqual([]);
});

it("preserves the saved image when D1 refuses replacement and removal", async () => {
  const { cookie, id, sellerId } = await fixture();
  const url = await returnedLogo(await uploadLogo(id, cookie, png));
  const revision = await savedRevision(id);
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare")
        return (statement: string) => {
          if (statement.startsWith('update "brands"')) throw new Error("Synthetic D1 failure");
          return target.prepare(statement);
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const bindings = { ...env, DB: db };
  expect((await uploadLogo(id, cookie, jpeg, revision, bindings)).status).toBe(500);
  expect((await removeLogo(id, cookie, revision, bindings)).status).toBe(500);
  expect(await savedLogo(id)).toBe(url);
  expect(await bytesAt(url, "image/png")).toEqual(png);
  expect((await env.FILES.list({ prefix: `brand-logos/${sellerId}/` })).objects).toHaveLength(1);
});

it.each(["replace", "remove", "repeat"] as const)(
  "keeps staged bytes private while a second request wins with %s",
  async (second) => {
    const { cookie, id } = await fixture();
    const initial = await returnedLogo(await uploadLogo(id, cookie, png));
    const revision = await savedRevision(id);
    let stage!: (key: string) => void;
    const staged = new Promise<string>((resolve) => {
      stage = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const files = {
      put: async (...args: Parameters<R2Bucket["put"]>) => {
        const object = await env.FILES.put(...args);
        stage(args[0]);
        await held;
        return object;
      },
      delete: env.FILES.delete.bind(env.FILES),
    } as R2Bucket;
    const late = uploadLogo(id, cookie, jpeg, revision, { ...env, FILES: files });
    const key = await staged;
    const stagedUrl = `${env.API_ORIGIN}/brand-logos/${id}/${key.split("/").at(-1)}`;
    try {
      expect((await SELF.fetch(stagedUrl)).status).toBe(404);
      expect(await bytesAt(initial, "image/png")).toEqual(png);
      const winner =
        second === "remove"
          ? await removeLogo(id, cookie, revision)
          : await uploadLogo(id, cookie, second === "repeat" ? jpeg : webp, revision);
      const winningUrl = await returnedLogo(winner);
      if (second === "remove") expect(winningUrl).toBeNull();
      else if (second === "repeat") expect(await bytesAt(winningUrl, "image/jpeg")).toEqual(jpeg);
      else expect(await bytesAt(winningUrl, "image/webp")).toEqual(webp);
      release();
      const response = await late;
      if (second === "repeat") expect(await returnedLogo(response)).toBe(winningUrl);
      else expect(response.status).toBe(409);
      expect(await savedLogo(id)).toBe(winningUrl);
      expect(await env.FILES.head(key)).toBeNull();
    } finally {
      release();
      await late;
    }
  },
);

it("does not restore a removed logo when the request that first added it is retried", async () => {
  const { id, cookie, sellerId } = await fixture("owner", "");
  const url = await returnedLogo(await uploadLogo(id, cookie, png));
  const revision = await savedRevision(id);
  expect((await removeLogo(id, cookie, revision)).status).toBe(200);
  expect((await uploadLogo(id, cookie, png)).status).toBe(409);
  expect(await savedLogo(id)).toBeNull();
  expect((await SELF.fetch(url)).status).toBe(404);
  expect((await env.FILES.list({ prefix: `brand-logos/${sellerId}/` })).objects).toEqual([]);
});

it("only lets owners and admins change their own brands and never serves other R2 prefixes", async () => {
  const owner = await fixture();
  const foreign = await fixture();
  const support = await fixture("support");
  expect((await uploadLogo(owner.id, foreign.cookie, png)).status).toBe(404);
  expect((await removeLogo(owner.id, foreign.cookie, initialRevision)).status).toBe(404);
  expect((await uploadLogo(support.id, support.cookie, png)).status).toBe(403);
  expect((await removeLogo(support.id, support.cookie, initialRevision)).status).toBe(403);
  expect(await savedLogo(owner.id)).toBe(externalUrl);
  expect(await savedLogo(support.id)).toBe(externalUrl);
  const url = await returnedLogo(await uploadLogo(owner.id, owner.cookie, png));
  const version = url.split("/").at(-1)!;
  const privateKey = `${foreign.sellerId}/${foreign.id}/${version}`;
  await env.FILES.put(privateKey, jpeg, { httpMetadata: { contentType: "image/jpeg" } });
  expect((await SELF.fetch(url.replace(owner.id, foreign.id))).status).toBe(404);
  expect((await SELF.fetch(url.replace(owner.id, foreign.sellerId))).status).toBe(404);
  expect(await bytesAt(url, "image/png")).toEqual(png);
});

function restUploadLogo(key: string, brand: { id: string; updated_at: string }) {
  const query = new URLSearchParams({ expected_updated_at: brand.updated_at });
  return SELF.fetch(`${env.API_ORIGIN}/v1/brands/${brand.id}/logo?${query}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/octet-stream" },
    body: png,
  });
}

it.each([null, externalUrl])(
  "retires the uploaded logo when legacy REST sets logo_url to %s",
  async (logo_url) => {
    const seller = await seedSeller();
    const brand = await api(seller.admin, "POST", "/v1/brands", {
      name: "Synthetic brand",
      slug: "synthetic-brand",
    });
    expect(brand.status).toBe(200);
    const old = await returnedLogo(await restUploadLogo(seller.admin, brand.body));
    const response = await api(seller.admin, "PATCH", `/v1/brands/${brand.body.id}`, {
      logo_url,
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ logo_url });
    expect((await SELF.fetch(old)).status).toBe(404);
    const prefix = `brand-logos/${seller.sellerId}/`;
    await expect.poll(async () => (await env.FILES.list({ prefix })).objects).toEqual([]);
  },
);

it("keeps the existing REST HTTPS logo input and accepts a versioned binary upload", async () => {
  const seller = await seedSeller();
  const brand = await api(seller.admin, "POST", "/v1/brands", {
    name: "Synthetic brand",
    slug: "synthetic-brand",
    logo_url: externalUrl,
  });
  expect(brand.status).toBe(200);
  expect(brand.body.logo_url).toBe(externalUrl);
  const response = await restUploadLogo(seller.admin, brand.body);
  const first = await returnedLogo(response);
  expect(await bytesAt(first, "image/png")).toEqual(png);
  const existing = await api(seller.admin, "PATCH", `/v1/brands/${brand.body.id}`, {
    logo_url: first,
    name: "Renamed brand",
  });
  expect(existing.body).toMatchObject({ logo_url: first, name: "Renamed brand" });
  expect(
    (
      await api(
        seller.admin,
        "DELETE",
        `/v1/brands/${brand.body.id}/logo?${new URLSearchParams({ expected_updated_at: existing.body.updated_at })}`,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await api(seller.admin, "PATCH", `/v1/brands/${brand.body.id}`, {
        logo_url: first,
      })
    ).status,
  ).toBe(409);
  expect(await savedLogo(brand.body.id)).toBeNull();
});

it("publishes a seller's product logo, rejects stale updates, and removes the published image", async () => {
  const owner = await fixture();
  const foreign = await fixture();
  const support = await fixture("support");
  const created = await dashboard("/app/ops/products.create", {
    cookie: owner.cookie,
    body: {
      brand: owner.id,
      slug: "synthetic-product",
      name: "Synthetic product",
      install_instructions: "Open the ZIP.",
    },
  });
  expect(created.status).toBe(200);
  const product = await created.json<{ id: string; updated_at: string; logo_url: string | null }>();
  expect(product.logo_url).toBeNull();
  const upload = (cookie: string, revision: string, bytes: Uint8Array) => {
    const query = new URLSearchParams({ product: product.id, expected_updated_at: revision });
    return dashboard(`/app/uploads/products.uploadLogo?${query}`, {
      cookie,
      body: new Blob([new Uint8Array(bytes)]).stream(),
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.length),
      },
    });
  };
  const remove = (revision: string, cookie = owner.cookie) =>
    dashboard("/app/ops/products.removeLogo", {
      cookie,
      body: { product: product.id, expected_updated_at: revision },
    });

  expect((await upload(foreign.cookie, product.updated_at, png)).status).toBe(404);
  expect((await remove(product.updated_at, foreign.cookie)).status).toBe(404);
  expect((await upload(support.cookie, product.updated_at, png)).status).toBe(403);
  expect((await upload(owner.cookie, product.updated_at, png.subarray(0, -12))).status).toBe(422);
  const response = await upload(owner.cookie, product.updated_at, png);
  expect(response.status).toBe(200);
  const saved = await response.json<{ updated_at: string; logo_url: string }>();
  expect(saved).toMatchObject({ id: product.id, install_instructions: "Open the ZIP." });
  expect(saved.logo_url).toContain(`/product-logos/${product.id}/`);
  expect(await bytesAt(saved.logo_url, "image/png")).toEqual(png);
  expect(await returnedLogo(await upload(owner.cookie, product.updated_at, png))).toBe(
    saved.logo_url,
  );
  expect((await upload(owner.cookie, product.updated_at, jpeg)).status).toBe(409);
  expect((await remove(product.updated_at)).status).toBe(409);
  expect(await savedLogo(owner.id)).toBe(externalUrl);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await remove(saved.updated_at);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ logo_url: null });
  }
  expect((await SELF.fetch(saved.logo_url)).status).toBe(404);
  expect((await env.FILES.list({ prefix: `product-logos/${owner.sellerId}/` })).objects).toEqual(
    [],
  );
  vi.setSystemTime(Date.parse(product.updated_at));
  try {
    const edited = await dashboard("/app/ops/products.update", {
      cookie: owner.cookie,
      body: { product: product.id, name: "Renamed product" },
    });
    expect(edited.status).toBe(200);
    expect((await upload(owner.cookie, product.updated_at, png)).status).toBe(409);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps product reads, ordinary writes and resets usable before the logo migration", async () => {
  const seller = await seedSeller();
  const brand = await api(seller.admin, "POST", "/v1/brands", {
    name: "Synthetic brand",
    slug: "synthetic-brand",
  });
  await env.DB.prepare("ALTER TABLE products DROP COLUMN logo_url").run();
  const { body: product, status } = await api(seller.admin, "POST", "/v1/products", {
    brand: brand.body.id,
    name: "Synthetic product",
    slug: "synthetic-product",
    activate_instructions: "Paste the key.",
  });
  expect(status).toBe(200);
  expect(product).toMatchObject({ logo_url: null, activate_instructions: "Paste the key." });
  const path = `/v1/products/${product.id}`;
  expect(
    await api(seller.admin, "PATCH", path, { install_instructions: "Open the ZIP." }),
  ).toMatchObject({
    status: 200,
    body: { logo_url: null, install_instructions: "Open the ZIP." },
  });
  const read = await api(seller.read, "GET", path);
  expect(read).toMatchObject({ status: 200, body: { logo_url: null } });
  const query = new URLSearchParams({ expected_updated_at: read.body.updated_at });
  const upload = await SELF.fetch(`${env.API_ORIGIN}${path}/logo?${query}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${seller.admin}`,
      "Content-Type": "application/octet-stream",
    },
    body: png,
  });
  expect(upload.status).toBe(503);
  expect(await upload.json()).toMatchObject({ error: { code: "product_logo_unavailable" } });
  expect(await api(seller.admin, "DELETE", `${path}/logo?${query}`)).toMatchObject({
    status: 200,
    body: { logo_url: null },
  });
  expect((await env.FILES.list({ prefix: `product-logos/${seller.sellerId}/` })).objects).toEqual(
    [],
  );
});
