import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import backfill from "../../../scripts/backfill-customer-countries.sql?raw";
import { seedDashboardUser } from "./dashboard-keys";

it("backfills only empty profiles with a linked and unambiguous provider country", async () => {
  const { sellerId } = await seedDashboardUser();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_geo', ?, 'geo', 'Synthetic brand')",
    ).bind(sellerId),
    ...[
      ["con_geo_ls", "lemonsqueezy"],
      ["con_geo_pol", "polar"],
    ].map(([id, provider]) =>
      env.DB.prepare(
        "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES (?, ?, 'brd_geo', ?, 'live', 'unused')",
      ).bind(id, sellerId, provider),
    ),
    ...[
      ["polar", ""],
      ["lemon", null],
      ["known", "AU"],
      ["conflict", null],
      ["test", null],
      ["unlinked", null],
    ].flatMap(([id, country]) => [
      env.DB.prepare(
        "INSERT INTO customers (id, seller_id, email, country) VALUES (?, ?, ?, ?)",
      ).bind(`cus_${id}`, sellerId, `${id}@example.test`, country),
      env.DB.prepare(
        "INSERT INTO customer_accounts (id, seller_id, customer_id, connection_id, external_customer_id) VALUES (?, ?, ?, ?, ?)",
      ).bind(`cac_${id}`, sellerId, `cus_${id}`, id === "polar" ? "con_geo_pol" : "con_geo_ls", id),
    ]),
    env.DB.prepare(
      `INSERT INTO payments (id, seller_id, connection_id, customer_id, external_payment_id, kind, amount, currency, paid_at)
       VALUES ('pay_geo', ?, 'con_geo_pol', 'cus_polar', 'polar-order', 'new', 4900, 'USD', '2026-11-01T00:00:00.000Z')`,
    ).bind(sellerId),
  ]);
  const events = [
    {
      connection: "con_geo_pol",
      type: "order.paid",
      body: {
        type: "order.paid",
        data: {
          id: "polar-order",
          billing_address: { country: " de " },
          customer: { id: "polar" },
        },
      },
    },
    ...[
      { id: "lemon", country: "GB" },
      { id: "known", country: "US" },
      { id: "conflict", country: "FR" },
      { id: "conflict", country: "JP" },
      { id: "test", country: "BR", testMode: true },
      { id: "unlinked", country: "ZZ" },
      { id: "elsewhere", country: "CA" },
    ].map(({ id, country, testMode }) => ({
      connection: "con_geo_ls",
      type: "customer_updated",
      body: {
        meta: { event_name: "customer_updated", test_mode: testMode },
        data: { type: "customers", id, attributes: { country } },
      },
    })),
  ];
  await env.DB.batch(
    events.map(({ connection, type, body }, index) =>
      env.DB.prepare(
        "INSERT INTO provider_events (id, seller_id, connection_id, external_event_id, type, status, body, received_at) VALUES (?, ?, ?, ?, ?, 'processed', ?, '2026-11-01T00:00:00.000Z')",
      ).bind(`evt_geo_${index}`, sellerId, connection, `geo_${index}`, type, JSON.stringify(body)),
    ),
  );

  expect((await env.DB.prepare(backfill).run()).meta.changes).toBe(2);
  expect(
    (
      await env.DB.prepare("SELECT id, country FROM customers WHERE seller_id = ? ORDER BY id")
        .bind(sellerId)
        .all()
    ).results,
  ).toEqual([
    { id: "cus_conflict", country: null },
    { id: "cus_known", country: "AU" },
    { id: "cus_lemon", country: "GB" },
    { id: "cus_polar", country: "DE" },
    { id: "cus_test", country: null },
    { id: "cus_unlinked", country: null },
  ]);
  expect((await env.DB.prepare(backfill).run()).meta.changes).toBe(0);
});
