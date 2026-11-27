import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, type Seller, seedSeller } from "./helpers";

const organizationId = "00000000-0000-4000-8000-000000000001";
const token = "polar_synthetic_connection_token";
const organizationUrl = `https://sandbox-api.polar.sh/v1/organizations/${organizationId}`;

let seller: Seller;
let brandId: string;

beforeEach(async () => {
  seller = await seedSeller();
  const brand = await api(seller.admin, "POST", "/v1/brands", {
    slug: "tax-fixture",
    name: "Tax fixture",
  });
  brandId = brand.body.id;
});

describe("dashboard price warnings", () => {
  const path = "/app/ops/connections.listPriceWarnings";

  it("returns only the seller's active Polar connections with a recorded inclusive policy", async () => {
    const support = await seedDashboardUser("support");
    const cookie = await signIn(support);
    await env.DB.prepare(
      "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_warning', ?, 'warning-fixture', 'Warning fixture')",
    )
      .bind(support.sellerId)
      .run();
    await env.DB.batch([
      ...[
        ["con_inclusive", "polar", "active", "inclusive"],
        ["con_exclusive", "polar", "active", "exclusive"],
        ["con_location", "polar", "active", "location"],
        ["con_unknown", "polar", "active", null],
        ["con_inactive", "polar", "legacy", "inclusive"],
        ["con_other_provider", "lemonsqueezy", "active", "inclusive"],
      ].map(([id, provider, state, behavior]) =>
        env.DB.prepare(
          "INSERT INTO connections (id, seller_id, brand_id, provider, mode, state, credentials, tax_behavior) VALUES (?, ?, 'brd_warning', ?, 'sandbox', ?, 'unused', ?)",
        ).bind(id, support.sellerId, provider, state, behavior),
      ),
      env.DB.prepare(
        "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials, tax_behavior) VALUES ('con_foreign', ?, ?, 'polar', 'sandbox', 'unused', 'inclusive')",
      ).bind(seller.sellerId, brandId),
    ]);

    const response = await dashboard(path, { cookie });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ connection_ids: ["con_inclusive"] });
    expect(
      (await api(seller.read, "GET", "/v1/connections")).body.connections[0],
    ).not.toHaveProperty("tax_behavior");
  });

  it("requires a seller session on the dashboard origin", async () => {
    const cookie = await signIn(await seedDashboardUser());
    expect((await dashboard(path)).status).toBe(401);
    expect(
      (await dashboard(path, { headers: { Authorization: `Bearer ${seller.admin}` } })).status,
    ).toBe(401);
    expect(
      (await dashboard(path, { cookie, headers: { Origin: "https://other.example" } })).status,
    ).toBe(404);
    expect((await dashboard(path, { cookie, host: env.API_ORIGIN })).status).toBe(404);
    expect((await dashboard(path, { cookie, body: "{" })).status).toBe(400);
    const response = await dashboard(path, { cookie });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connection_ids: [] });
  });
});
afterEach(() => vi.restoreAllMocks());

function create(provider: "polar" | "lemonsqueezy" = "polar") {
  return api(seller.admin, "POST", "/v1/connections", {
    brand: brandId,
    provider,
    mode: "sandbox",
    api_key: token,
    store_id: provider === "polar" ? organizationId : "0012345",
  });
}

function testConnection(id: string) {
  return api(seller.admin, "POST", `/v1/connections/${id}/test`);
}

function organization(behavior?: unknown, slug: unknown = "fixture-org") {
  return Response.json({
    id: organizationId,
    name: "Fixture organization",
    slug,
    default_tax_behavior: behavior,
  });
}

function policy(id: string) {
  return env.DB.prepare("SELECT tax_behavior, updated_at FROM connections WHERE id = ?")
    .bind(id)
    .first<{ tax_behavior: string | null; updated_at: string }>();
}

function storeSlug(id: string) {
  return env.DB.prepare("SELECT external_store_slug FROM connections WHERE id = ?")
    .bind(id)
    .first<string | null>("external_store_slug");
}

