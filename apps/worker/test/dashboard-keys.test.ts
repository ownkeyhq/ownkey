import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { dashboard, keyInput, keyPath, keyRows, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, type Json } from "./helpers";

const start = new Date("2026-11-19T12:00:00.000Z");
const freshnessMs = 15 * 60 * 1000;
afterEach(() => vi.useRealTimers());

it("allows admin and owner creation through the last millisecond, requires a new link at exactly 15 minutes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  const owner = await seedDashboardUser("owner");
  const admin = await seedDashboardUser("admin");
  const ownerCookie = await signIn(owner);
  const adminCookie = await signIn(admin);

  vi.setSystemTime(start.getTime() + freshnessMs - 1);
  const created = await dashboard(`${keyPath}create`, {
    cookie: ownerCookie,
    body: { name: "商".repeat(120), scope: "admin" },
  });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ name: "商".repeat(120), scope: "admin" });

  vi.setSystemTime(start.getTime() + freshnessMs);
  for (const [sellerId, cookie] of [
    [owner.sellerId, ownerCookie],
    [admin.sellerId, adminCookie],
  ] as const) {
    const before = await keyRows(sellerId);
    const stale = await dashboard(`${keyPath}create`, {
      cookie,
      body: { ...keyInput, sessionCreatedAt: new Date().toISOString() },
    });
    expect(stale.status).toBe(403);
    expect(stale.headers.get("cache-control")).toBe("no-store");
    expect(await stale.json()).toMatchObject({ error: { code: "fresh_session_required" } });
    expect(await keyRows(sellerId)).toEqual(before);
    expect((await dashboard(`${keyPath}list`, { cookie })).status).toBe(200);
  }
  const newCookie = await signIn(admin);
  const recovered = await dashboard(`${keyPath}create`, { cookie: newCookie, body: keyInput });
  expect(recovered.status).toBe(200);
  expect(await api(((await recovered.json()) as Json).key, "GET", "/v1/brands")).toMatchObject({
    status: 200,
    body: { brands: [] },
  });
});

it("keeps an expired or ended session and a removed seller membership from writing keys", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  const owner = await seedDashboardUser();
  const expired = await signIn(owner);
  vi.setSystemTime(start.getTime() + 7 * 24 * 60 * 60 * 1000);
  const ended = await signIn(owner);
  expect((await dashboard("/app/session", { cookie: ended, method: "DELETE" })).status).toBe(200);
  for (const cookie of [expired, ended]) {
    const result = await dashboard(`${keyPath}create`, { cookie, body: keyInput });
    expect(result.status).toBe(401);
    expect(await result.json()).toMatchObject({ error: { code: "signed_out" } });
  }
  const removed = await signIn(owner);
  await env.DB.prepare("DELETE FROM seller_users WHERE id = ?").bind(owner.membershipId).run();
  expect((await dashboard(`${keyPath}create`, { cookie: removed, body: keyInput })).status).toBe(
    401,
  );
  expect(await keyRows(owner.sellerId)).toEqual([]);
});

it("refuses issuance when sign-out completes while the request body is arriving", async () => {
  const owner = await seedDashboardUser();
  const cookie = await signIn(owner);
  let signOutStatus: number | undefined;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        signOutStatus = (await dashboard("/app/session", { method: "DELETE", cookie })).status;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(keyInput)));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const creating = await dashboard(`${keyPath}create`, { cookie, body });
  expect(signOutStatus).toBe(200);
  expect(creating.status).toBe(401);
  expect(await keyRows(owner.sellerId)).toEqual([]);
});

