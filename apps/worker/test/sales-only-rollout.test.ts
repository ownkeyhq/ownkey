import { env } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { afterEach, expect, it, vi } from "vitest";
import { dashboard, signIn } from "./dashboard-keys";
import { api, type Json } from "./helpers";
import {
  deliverPolar,
  event,
  fakeProviders,
  licenseOfOrder,
  order,
  seedPolarWorld,
  subscription,
} from "./polar";

afterEach(() => vi.restoreAllMocks());

// A file of its own: the Worker remembers a column it has found, and no migration removes one.
it("sells licenses and reports them before the sales-only migration", async () => {
  fakeProviders();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  const world = await seedPolarWorld();
  const { sellerId } = world.seller;
  const userId = newId("usr");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(
      userId,
      `${userId}@example.test`,
    ),
    env.DB.prepare(
      "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
    ).bind(newId("sus"), sellerId, userId),
    // These objects arrived after the sales-only columns they reference.
    env.DB.prepare("DROP TRIGGER automation_payment_link"),
    env.DB.prepare("DROP TRIGGER automation_payment"),
    env.DB.prepare("DROP TRIGGER automation_refund"),
    env.DB.prepare("DROP TRIGGER automation_refund_correction"),
    env.DB.prepare("DROP VIEW automation_refund_details"),
    env.DB.prepare("DROP VIEW automation_payment_details"),
    env.DB.prepare("ALTER TABLE subscriptions DROP COLUMN plan_id"),
    env.DB.prepare("ALTER TABLE payments DROP COLUMN plan_id"),
    env.DB.prepare("ALTER TABLE products DROP COLUMN sales_only"),
  ]);
  const cookie = await signIn({ sellerId, userId });
  const op = async (name: string, body: Json = {}) =>
    (await (await dashboard(`/app/ops/${name}`, { cookie, body })).json()) as Json;
  const mapped = await env.DB.prepare(
    "SELECT external_product_id AS id FROM provider_prices WHERE plan_id = ?",
  )
    .bind(world.plan.id)
    .first<{ id: string }>();

  const { body: created } = await api(world.seller.admin, "POST", "/v1/products", {
    brand: world.brand.id,
    slug: "before",
    name: "Before",
  });
  expect(created.sales_only).toBe(false);
  expect(
    await api(world.seller.admin, "PATCH", `/v1/products/${created.id}`, { sales_only: true }),
  ).toMatchObject({ status: 503, body: { error: { code: "sales_only_unavailable" } } });

  const bought = order("ord_before", {
    product: mapped!.id,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    subscription: subscription("sub_before", { product: mapped!.id }),
  });
  await deliverPolar(world.connection, event("order.paid", bought));
  await deliverPolar(
    world.connection,
    event("order.refunded", { ...bought, refunded_amount: 100 }),
  );
  const license = await licenseOfOrder(world.seller.sellerId, "ord_before");
  const summary = await op("overview.summaryForDashboard", { basis: "sales" });
  expect(summary).toMatchObject({
    new_licenses: { count: 1 },
    top_products: [{ name: "Lazy Blocks Pro", amount: 4018 }],
  });
  expect((await op("overview.chart", { basis: "sales" })).products).toMatchObject([
    { name: "Lazy Blocks Pro", count: 1 },
  ]);
  const stats = await op("products.statsForDashboard", { basis: "sales" });
  expect(stats.products).toContainEqual(
    expect.objectContaining({ id: world.product.id, revenue: 4018, new_licenses: 1 }),
  );
  expect((await op("notifications.list")).notifications).toHaveLength(2);
  expect((await op("overview.attention")).brands_without_checkout).toEqual([]);
  const product = world.product.id;
  expect((await op("payments.listDashboard", { product })).payments).toMatchObject([
    { license_id: license.id, plan_id: null },
  ]);
  expect((await op("customers.listSummaries", { product })).customers).toMatchObject([
    { id: license.customer_id, status: "active", license_count: 1 },
  ]);
  const run_id = crypto.randomUUID();
  expect((await api(world.seller.admin, "POST", "/v1/exports", { run_id })).status).toBe(200);
  const customer = `/v1/customers/${license.customer_id}`;
  expect((await api(world.seller.read, "GET", `${customer}/subscriptions`)).body).toEqual({
    subscriptions: [],
  });
});
