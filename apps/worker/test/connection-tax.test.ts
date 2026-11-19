import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

function organization(behavior?: unknown) {
  return Response.json({
    id: organizationId,
    name: "Fixture organization",
    default_tax_behavior: behavior,
  });
}

function policy(id: string) {
  return env.DB.prepare("SELECT tax_behavior, updated_at FROM connections WHERE id = ?")
    .bind(id)
    .first<{ tax_behavior: string | null; updated_at: string }>();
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
    expect(provider.mock.calls).toHaveLength(1);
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
    expect((await testConnection(created.body.id)).body).toEqual({
      ok: true,
      store: { id: "12345", name: "Fixture store", url: null },
      error: null,
    });
    expect(await policy(created.body.id)).toMatchObject({ tax_behavior: null });
    expect(provider.mock.calls).toHaveLength(2);
  });

  it.each([
    ["refused token", () => new Response(null, { status: 401 }), "provider_unauthorized"],
    ["missing account", () => new Response(token, { status: 404 }), "provider_error"],
    ["invalid JSON", () => new Response("not json"), "provider_error"],
    [
      "wrong account",
      () => Response.json({ id: "other", name: "Other", default_tax_behavior: "inclusive" }),
      "provider_error",
    ],
    [
      "partial account",
      () => Response.json({ id: organizationId, default_tax_behavior: "inclusive" }),
      "provider_error",
    ],
    [
      "transport failure",
      () => {
        throw new TypeError("network failure");
      },
      "provider_error",
    ],
  ] as const)("leaves no partial write on %s", async (_name, fail, code) => {
    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async () => fail());
    const rejected = await create();
    expect(rejected.status).toBe(502);
    expect(rejected.body.error.code).toBe(code);
    expect(rejected.text).not.toContain(token);
    expect((await api(seller.read, "GET", "/v1/connections")).body.connections).toEqual([]);

    provider.mockImplementationOnce(async () => organization("exclusive"));
    const created = await create();
    expect(created.status, created.text).toBe(200);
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