it("keeps support sessions from listing, issuing or revoking, and scopes owner writes to their seller", async () => {
  const owner = await seedDashboardUser();
  const foreign = await seedDashboardUser();
  const support = await seedDashboardUser("support");
  const ownerCookie = await signIn(owner);
  const foreignCookie = await signIn(foreign);
  const supportCookie = await signIn(support);
  const response = await dashboard(`${keyPath}create`, { cookie: ownerCookie, body: keyInput });
  expect(response.status).toBe(200);
  const created = (await response.json()) as Json;
  const before = await keyRows(owner.sellerId);
  const revoke = { api_key: created.id };

  for (const [operation, body] of Object.entries({ create: keyInput, list: {}, revoke })) {
    const denied = await dashboard(keyPath + operation, { cookie: supportCookie, body });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "forbidden" } });
  }
  const list = await dashboard(`${keyPath}list`, { cookie: foreignCookie });
  expect(await list.json()).toEqual({ api_keys: [] });
  expect(
    (await dashboard(`${keyPath}revoke`, { cookie: foreignCookie, body: revoke })).status,
  ).toBe(404);
  expect(await keyRows(owner.sellerId)).toEqual(before);
  expect(await keyRows(foreign.sellerId)).toEqual([]);
  expect(await keyRows(support.sellerId)).toEqual([]);
});

it("does not grant write access to an unrecognized dashboard membership role", async () => {
  const owner = await seedDashboardUser();
  const cookie = await signIn(owner);
  await env.DB.prepare("UPDATE seller_users SET role = 'unknown' WHERE id = ?")
    .bind(owner.membershipId)
    .run();
  expect((await dashboard(`${keyPath}create`, { cookie, body: keyInput })).status).toBe(401);
  expect(await keyRows(owner.sellerId)).toEqual([]);
});

it("retains a revoked key's metadata and rejects the revoked key without touching its row", async () => {
  const owner = await seedDashboardUser();
  const cookie = await signIn(owner);
  const response = await dashboard(`${keyPath}create`, {
    cookie,
    body: { ...keyInput, scope: "admin" },
  });
  expect(response.status).toBe(200);
  const created = (await response.json()) as Json;
  const body = { api_key: created.id };
  const revoked = await dashboard(`${keyPath}revoke`, { cookie, body });
  expect(revoked.status).toBe(200);
  const metadata = (await revoked.json()) as Json;
  expect(metadata).toMatchObject({
    id: created.id,
    revoked_at: expect.any(String),
    last_used_at: null,
  });
  expect(metadata).not.toHaveProperty("key");
  expect((await dashboard(`${keyPath}revoke`, { cookie, body })).status).toBe(200);
  expect(await (await dashboard(`${keyPath}list`, { cookie })).json()).toEqual({
    api_keys: [metadata],
  });
  const before = await keyRows(owner.sellerId);
  expect(await api(created.key, "POST", "/v1/api-keys", keyInput)).toMatchObject({
    status: 401,
    body: { error: { code: "invalid_key" } },
  });
  expect(await keyRows(owner.sellerId)).toEqual(before);
});

it("rejects unsupported dashboard inputs and an unavailable server binding without creating a row", async () => {
  const owner = await seedDashboardUser();
  const cookie = await signIn(owner);
  for (const [body, status, code] of [
    [undefined, 400, "invalid_input"],
    ["{", 400, "invalid_json"],
    [{ ...keyInput, name: "商".repeat(121) }, 400, "invalid_input"],
    [{ ...keyInput, scope: "owner" }, 400, "invalid_input"],
    [" ".repeat(1_000_001), 413, "too_large"],
  ] as const) {
    const result = await dashboard(`${keyPath}create`, { cookie, body });
    expect(result.status).toBe(status);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toMatchObject({ error: { code } });
  }
  const failed = await dashboard(`${keyPath}create`, {
    cookie,
    body: keyInput,
    bindings: { ...env, DOWNLOAD_HMAC_KEY: "" },
  });
  expect(failed.status).toBe(500);
  expect(await failed.json()).toEqual({
    error: { code: "misconfigured", message: "The server is missing a required secret" },
  });
  expect(await keyRows(owner.sellerId)).toEqual([]);
  expect((await dashboard(`${keyPath}create`, { cookie, body: keyInput })).status).toBe(200);
  expect(await keyRows(owner.sellerId)).toHaveLength(1);
});
