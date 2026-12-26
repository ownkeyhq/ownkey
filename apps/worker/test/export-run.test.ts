import { env, SELF } from "cloudflare:test";
import { sellerExportNames, sellerExportSlot, sweepSellerExports } from "@ownkey/core";
import { assert, describe, expect, it } from "vitest";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, callTool, type Json, seedCatalog, seedSeller } from "./helpers";

function unzipStored(archive: ArrayBuffer) {
  const view = new DataView(archive);
  const end = archive.byteLength - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  let cursor = view.getUint32(end + 16, true);
  const entries = view.getUint16(end + 10, true);
  const decoder = new TextDecoder();
  const files = new Map<string, string>();
  for (let i = 0; i < entries; i++) {
    expect(view.getUint32(cursor, true)).toBe(0x02014b50);
    const nameSize = view.getUint16(cursor + 28, true);
    const name = decoder.decode(new Uint8Array(archive, cursor + 46, nameSize));
    const local = view.getUint32(cursor + 42, true);
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    expect(view.getUint16(local + 8, true)).toBe(0);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    files.set(
      name,
      decoder.decode(new Uint8Array(archive, start, view.getUint32(cursor + 24, true))),
    );
    cursor += 46 + nameSize + view.getUint16(cursor + 30, true) + view.getUint16(cursor + 32, true);
  }
  expect(cursor).toBe(end);
  return files;
}

