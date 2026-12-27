import { env } from "cloudflare:test";
import { generateApiKey, hashApiKey } from "@ownkey/core";
import { beforeAll, describe, expect, it } from "vitest";
import { api, mcp, type Seller, seedSeller } from "./helpers";

let seller: Seller;
let other: Seller;
beforeAll(async () => {
  seller = await seedSeller();
  other = await seedSeller("Other");
});

describe("secret key authentication on /v1 and /mcp", () => {
  it.each([
    ["no key", null, "missing_key"],
    ["a malformed key", "ok_test_short", "invalid_key"],
    ["an unknown key", generateApiKey("test"), "invalid_key"],
    ["a production key on staging", generateApiKey("live"), "wrong_key_mode"],
  ])("refuses %s with 401", async (_case, key, code) => {
    const rest = await api(key, "GET", "/v1/brands");
    expect(rest.status).toBe(401);
    expect(rest.body.error.code).toBe(code);
    const tools = await mcp(key, "tools/list");
    expect(tools.status).toBe(401);
    expect(tools.body.error.code).toBe(code);
  });

  it("refuses a Basic or empty Authorization header", async () => {
    for (const header of ["Basic abc", "Bearer", "Bearer  ", `bearer${seller.admin}`]) {
      const res = await api(null, "GET", "/v1/brands", undefined, { Authorization: header });
      expect(res.status).toBe(401);
    }
  });

  it("accepts a valid key and refuses it once revoked", async () => {
    const created = await api(seller.admin, "POST", "/v1/api-keys", { name: "ci", scope: "read" });
    expect(created.status).toBe(200);
    expect(created.body.key).toMatch(/^ok_test_[0-9a-hjkmnp-tv-z]{32}$/);
    expect(created.body.prefix).toBe(created.body.key.slice(0, 12));
    expect((await api(created.body.key, "GET", "/v1/brands")).status).toBe(200);

    const revoked = await api(seller.admin, "POST", `/v1/api-keys/${created.body.id}/revoke`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.revoked_at).not.toBeNull();
    const after = await api(created.body.key, "GET", "/v1/brands");
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe("invalid_key");
  });

  it.each(["automation_read", "automation_write"])(
    "isolates %s from other APIs, sessions and sellers",
    async (scope) => {
      const path = "/v1/automation/connection";
      const created = await api(seller.admin, "POST", "/v1/api-keys", { name: "Zapier", scope });
      expect(created.status).toBe(200);
      const { key, id } = created.body;
      const connection = await api(key, "GET", path);
      expect(connection.headers.get("cache-control")).toBe("no-store");
      expect(connection.body).toEqual({ seller_name: "nK", mode: "test", scope });
      expect(
        await env.DB.prepare("SELECT last_used_at FROM api_keys WHERE id = ?")
          .bind(id)
          .first("last_used_at"),
      ).toBeNull();
      for (const ordinary of [seller.admin, seller.read, other.admin]) {
        expect((await api(ordinary, "GET", path)).status).toBe(403);
      }
      expect((await mcp(key, "tools/list")).status).toBe(403);
      expect((await api(key, "GET", "/v1/licenses")).status).toBe(403);
      expect(
        (await api(key, "POST", "/v1/api-keys", { name: "Admin", scope: "admin" })).status,
      ).toBe(403);
      expect((await api(other.admin, "POST", `/v1/api-keys/${id}/revoke`)).status).toBe(404);
      expect((await api(key, "GET", path)).status).toBe(200);
      expect((await api(seller.admin, "POST", `/v1/api-keys/${id}/revoke`)).status).toBe(200);
      expect((await api(key, "GET", path)).status).toBe(401);
    },
  );

  it("writes last_used_at on first use and not again within the hour", async () => {
    const created = await api(seller.admin, "POST", "/v1/api-keys", {
      name: "touch",
      scope: "read",
    });
    await api(created.body.key, "GET", "/v1/brands");
    const first = await env.DB.prepare("SELECT last_used_at, updated_at FROM api_keys WHERE id = ?")
      .bind(created.body.id)
      .first<{ last_used_at: string; updated_at: string }>();
    expect(first?.last_used_at).not.toBeNull();
    expect(first?.updated_at).toBe(first?.last_used_at);
    await api(created.body.key, "GET", "/v1/brands");
    const second = await env.DB.prepare("SELECT last_used_at FROM api_keys WHERE id = ?")
      .bind(created.body.id)
      .first<{ last_used_at: string }>();
    expect(second?.last_used_at).toBe(first?.last_used_at);
  });

  it("lists and revokes a stored proxy key without granting seller access", async () => {
    const id = "apk_stored_proxy";
    const key = generateApiKey("test");
    await env.DB.prepare(
      "INSERT INTO api_keys (id, seller_id, name, prefix, hash, scope) VALUES (?, ?, 'Stored proxy', ?, ?, 'proxy')",
    )
      .bind(id, seller.sellerId, key.slice(0, 12), await hashApiKey(key))
      .run();

    const list = await api(seller.admin, "GET", "/v1/api-keys");
    expect(list.status).toBe(200);
    expect(list.body.api_keys).toContainEqual(
      expect.objectContaining({ id, scope: "proxy", revoked_at: null }),
    );
    expect((await api(key, "GET", "/v1/brands")).status).toBe(403);
    expect((await mcp(key, "tools/list")).status).toBe(403);
    expect(
      (await api(seller.read, "POST", "/v1/api-keys", { name: "New proxy", scope: "proxy" }))
        .status,
    ).toBe(403);
    expect((await api(other.admin, "POST", `/v1/api-keys/${id}/revoke`)).status).toBe(404);

    const revoked = await api(seller.admin, "POST", `/v1/api-keys/${id}/revoke`);
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({ id, scope: "proxy", revoked_at: expect.any(String) });
    const after = await api(seller.admin, "GET", "/v1/api-keys");
    expect(after.status).toBe(200);
    expect(after.body.api_keys).toContainEqual(revoked.body);
    expect((await api(key, "GET", "/v1/brands")).status).toBe(401);
  });

  it("keeps each seller's rows to its own keys", async () => {
    await api(seller.admin, "POST", "/v1/brands", {
      slug: "visual-portfolio",
      name: "Visual Portfolio",
    });
    expect((await api(other.admin, "GET", "/v1/brands/visual-portfolio")).status).toBe(404);
    expect((await api(other.admin, "GET", "/v1/brands")).body.brands).toEqual([]);
    const revokeOther = await api(other.admin, "POST", "/v1/api-keys/apk_admin1/revoke");
    expect(revokeOther.status).toBe(404);
    expect((await api(seller.admin, "GET", "/v1/brands")).status).toBe(200);
  });

  it("answers an unknown /v1 path with 401 before a key and 404 after", async () => {
    expect((await api(null, "GET", "/v1/nope")).status).toBe(401);
    expect((await api(seller.admin, "GET", "/v1/nope")).status).toBe(404);
  });
});
