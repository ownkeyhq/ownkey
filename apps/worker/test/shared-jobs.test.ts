import { env } from "cloudflare:test";
import { queueAutomation, sweepStorageReservations } from "@ownkey/core";
import { afterEach, expect, it, vi } from "vitest";
import { suffixed } from "../../../packages/core/src/releases/choose";
import { backgroundContext } from "../src/background";
import worker from "../src/index";
import { createFixtureConnection, seedCatalog, seedSeller } from "./helpers";
import { fakeProviders, polarSecret, polarToken, seedPolarWorld } from "./polar";

afterEach(() => vi.restoreAllMocks());
const statusOf = (table: string, id: string) =>
  env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<Record<string, unknown>>();

it("queues a delivery of every seller when one has a long line", async () => {
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const line = async (label: string, count: number, at: string) => {
    const { sellerId } = await seedSeller(label);
    const id = (kind: string) => `${kind}_${sellerId.slice(4)}`;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO webhook_endpoints (id, seller_id, url, secret, events) VALUES (?, ?, '', '', '[]')",
      ).bind(id("whe"), sellerId),
      env.DB.prepare(
        "INSERT INTO automation_events (id, seller_id, event, payload) VALUES (?, ?, 'customer.created', '{}')",
      ).bind(id("evt"), sellerId),
      ...Array.from({ length: count }, (_, i) =>
        env.DB.prepare(
          `INSERT INTO webhook_deliveries (id, seller_id, endpoint_id, event, event_id, status, created_at)
            VALUES (?, ?, ?, 'customer.created', ?, 'pending', ?)`,
        ).bind(`${id("whd")}${i}`, sellerId, id("whe"), id("evt"), at),
      ),
    ]);
    return `${id("whd")}0`;
  };
  await line("Long line", 90, "2026-01-01T00:00:00.000Z");
  const last = await line("One delivery", 1, "2026-01-02T00:00:00.000Z");
  await queueAutomation(
    backgroundContext(env, "", () => undefined),
    null,
  );
  expect(await statusOf("webhook_deliveries", last)).toMatchObject({ status: "queued" });
  const { results } = await env.DB.prepare(
    "SELECT id FROM webhook_deliveries WHERE status = 'queued'",
  ).all();
  expect(results).toHaveLength(40);
});

it("clears expired uploads of every seller while files of one cannot be cleared", async () => {
  const expire = async (label: string, count: number, at: string, key: string) => {
    const seller = await seedSeller(label);
    const { product } = await seedCatalog(seller);
    const id = `ast_${seller.sellerId.slice(4)}`;
    await env.DB.batch(
      Array.from({ length: count }, (_, i) =>
        env.DB.prepare(
          `INSERT INTO storage_reservations (id, seller_id, product_id, r2_key, size, expires_at)
            VALUES (?, ?, ?, ?, 1, ?)`,
        ).bind(
          `${id}${i}`,
          seller.sellerId,
          product.id,
          `${seller.sellerId}/assets/${key}${i}`,
          at,
        ),
      ),
    );
    return `${id}0`;
  };
  const stuck = await expire("Stuck", 120, "2026-01-01T00:00:00.000Z", "x".repeat(1100));
  const other = await expire("Other", 1, "2026-01-02T00:00:00.000Z", "file");
  await expect(sweepStorageReservations(env.DB, env.FILES)).rejects.toThrow();
  expect(await statusOf("storage_reservations", other)).toBeNull();
  // A file that failed waits its turn again and keeps its quota until then.
  const waiting = await statusOf("storage_reservations", stuck);
  expect(Date.parse(String(waiting?.expires_at))).toBeGreaterThan(Date.now() + 50 * 60_000);
  await env.DB.prepare("DELETE FROM storage_reservations").run();
});

it("keeps the name of a plan's file within the length a release accepts", () => {
  expect(suffixed("plugin.zip", "Agency & Co")).toBe("plugin-agency-co.zip");
  const long = suffixed(`${"p".repeat(196)}.zip`, "plan ".repeat(200));
  expect(long).toHaveLength(200);
  expect(long).toMatch(/^p+-plan-plan.*\.zip$/);
});

it("checks the disputes of more Polar connections than one run can ask, in turns", async () => {
  const world = await seedPolarWorld();
  fakeProviders();
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
  for (let i = 0; i < 45; i++) {
    const created = await createFixtureConnection(world.seller.admin, {
      brand: world.brand.id,
      provider: "polar",
      mode: "sandbox",
      api_key: polarToken,
      store_id: crypto.randomUUID(),
      webhook_secret: polarSecret,
    });
    expect(created.status).toBe(200);
  }
  const polled = async () =>
    env.DB.prepare(
      `SELECT count(note) AS polled, count(*) AS watched FROM external_refs
        WHERE kind = 'polar_dispute_cutoff'`,
    ).first();
  const run = () =>
    worker.scheduled({ cron: "*/10 * * * *", scheduledTime: Date.now(), noRetry() {} }, env);
  await run();
  const first = await polled();
  await run();
  // A dispute opened before a connection's first turn is still a new one.
  expect(first).toEqual({ polled: 40, watched: 46 });
  expect(await polled()).toEqual({ polled: 46, watched: 46 });
});