describe("seller data export", () => {
  it("publishes JSON and CSV across pages and keeps other sellers and secrets out", async () => {
    const seller = await seedSeller("Export fixture");
    const other = await seedSeller("Separate fixture");
    const brand = `brd_${crypto.randomUUID()}`;
    const connection = `con_${crypto.randomUUID()}`;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO brands (id, seller_id, slug, name, account_url) VALUES (?, ?, 'fixture', 'Export brand', 'https://example.test/?token=fixture-private-url')",
      ).bind(brand, seller.sellerId),
      env.DB.prepare(
        "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials, webhook_secret) VALUES (?, ?, ?, 'polar', 'sandbox', 'fixture-private-credentials', 'fixture-private-webhook')",
      ).bind(connection, seller.sellerId, brand),
      env.DB.prepare(
        "INSERT INTO provider_events (id, seller_id, connection_id, external_event_id, type, status, received_at, body) VALUES (?, ?, ?, 'fixture-event', 'order.paid', 'processed', '2026-01-01T00:00:00Z', 'fixture-private-body')",
      ).bind(crypto.randomUUID(), seller.sellerId, connection),
      env.DB.prepare(`INSERT INTO webhook_endpoints (id, seller_id, api_key_id, events, url, secret)
        SELECT ?, seller_id, id, '["license.expired"]', 'fixture-private-callback', 'fixture-private-digest'
        FROM api_keys WHERE seller_id = ? LIMIT 1`).bind(crypto.randomUUID(), seller.sellerId),
      env.DB.prepare(
        `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 501)
         INSERT INTO customers (id, seller_id, email, name)
         SELECT ? || n, ?, printf('buyer-%03d@example.test', n), '=1+2' FROM seq`,
      ).bind(`cus_${crypto.randomUUID()}_`, seller.sellerId),
      env.DB.prepare(
        "INSERT INTO customers (id, seller_id, email) VALUES (?, ?, 'other@example.test')",
      ).bind(crypto.randomUUID(), other.sellerId),
    ]);
    const run_id = crypto.randomUUID();
    const result = await api(seller.admin, "POST", "/v1/exports", { run_id });
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    const path = new URL(result.body.json.api_url).pathname;
    const file = await api(seller.admin, "GET", path);
    expect(file.body).toMatchObject({
      version: 1,
      tables: {
        sellers: [expect.objectContaining({ id: seller.sellerId })],
        brands: [expect.objectContaining({ id: brand, account_url: null })],
        connections: [expect.objectContaining({ id: connection, mode: "sandbox" })],
      },
    });
    expect(file.body.tables.customers).toHaveLength(501);
    expect(file.body.tables.customers.at(-1)).toMatchObject({
      email: "buyer-501@example.test",
      name: "=1+2",
    });
    expect(file.text).not.toMatch(
      /other@example.test|fixture-private|credentials|webhook_secret|"hash":/,
    );
    const csvResponse = await SELF.fetch(result.body.csv.api_url, {
      headers: { Authorization: `Bearer ${seller.admin}` },
    });
    expect(csvResponse.status).toBe(200);
    expect(csvResponse.headers.get("Content-Type")).toBe("application/zip");
    const csv = unzipStored(await csvResponse.arrayBuffer());
    expect(csv.get("customers.csv")?.trimEnd().split("\r\n")).toHaveLength(502);
    expect(csv.get("customers.csv")).toContain('"buyer-501@example.test","\'=1+2"');
    expect(csv.get("customers.csv")).not.toContain("other@example.test");
    expect(csv.get("connections.csv")).not.toMatch(/credentials|webhook_secret|fixture-private/);
    expect(csv.get("provider_events.csv")).not.toContain("fixture-private-body");
    expect(csv.get("webhook_endpoints.csv")).toContain("license.expired");
    expect(csv.get("webhook_endpoints.csv")).not.toMatch(/fixture-private|api_key_id|secret|url/);
    expect(csv.get("metadata.csv")).toContain(result.body.export_started_at);
    expect((await api(other.admin, "GET", path)).status).toBe(404);
    expect((await api(seller.read, "GET", path)).status).toBe(403);
    expect((await api(null, "GET", path)).status).toBe(401);
    expect((await api(seller.read, "POST", "/v1/exports", { run_id })).status).toBe(403);
    const head = await api(seller.admin, "HEAD", path);
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
    expect(head.headers.get("Content-Length")).toBe(
      String(new TextEncoder().encode(file.text).length),
    );
    expect(head.headers.get("Cache-Control")).toBe("private, no-store");

    const second = await api(other.admin, "POST", "/v1/exports", { run_id });
    expect(second.status).toBe(200);
    const otherFile = await api(other.admin, "GET", path);
    expect(otherFile.body.tables.customers).toEqual([
      expect.objectContaining({ email: "other@example.test" }),
    ]);
    expect(otherFile.body.tables.connections).toEqual([]);
  });

  it("shares the completed run between REST and MCP and requires the seller's dashboard session", async () => {
    const owner = await seedDashboardUser("owner");
    const seller = await seedSeller();
    await env.DB.prepare("UPDATE seller_users SET seller_id = ? WHERE id = ?")
      .bind(seller.sellerId, owner.membershipId)
      .run();
    const cookie = await signIn({ ...owner, sellerId: seller.sellerId });
    const run_id = crypto.randomUUID();
    const response = await dashboard("/app/ops/export.run", { cookie, body: { run_id } });
    expect(response.status).toBe(200);
    const result = (await response.json()) as Json;
    const mcp = await callTool(seller.admin, "export_run", { run_id });
    expect(mcp.isError).toBe(false);
    expect(mcp.data).toEqual(result);

    const url = result.json.dashboard_url;
    const file = await SELF.fetch(url, { headers: { Cookie: cookie } });
    expect(file.status).toBe(200);
    expect(((await file.json()) as Json).tables.sellers).toEqual([
      expect.objectContaining({ id: seller.sellerId }),
    ]);
    expect((await SELF.fetch(url)).status).toBe(401);
    await env.DB.prepare("UPDATE seller_users SET role = 'support' WHERE id = ?")
      .bind(owner.membershipId)
      .run();
    expect((await SELF.fetch(url, { headers: { Cookie: cookie } })).status).toBe(403);
  });

  it("refuses an expired run and removes old artifacts without deleting other R2 files", async () => {
    const seller = await seedSeller();
    const run_id = crypto.randomUUID();
    const start = Date.now() - 26 * 60 * 60 * 1000;
    const now = () => new Date(start);
    const slot = sellerExportSlot(env.FILES, seller.sellerId, run_id);
    const lease = await slot.acquire(60_000, now);
    assert(lease.status === "acquired");
    const keys = slot.keys(lease.attemptId);
    const digest = "a".repeat(64);
    for (const key of [keys.json, keys.csv]) await env.FILES.put(key, "old");
    const manifest = slot.validateReady(
      {
        version: 1,
        export_started_at: now().toISOString(),
        export_finished_at: now().toISOString(),
        completed_at: now().toISOString(),
        expires_at: new Date(start + 24 * 60 * 60 * 1000).toISOString(),
        files: {
          [sellerExportNames.json]: { key: keys.json, bytes: 3, parts: 1, sha256: digest },
          [sellerExportNames.csv]: { key: keys.csv, bytes: 3, parts: 1, sha256: digest },
        },
      },
      lease.attemptId,
    );
    expect((await lease.publish(manifest)).status).toBe("published");
    expect((await api(seller.admin, "GET", `/v1/exports/${run_id}/json`)).status).toBe(404);
    const retry = await api(seller.admin, "POST", "/v1/exports", { run_id });
    expect(retry.body.error.code).toBe("expired");

    const unrelated = `test-releases/${crypto.randomUUID()}.zip`;
    await env.FILES.put(unrelated, "keep");
    await sweepSellerExports(env.FILES, new Date());
    expect(await env.FILES.head(keys.json)).not.toBeNull();
    await sweepSellerExports(env.FILES, new Date(Date.now() + 26 * 60 * 60 * 1000));
    expect(await env.FILES.head(keys.json)).toBeNull();
    expect(await env.FILES.head(keys.csv)).toBeNull();
    expect(await env.FILES.head(unrelated)).not.toBeNull();
  });
});

it("completes both multipart files for a release history larger than a single R2 part", async () => {
  const seller = await seedSeller();
  const { product } = await seedCatalog(seller);
  await env.DB.prepare(
    `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 300)
     INSERT INTO releases (id, seller_id, product_id, version, channel, released_at, notes)
     SELECT ? || n, ?, ?, '1.0.' || n, 'stable', '2026-01-01T00:00:00Z', printf('%018000d', n) FROM seq`,
  )
    .bind(`rel_${crypto.randomUUID()}_`, seller.sellerId, product.id)
    .run();
  const run_id = crypto.randomUUID();
  expect((await api(seller.admin, "POST", "/v1/exports", { run_id })).status).toBe(200);
  const slot = await sellerExportSlot(env.FILES, seller.sellerId, run_id).readReady();
  assert(slot);
  expect(slot.files[sellerExportNames.json].parts).toBe(2);
  expect(slot.files[sellerExportNames.csv].parts).toBe(2);
  const file = await api(seller.admin, "GET", `/v1/exports/${run_id}/json`);
  expect(file.body.tables.releases).toHaveLength(300);
  expect(file.body.tables.releases.at(-1)).toMatchObject({ version: "1.0.300" });
});