describe("connection tax behavior", () => {
  it.each([
    ["inclusive", "inclusive"],
    ["exclusive", "exclusive"],
    ["location", "location"],
    ["future-value", null],
    [null, null],
    [undefined, null],
    [false, null],
  ])("records Polar Organization behavior %s as %s at creation", async (behavior, stored) => {
    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe(organizationUrl);
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
      return organization(behavior);
    });
    const created = await create();
    expect(created.status, created.text).toBe(200);
    expect(created.body).not.toHaveProperty("tax_behavior");
    expect(created.text).not.toContain(token);
    expect(await policy(created.body.id)).toMatchObject({ tax_behavior: stored });
    expect(await storeSlug(created.body.id)).toBe("fixture-org");
    expect(provider.mock.calls).toHaveLength(1);
  });

  it.each([
    [null, null],
    ["", null],
    [42, null],
  ])(
    "stores Polar Organization slug %s as %s and keeps creation available",
    async (slug, stored) => {
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => organization("exclusive", slug));
      const created = await create();
      expect(created.status, created.text).toBe(200);
      expect(created.body).not.toHaveProperty("external_store_slug");
      expect(await storeSlug(created.body.id)).toBe(stored);
      expect(await policy(created.body.id)).toMatchObject({ tax_behavior: "exclusive" });
    },
  );

  it("stores a renamed Polar Organization slug when the connection is tested", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => organization("exclusive"));
    const created = await create();
    expect(await storeSlug(created.body.id)).toBe("fixture-org");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      organization("exclusive", "renamed-org"),
    );
    expect((await testConnection(created.body.id)).body).toMatchObject({ ok: true });
    expect(await storeSlug(created.body.id)).toBe("renamed-org");
  });

  it("creates a Polar connection before the store slug migration", async () => {
    await env.DB.prepare("ALTER TABLE connections DROP COLUMN external_store_slug").run();
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => organization("inclusive"));
      const created = await create();
      expect(created.status, created.text).toBe(200);
      expect(await policy(created.body.id)).toMatchObject({ tax_behavior: "inclusive" });
      expect((await api(seller.read, "GET", "/v1/connections")).body.connections).toHaveLength(1);
    } finally {
      await env.DB.prepare("ALTER TABLE connections ADD COLUMN external_store_slug TEXT").run();
    }
  });

  it("refreshes the location policy, then clears it on a successful read without evidence", async () => {
    const provider = vi.spyOn(globalThis, "fetch");
    provider.mockImplementationOnce(async () => organization("exclusive"));
    const created = await create();
    expect(created.status, created.text).toBe(200);
    provider.mockImplementationOnce(async () => organization("location"));
    const tested = await testConnection(created.body.id);
    expect(tested.status).toBe(200);
    expect(tested.body).toEqual({
      ok: true,
      store: { id: organizationId, name: "Fixture organization", url: null },
      error: null,
    });
    const before = await policy(created.body.id);
    expect(before).toMatchObject({ tax_behavior: "location" });

    provider.mockImplementationOnce(async () => organization("location"));
    expect((await testConnection(created.body.id)).body.ok).toBe(true);
    expect(await policy(created.body.id)).toEqual(before);

    provider.mockImplementationOnce(async () => organization());
    expect((await testConnection(created.body.id)).body.ok).toBe(true);
    expect(await policy(created.body.id)).toMatchObject({ tax_behavior: null });
  });

  it("checks only the Lemon Squeezy Store and leaves the policy unset", async () => {
    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.lemonsqueezy.com/v1/stores/0012345");
      expect(init?.method ?? "GET").toBe("GET");
      return Response.json({
        data: {
          type: "stores",
          id: "12345",
          attributes: { name: "Fixture store", tax_behavior: "inclusive", country: "GB" },
        },
      });
    });
    const created = await create("lemonsqueezy");
    expect(created.status, created.text).toBe(200);
    expect(await policy(created.body.id)).toMatchObject({ tax_behavior: null });
    expect(provider).not.toHaveBeenCalled();
    expect((await testConnection(created.body.id)).body).toEqual({
      ok: true,
      store: { id: "12345", name: "Fixture store", url: null },
      error: null,
    });
    expect(await policy(created.body.id)).toMatchObject({ tax_behavior: null });
    expect(provider.mock.calls).toHaveLength(1);
  });

  it.each([
    ["refused token", () => new Response(null, { status: 401 })],
    ["missing account", () => new Response(token, { status: 404 })],
    ["invalid JSON", () => new Response("not json")],
    [
      "wrong account",
      () => Response.json({ id: "other", name: "Other", default_tax_behavior: "inclusive" }),
    ],
    [
      "partial account",
      () => Response.json({ id: organizationId, default_tax_behavior: "inclusive" }),
    ],
    [
      "transport failure",
      () => {
        throw new TypeError("network failure");
      },
    ],
  ] as const)("keeps creation available and leaves policy unset on %s", async (_name, fail) => {
    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async () => fail());
    const created = await create();
    expect(created.status, created.text).toBe(200);
    expect(created.text).not.toContain(token);
    expect(await policy(created.body.id)).toMatchObject({ tax_behavior: null });
    expect(await storeSlug(created.body.id)).toBeNull();
    expect((await api(seller.read, "GET", "/v1/connections")).body.connections).toHaveLength(1);

    provider.mockImplementationOnce(async () => organization("exclusive"));
    expect((await testConnection(created.body.id)).body.ok).toBe(true);
    const before = await policy(created.body.id);
    expect(before).toMatchObject({ tax_behavior: "exclusive" });
    const tested = await testConnection(created.body.id);
    expect(tested.status).toBe(200);
    expect(tested.body).toMatchObject({ ok: false, store: null, error: expect.any(String) });
    expect(tested.text).not.toContain(token);
    expect(await policy(created.body.id)).toEqual(before);
  });

  it("allows exactly one concurrent create and preserves the duplicate response", async () => {
    const provider = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => organization("location"));
    const results = await Promise.all([create(), create()]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    const created = results.find(({ status }) => status === 200);
    expect(await policy(created?.body.id)).toMatchObject({ tax_behavior: "location" });
    expect((await api(seller.read, "GET", "/v1/connections")).body.connections).toHaveLength(1);
    provider.mockClear();
    expect((await create()).status).toBe(409);
    expect(provider.mock.calls).toHaveLength(0);
  });
});
