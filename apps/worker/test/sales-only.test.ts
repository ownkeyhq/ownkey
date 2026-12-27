import { env } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dashboard, signIn } from "./dashboard-keys";
import { api, type Json } from "./helpers";
import {
  deliverPolar,
  event,
  fakeProviders,
  licenseOfOrder,
  order,
  type PolarWorld,
  seedPolarWorld,
  subscription,
} from "./polar";

const day = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * day).toISOString();

let world: PolarWorld;
let polar: ReturnType<typeof fakeProviders>;
let cookie: string;
let sales: { product: Json; plan: Json; polarProduct: string };
let licensedPolarProduct: string;
let seq = 0;

async function op(name: string, body: Json = {}) {
  const response = await dashboard(`/app/ops/${name}`, { cookie, body });
  return (await response.json()) as Json;
}

async function rows(query: string, ...params: unknown[]) {
  return (
    await env.DB.prepare(query)
      .bind(...params)
      .all<Json>()
  ).results;
}

const paymentRow = async (orderId: string) =>
  (
    await rows(
      "SELECT * FROM payments WHERE connection_id = ? AND external_payment_id = ?",
      world.connection,
      orderId,
    )
  )[0];
const count = async (table: string) =>
  (await rows(`SELECT count(*) AS n FROM ${table} WHERE seller_id = ?`, world.seller.sellerId))[0]
    ?.n;
const kinds = async () =>
  (
    await rows(
      "SELECT kind FROM notifications WHERE seller_id = ? ORDER BY kind",
      world.seller.sellerId,
    )
  ).map(({ kind }) => kind);
const subscriptionRow = async (id: string) =>
  (await rows("SELECT * FROM subscriptions WHERE external_subscription_id = ?", id))[0];

async function mapPlan(product: Json, name: string, polarProduct: string) {
  const plan = (
    await api(world.seller.admin, "POST", "/v1/plans", {
      product: product.id,
      name,
      activation_limit: 1,
      interval: "month",
      price_amount: 1900,
      renewal_amount: 1900,
      currency: "USD",
    })
  ).body;
  const mapped = await api(world.seller.admin, "POST", `/v1/plans/${plan.id}/provider-prices`, {
    connection_id: world.connection,
    kind: "new",
    amount: 1900,
    currency: "USD",
    external_product_id: polarProduct,
    external_price_id: `price-${polarProduct}`,
  });
  expect(mapped.status).toBe(200);
  return plan;
}

async function createProduct(name: string, fields: Json = {}) {
  seq += 1;
  const created = await api(world.seller.admin, "POST", "/v1/products", {
    brand: world.brand.id,
    slug: `sales-${seq}`,
    name,
    ...fields,
  });
  expect(created.status).toBe(200);
  return created.body;
}

const sale = (id: string, fields: Parameters<typeof order>[1] = {}) =>
  order(id, { product: sales.polarProduct, net: 1900, createdAt: ago(0.001), ...fields });
const deliver = (type: string, data: Json) => deliverPolar(world.connection, event(type, data));

beforeEach(async () => {
  polar = fakeProviders();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  world = await seedPolarWorld();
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
  ]);
  cookie = await signIn({ sellerId, userId });
  const product = await createProduct("Poise", { sales_only: true });
  const polarProduct = `prod-poise-${seq}`;
  sales = { product, polarProduct, plan: await mapPlan(product, "Pro", polarProduct) };
  licensedPolarProduct = (
    await rows(
      "SELECT external_product_id AS id FROM provider_prices WHERE plan_id = ?",
      world.plan.id,
    )
  )[0]?.id;
});

afterEach(() => vi.restoreAllMocks());

describe("a sales-only product beside a licensed one", () => {
  it("rule-20 records the sale and its notification without a license or an email", async () => {
    await deliver("order.paid", sale("ord_sale", { subscription: sub("sub_sale") }));
    expect(await paymentRow("ord_sale")).toMatchObject({
      kind: "new",
      license_id: null,
      plan_id: sales.plan.id,
      imported_at: null,
    });
    expect([await count("licenses"), await count("emails")]).toEqual([0, 0]);
    expect((await op("notifications.list")).notifications).toMatchObject([
      { kind: "sale", body: "Poise - Pro · buyer@example.com" },
    ]);

    await deliver(
      "order.paid",
      order("ord_licensed", { product: licensedPolarProduct, createdAt: ago(0.001) }),
    );
    const license = await licenseOfOrder(world.seller.sellerId, "ord_licensed");
    expect(license.product_id).toBe(world.product.id);
    expect(await paymentRow("ord_licensed")).toMatchObject({
      license_id: license.id,
      plan_id: null,
    });

    await deliver("order.paid", order("ord_unmapped", { product: "prod-unknown" }));
    expect(await paymentRow("ord_unmapped")).toBeUndefined();
    expect(
      await rows(
        "SELECT error FROM provider_events WHERE seller_id = ? AND status = 'failed'",
        world.seller.sellerId,
      ),
    ).toMatchObject([{ error: expect.stringContaining("has no plan") }]);
  });

  it("counts the sale for its product and leaves it out of new licenses", async () => {
    await deliver("order.paid", sale("ord_stats"));
    await deliver(
      "order.paid",
      order("ord_key", { product: licensedPolarProduct, createdAt: ago(0.001) }),
    );
    const summary = await op("overview.summaryForDashboard", { basis: "sales" });
    expect(summary.new_licenses.count).toBe(1);
    expect(summary.top_products).toMatchObject([
      { name: "Lazy Blocks Pro", amount: 4118, new_licenses: 1, sales_only: false },
      { name: "Poise", amount: 1900, new_licenses: 0, sales_only: true },
    ]);
    const chart = await op("overview.chart", { basis: "sales" });
    expect(chart.products).toMatchObject([
      { name: "Lazy Blocks Pro", count: 1, new_licenses: 1 },
      { name: "Poise", amount: 1900, count: 1, new_licenses: 0 },
    ]);
    expect(chart.other).toMatchObject({ count: 0, amount: 0, new_licenses: 0 });
    const stats = await op("products.statsForDashboard", { basis: "sales" });
    expect(stats.products.find(({ id }: Json) => id === sales.product.id)).toMatchObject({
      revenue: 1900,
      new_licenses: 0,
    });
    const list = await op("payments.listDashboard", { product: sales.product.id });
    expect(list.payments).toMatchObject([
      { external_payment_id: "ord_stats", products: [{ name: "Poise" }] },
    ]);
  });

  it("records metered renewals, which stay an error for a licensed product", async () => {
    const metered = { reason: "subscription_meter_cycle" };
    await deliver("order.paid", sale("ord_meter", { ...metered, subscription: sub("sub_meter") }));
    expect(await paymentRow("ord_meter")).toMatchObject({
      kind: "renewal",
      plan_id: sales.plan.id,
    });
    await deliver(
      "order.paid",
      order("ord_meter_key", {
        ...metered,
        product: licensedPolarProduct,
        subscription: sub("sub_meter_key", licensedPolarProduct),
      }),
    );
    expect(await paymentRow("ord_meter_key")).toBeUndefined();
  });

  it("shows the subscription, its status and a cancellation on the customer", async () => {
    await deliver("order.paid", sale("ord_sub", { subscription: sub("sub_shown") }));
    const { customer_id } = (await paymentRow("ord_sub")) as Json;
    const listed = await api(
      world.seller.read,
      "GET",
      `/v1/customers/${customer_id}/subscriptions`,
    );
    expect(listed.body.subscriptions).toMatchObject([
      { external_subscription_id: "sub_shown", plan_id: sales.plan.id, status: "active" },
    ]);
    const active = await op("customers.listSummaries", {
      status: "active",
      product: sales.product.id,
    });
    expect(active.customers).toMatchObject([
      { id: customer_id, status: "active", license_count: 0 },
    ]);

    await deliver(
      "subscription.canceled",
      subscription("sub_shown", { product: sales.polarProduct, cancel: true, modifiedAt: ago(-1) }),
    );
    const { notifications } = await op("notifications.list");
    expect(notifications[0]).toMatchObject({
      kind: "subscription_canceled",
      body: "Poise - Pro · buyer@example.com",
      url: `/customers/${customer_id}`,
    });
    expect(await count("emails")).toBe(0);
  });
});

const sub = (
  id: string,
  product = sales.polarProduct,
  fields: Parameters<typeof subscription>[1] = {},
) =>
  subscription(id, {
    product,
    amount: 1900,
    modifiedAt: ago(0.001),
    periodEnd: ago(-30),
    ...fields,
  });

describe("refunds of sales-only orders", () => {
  it("leaves the Polar subscription to the seller after a full refund", async () => {
    await deliver("order.paid", sale("ord_back", { subscription: sub("sub_back") }));
    await deliver(
      "order.refunded",
      sale("ord_back", { refunded: 1900, subscription: sub("sub_back") }),
    );
    expect(await count("refunds")).toBe(1);
    expect(await kinds()).toEqual(["refund", "sale"]);
    expect(
      await rows(
        "SELECT id FROM provider_events WHERE seller_id = ? AND type = 'subscription.cancel_after_refund'",
        world.seller.sellerId,
      ),
    ).toEqual([]);
  });

  it("records an old unknown order with its refund", async () => {
    await deliver("order.refunded", sale("ord_old", { createdAt: ago(40), refunded: 500 }));
    expect(await paymentRow("ord_old")).toMatchObject({ plan_id: sales.plan.id });
    expect((await paymentRow("ord_old"))?.imported_at).not.toBeNull();
    expect(await kinds()).toEqual(["refund"]);

    // A renewal Ownkey missed keeps its plan after the mapping is gone.
    await deliver(
      "order.paid",
      sale("ord_r1", {
        createdAt: ago(9),
        subscription: sub("sub_r", undefined, { modifiedAt: ago(9) }),
      }),
    );
    await env.DB.prepare("DELETE FROM provider_prices WHERE plan_id = ?").bind(sales.plan.id).run();
    const missed = sale("ord_r2", {
      createdAt: ago(3),
      refunded: 1900,
      reason: "subscription_cycle",
      subscription: sub("sub_r", undefined, { modifiedAt: ago(3) }),
    });
    await deliver("order.refunded", missed);
    expect(await paymentRow("ord_r2")).toMatchObject({ plan_id: sales.plan.id });
  });

  it("waits for the paid event of a fresh order", async () => {
    // The fixture's connection is minutes old, so an order from now can only be a live one.
    const fresh = { createdAt: new Date(Date.now() + 1000).toISOString() };
    await deliver("order.refunded", sale("ord_fresh", { ...fresh, refunded: 500 }));
    expect(await paymentRow("ord_fresh")).toBeUndefined();
    await deliver("order.paid", sale("ord_fresh", fresh));
    expect(await kinds()).toEqual(["sale"]);
  });
});

describe("moving a subscription between products", () => {
  const licensedSub = (id: string, fields: Json = {}) => sub(id, licensedPolarProduct, fields);

  it("issues one key with the first renewal of a licensed product", async () => {
    await deliver(
      "order.paid",
      sale("ord_a1", {
        createdAt: ago(30),
        subscription: sub("sub_a", undefined, { modifiedAt: ago(30) }),
      }),
    );
    await deliver("subscription.updated", licensedSub("sub_a", { modifiedAt: ago(1) }));
    expect(await count("licenses")).toBe(0);
    const cycle = order("ord_a2", {
      product: licensedPolarProduct,
      reason: "subscription_cycle",
      createdAt: ago(0.5),
      subscription: licensedSub("sub_a", { modifiedAt: ago(0.5) }),
    });
    await deliver("order.paid", cycle);
    await deliver("order.paid", cycle);
    await deliver("order.paid", { ...cycle, id: "ord_a3", created_at: ago(0.1) });
    const licenses = await rows(
      "SELECT * FROM licenses WHERE seller_id = ?",
      world.seller.sellerId,
    );
    expect(licenses).toHaveLength(1);
    expect(licenses[0].product_id).toBe(world.product.id);
    expect(Date.parse(licenses[0].paid_until)).toBeGreaterThan(Date.now() + 700 * day);
    expect(await subscriptionRow("sub_a")).toMatchObject({ license_id: licenses[0].id });
    expect(await paymentRow("ord_a1")).toMatchObject({ license_id: null, plan_id: sales.plan.id });
    expect(
      await rows("SELECT template FROM emails WHERE seller_id = ?", world.seller.sellerId),
    ).toEqual([{ template: "license_issued" }]);
  });

  it("issues a key to the end of the current period after a prorated change", async () => {
    await deliver(
      "order.paid",
      sale("ord_b1", {
        createdAt: ago(20),
        subscription: sub("sub_b", undefined, { modifiedAt: ago(20) }),
      }),
    );
    const periodEnd = ago(-10);
    const upgrade = order("ord_b2", {
      product: licensedPolarProduct,
      reason: "subscription_update",
      net: 700,
      createdAt: ago(0.01),
      subscription: licensedSub("sub_b", { periodEnd }),
    });
    await deliver("order.paid", upgrade);
    await deliver("order.paid", upgrade);
    const license = await licenseOfOrder(world.seller.sellerId, "ord_b2");
    expect(license.paid_until).toBe(periodEnd);
    expect(await count("licenses")).toBe(1);
    await deliver("order.refunded", { ...upgrade, refunded_amount: 700 });
    expect(
      Date.parse((await licenseOfOrder(world.seller.sellerId, "ord_b2")).paid_until),
    ).toBeLessThan(Date.now());
  });

  it.each(["the update first", "the order first"])(
    "keeps the old key to the end of its term after leaving a licensed product, %s",
    async (first) => {
      await deliver(
        "order.paid",
        order("ord_c1", {
          product: licensedPolarProduct,
          createdAt: ago(40),
          subscription: licensedSub("sub_c", { modifiedAt: ago(40) }),
        }),
      );
      const before = await licenseOfOrder(world.seller.sellerId, "ord_c1");
      const moved = sub("sub_c", undefined, { modifiedAt: ago(0.02) });
      const events: [string, Json][] = [
        ["subscription.updated", moved],
        [
          "order.paid",
          sale("ord_c2", {
            reason: "subscription_cycle",
            createdAt: ago(0.01),
            subscription: moved,
          }),
        ],
      ];
      if (first === "the order first") events.reverse();
      for (const [type, data] of events) await deliver(type, data);
      // A snapshot from before the move must not tie the key to the subscription again.
      await deliver("subscription.updated", licensedSub("sub_c", { modifiedAt: ago(30) }));
      const { updated_at: _before, ...license } = before;
      const { updated_at: _after, ...after } = await licenseOfOrder(
        world.seller.sellerId,
        "ord_c1",
      );
      expect(after).toEqual(license);
      expect(await subscriptionRow("sub_c")).toMatchObject({ license_id: null });
      expect(await paymentRow("ord_c2")).toMatchObject({
        kind: "renewal",
        license_id: null,
        plan_id: sales.plan.id,
      });
      expect(await count("license_periods")).toBe(1);
    },
  );

  it("does not issue a key for an old order sent again after the product got licenses", async () => {
    const first = sale("ord_d1", {
      createdAt: ago(3),
      subscription: sub("sub_d", undefined, { modifiedAt: ago(3) }),
    });
    await deliver("order.paid", first);
    const switched = await api(world.seller.admin, "PATCH", `/v1/products/${sales.product.id}`, {
      sales_only: false,
    });
    expect(switched.body.sales_only).toBe(false);
    await deliver("order.paid", first);
    expect(await count("licenses")).toBe(0);
    await api(world.seller.admin, "POST", "/v1/api-keys", {
      name: "New keys",
      scope: "automation_read",
    });
    await deliver(
      "order.paid",
      sale("ord_d2", { reason: "subscription_cycle", subscription: sub("sub_d") }),
    );
    expect(await count("licenses")).toBe(1);
    const license = await licenseOfOrder(world.seller.sellerId, "ord_d2");
    expect(
      await rows(
        `SELECT event, json_extract(payload,'$.paid_until') AS term FROM automation_events
         WHERE seller_id = ? AND event LIKE 'license.%'`,
        world.seller.sellerId,
      ),
    ).toEqual([{ event: "license.created", term: license.paid_until }]);
  });

  it("does not issue a key for a renewal of a subscription Ownkey never saw paid", async () => {
    await deliver(
      "order.paid",
      order("ord_e", {
        product: licensedPolarProduct,
        reason: "subscription_cycle",
        subscription: licensedSub("sub_e"),
      }),
    );
    expect(await count("licenses")).toBe(0);
    expect(await paymentRow("ord_e")).toMatchObject({ license_id: null, plan_id: null });
  });

  const cycle = (id: string, daysAgo: number, licensed: boolean, subscriptionId: string) => {
    const product = licensed ? licensedPolarProduct : sales.polarProduct;
    return order(id, {
      product,
      net: 1900,
      reason: "subscription_cycle",
      createdAt: ago(daysAgo),
      subscription: sub(subscriptionId, product, { modifiedAt: ago(daysAgo) }),
    });
  };
  const licensedFirst = (id: string, subscriptionId: string) =>
    order(id, {
      product: licensedPolarProduct,
      createdAt: ago(5),
      subscription: licensedSub(subscriptionId, { modifiedAt: ago(5) }),
    });

  it("keeps the key and the subscription apart when orders from before the move arrive after it", async () => {
    const late: [string, Json][] = [
      ["order.paid", licensedFirst("ord_f1", "sub_f")],
      ["order.paid", cycle("ord_f2", 4, true, "sub_f")],
    ];
    await deliver(...(late[0] as [string, Json]));
    const { id, paid_until } = await licenseOfOrder(world.seller.sellerId, "ord_f1");
    await deliver("subscription.updated", sub("sub_f", undefined, { modifiedAt: ago(3) }));
    polar.calls.length = 0;
    for (const [type, data] of late) await deliver(type, data);
    expect(await subscriptionRow("sub_f")).toMatchObject({ license_id: null });
    await deliver("order.paid", cycle("ord_f3", 2, false, "sub_f"));
    for (const [type, data] of late) await deliver(type, data);

    expect(await paymentRow("ord_f2")).toMatchObject({ license_id: id, plan_id: null });
    expect(await subscriptionRow("sub_f")).toMatchObject({ license_id: null });
    expect(await count("licenses")).toBe(1);
    const license = await licenseOfOrder(world.seller.sellerId, "ord_f1");
    expect(Date.parse(license.paid_until)).toBeGreaterThan(Date.parse(paid_until) + 360 * day);
    // Polar bills the sales-only subscription on its own date, not on the old key's.
    expect(polar.calls.filter(({ method }) => method === "PATCH")).toEqual([]);
  });

  it("does not tie the key of a late first order to a subscription that has moved on", async () => {
    await deliver("order.paid", cycle("ord_g2", 1, false, "sub_g"));
    await deliver("order.paid", licensedFirst("ord_g1", "sub_g"));
    expect(await licenseOfOrder(world.seller.sellerId, "ord_g1")).not.toBeNull();
    expect(await subscriptionRow("sub_g")).toMatchObject({ license_id: null });
  });

  it("renews the old key when the subscription returns to its plan", async () => {
    await deliver("order.paid", licensedFirst("ord_h1", "sub_h"));
    await deliver("order.paid", cycle("ord_h2", 3, false, "sub_h"));
    await deliver("order.paid", cycle("ord_h3", 1, true, "sub_h"));
    const { id } = await licenseOfOrder(world.seller.sellerId, "ord_h1");
    expect(await count("licenses")).toBe(1);
    expect(await paymentRow("ord_h3")).toMatchObject({ license_id: id });
    expect(await subscriptionRow("sub_h")).toMatchObject({ license_id: id });
  });

  it("follows the newest snapshot when an older one or its order comes later", async () => {
    await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`, {});
    const { metadata } =
      polar.calls.find(({ path }) => path.endsWith("/v1/checkouts/"))?.body ?? {};
    const bought = {
      ...order("ord_t1", { product: licensedPolarProduct, metadata, createdAt: ago(5) }),
      subscription_id: "sub_t",
      subscription: licensedSub("sub_t", { modifiedAt: ago(5), metadata }),
    };
    await deliver("order.paid", bought);
    const { id } = await licenseOfOrder(world.seller.sellerId, "ord_t1");
    await deliver("subscription.updated", sub("sub_t", undefined, { modifiedAt: ago(3) }));
    const stale = licensedSub("sub_t", { modifiedAt: ago(4), metadata });
    await deliver("subscription.updated", stale);
    expect(await subscriptionRow("sub_t")).toMatchObject({
      license_id: null,
      plan_id: sales.plan.id,
    });
    await deliver("order.paid", cycle("ord_t2", 2.5, false, "sub_t"));

    // The renewal's own snapshot is newer than the one inside its order.
    await deliver("subscription.updated", licensedSub("sub_t", { modifiedAt: ago(0.9) }));
    await deliver("order.paid", cycle("ord_t3", 1, true, "sub_t"));
    expect(await paymentRow("ord_t3")).toMatchObject({ license_id: id });
    expect(await subscriptionRow("sub_t")).toMatchObject({ license_id: id, plan_id: null });
  });

  it("keeps a late order of the first product off a subscription that moved twice", async () => {
    await mapPlan(await createProduct("Second"), "Second", "prod-second");
    const second = (daysAgo: number) => sub("sub_u", "prod-second", { modifiedAt: ago(daysAgo) });
    await deliver("order.paid", licensedFirst("ord_u1", "sub_u"));
    await deliver("order.paid", cycle("ord_u3", 3, false, "sub_u"));
    await deliver("subscription.updated", second(2));
    await deliver("order.paid", cycle("ord_u2", 4, true, "sub_u"));
    await deliver("order.paid", {
      ...cycle("ord_u4", 1, true, "sub_u"),
      product_id: "prod-second",
      subscription: second(1),
    });
    const [first, issued] = [await paymentRow("ord_u1"), await paymentRow("ord_u4")];
    expect(await paymentRow("ord_u2")).toMatchObject({ license_id: first?.license_id });
    expect(issued?.license_id).not.toBeNull();
    expect(issued?.license_id).not.toBe(first?.license_id);
    expect(await subscriptionRow("sub_u")).toMatchObject({ license_id: issued?.license_id });
  });

  it("does not link the key of a late migration event after a move", async () => {
    const old = newId("sub");
    await deliver("order.paid", order("ord_v1", { product: licensedPolarProduct }));
    const { id } = await licenseOfOrder(world.seller.sellerId, "ord_v1");
    await env.DB.prepare(
      `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
       VALUES (?, ?, ?, ?, 'lemon-1', 'ended')`,
    )
      .bind(old, world.seller.sellerId, id, world.lsConnection)
      .run();
    await deliver("subscription.updated", sub("sub_v", undefined, { modifiedAt: ago(1) }));
    await deliverPolar(
      world.connection,
      event("subscription.migrated", licensedSub("sub_v", { modifiedAt: ago(2) }), {
        provider: "lemonsqueezy",
        provider_subscription_id: "lemon-1",
      }),
    );
    expect(await subscriptionRow("sub_v")).toMatchObject({
      license_id: null,
      plan_id: sales.plan.id,
    });
    expect(
      await rows(
        "SELECT status FROM provider_events WHERE seller_id = ? AND type = 'subscription.migrated'",
        world.seller.sellerId,
      ),
    ).toEqual([{ status: "processed" }]);
  });

  it("issues one key when two orders after a move are processed together", async () => {
    await deliver(
      "order.paid",
      sale("ord_j1", {
        createdAt: ago(5),
        subscription: sub("sub_j", undefined, { modifiedAt: ago(5) }),
      }),
    );
    await Promise.all([
      deliver("order.paid", cycle("ord_j2", 2, true, "sub_j")),
      deliver("order.paid", cycle("ord_j3", 1, true, "sub_j")),
    ]);
    expect(await count("licenses")).toBe(1);
    const [license] = await rows(
      "SELECT id FROM licenses WHERE seller_id = ?",
      world.seller.sellerId,
    );
    for (const id of ["ord_j2", "ord_j3"]) {
      expect(await paymentRow(id)).toMatchObject({ license_id: license?.id });
    }
  });

  it("issues the key when the first sales-only order arrives late and the renewal is sent again", async () => {
    await deliver("order.paid", cycle("ord_k2", 1, true, "sub_k"));
    await deliver(
      "order.paid",
      sale("ord_k1", {
        createdAt: ago(5),
        subscription: sub("sub_k", undefined, { modifiedAt: ago(5) }),
      }),
    );
    await deliver("order.paid", cycle("ord_k2", 1, true, "sub_k"));
    expect(await count("licenses")).toBe(1);
    expect((await paymentRow("ord_k2"))?.license_id).not.toBeNull();
  });

  it("credits each late order to the key of its own plan and issues no second one", async () => {
    const otherPlan = await mapPlan(world.product, "Other", "prod-other");
    const other = (id: string, daysAgo: number) => ({
      ...cycle(id, daysAgo, true, "sub_p"),
      product_id: "prod-other",
      subscription: sub("sub_p", "prod-other", { modifiedAt: ago(daysAgo) }),
    });
    await deliver("order.paid", licensedFirst("ord_p1", "sub_p"));
    // Polar charged nothing for the sales-only product before the next move.
    await deliver("subscription.updated", sub("sub_p", undefined, { modifiedAt: ago(4) }));
    await deliver("order.paid", other("ord_p2", 3));
    await deliver("order.paid", cycle("ord_p3", 2, false, "sub_p"));
    // Both orders of the licensed periods arrive after the last move.
    await deliver("order.paid", cycle("ord_p4", 4.5, true, "sub_p"));
    await Promise.all([
      deliver("order.paid", other("ord_p5", 2.8)),
      deliver("order.paid", other("ord_p6", 2.6)),
    ]);
    const { id } = await licenseOfOrder(world.seller.sellerId, "ord_p1");
    const second = await licenseOfOrder(world.seller.sellerId, "ord_p2");
    expect(second).toMatchObject({ plan_id: otherPlan.id });
    expect(await count("licenses")).toBe(2);
    expect(await paymentRow("ord_p4")).toMatchObject({ license_id: id });
    for (const order of ["ord_p5", "ord_p6"]) {
      expect(await paymentRow(order)).toMatchObject({ license_id: second.id });
    }
    expect(await subscriptionRow("sub_p")).toMatchObject({ license_id: null });
    await deliver("order.paid", cycle("ord_p7", 1, true, "sub_p"));
    expect(await paymentRow("ord_p7")).toMatchObject({ license_id: id });
    expect(await count("licenses")).toBe(2);
  });

  it("issues one key for orders that arrive together after the subscription left its product", async () => {
    await deliver(
      "order.paid",
      sale("ord_q1", {
        createdAt: ago(5),
        subscription: sub("sub_q", undefined, { modifiedAt: ago(5) }),
      }),
    );
    await deliver("order.paid", cycle("ord_q4", 1, false, "sub_q"));
    await Promise.all([
      deliver("order.paid", cycle("ord_q2", 4, true, "sub_q")),
      deliver("order.paid", cycle("ord_q3", 3, true, "sub_q")),
    ]);
    expect(await count("licenses")).toBe(1);
    expect(await subscriptionRow("sub_q")).toMatchObject({ license_id: null });
  });

  it("fails an order after a move to an unmapped product and keeps the subscription current", async () => {
    await deliver(
      "order.paid",
      sale("ord_l1", {
        createdAt: ago(5),
        subscription: sub("sub_l", undefined, { modifiedAt: ago(5) }),
      }),
    );
    const moved = sub("sub_l", "prod-unknown", { modifiedAt: ago(1), status: "past_due" });
    await deliver("subscription.updated", moved);
    await deliver(
      "order.paid",
      order("ord_l2", {
        product: "prod-unknown",
        reason: "subscription_cycle",
        createdAt: ago(1),
        subscription: moved,
      }),
    );
    await deliver("order.paid", {
      ...order("ord_l3", { reason: "subscription_cycle", createdAt: ago(1), subscription: moved }),
      product_id: null,
    });
    expect(await paymentRow("ord_l3")).toBeUndefined();
    expect(await paymentRow("ord_l2")).toBeUndefined();
    expect(await subscriptionRow("sub_l")).toMatchObject({ status: "past_due", license_id: null });
    const failed = await rows(
      "SELECT error FROM provider_events WHERE seller_id = ? AND status = 'failed'",
      world.seller.sellerId,
    );
    expect(failed).toHaveLength(3);
    for (const { error } of failed) expect(error).toContain("has no plan");
  });

  describe("when a licensed plan gives its Polar product to a sales-only plan", () => {
    const handOver = () =>
      env.DB.batch([
        env.DB.prepare("DELETE FROM provider_prices WHERE plan_id = ?").bind(sales.plan.id),
        env.DB.prepare(
          `INSERT INTO provider_prices (id, seller_id, connection_id, plan_id, kind, amount, currency,
             interval, interval_count, external_product_id)
           SELECT ?, seller_id, connection_id, ?, 'new', amount, currency, interval, interval_count,
             external_product_id FROM provider_prices WHERE plan_id = ?`,
        ).bind(newId("ppr"), sales.plan.id, world.plan.id),
        env.DB.prepare(
          "UPDATE provider_prices SET kind = 'renewal', external_price_id = NULL WHERE plan_id = ?",
        ).bind(world.plan.id),
      ]);

    it("keeps renewing the keys sold before and records new purchases without one", async () => {
      await deliver("order.paid", licensedFirst("ord_m1", "sub_m"));
      const { id } = await licenseOfOrder(world.seller.sellerId, "ord_m1");
      await handOver();
      await deliver("subscription.updated", licensedSub("sub_m", { modifiedAt: ago(2) }));
      await deliver("order.paid", cycle("ord_m2", 1, true, "sub_m"));
      expect(await paymentRow("ord_m2")).toMatchObject({ license_id: id, plan_id: null });
      expect(await subscriptionRow("sub_m")).toMatchObject({ license_id: id });
      await deliver("order.paid", order("ord_m3", { product: licensedPolarProduct }));
      expect(await paymentRow("ord_m3")).toMatchObject({
        license_id: null,
        plan_id: sales.plan.id,
      });
    });

    it("rule-20 issues the key an Ownkey checkout sold before the change", async () => {
      const checkout = await api(
        world.seller.admin,
        "POST",
        `/v1/plans/${world.plan.id}/checkouts`,
        {},
      );
      expect(checkout.status).toBe(200);
      const { metadata } =
        polar.calls.find(({ path }) => path.endsWith("/v1/checkouts/"))?.body ?? {};
      await handOver();
      await deliver(
        "order.paid",
        order("ord_n1", { product: licensedPolarProduct, metadata, createdAt: ago(0.001) }),
      );
      const { id } = await licenseOfOrder(world.seller.sellerId, "ord_n1");
      expect(await paymentRow("ord_n1")).toMatchObject({ license_id: id, plan_id: null });
    });

    it("links the key of an Ownkey checkout from an older snapshot than the stored one", async () => {
      await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`, {});
      const { metadata } =
        polar.calls.find(({ path }) => path.endsWith("/v1/checkouts/"))?.body ?? {};
      await deliver("order.paid", {
        ...order("ord_s1", { product: licensedPolarProduct, metadata, createdAt: ago(3) }),
        subscription_id: "sub_s",
      });
      await deliver("subscription.updated", licensedSub("sub_s", { modifiedAt: ago(1) }));
      await deliver("subscription.created", licensedSub("sub_s", { modifiedAt: ago(3), metadata }));
      const { id } = await licenseOfOrder(world.seller.sellerId, "ord_s1");
      expect(await subscriptionRow("sub_s")).toMatchObject({ license_id: id });
    });

    it("leaves the orders of keys out of an import", async () => {
      await deliver("order.paid", licensedFirst("ord_o1", "sub_o"));
      await deliver("order.paid", licensedFirst("ord_o3", "sub_left"));
      await handOver();
      const next = await mapPlan(
        await createProduct("Next", { sales_only: true }),
        "One",
        "prod-next",
      );
      expect(next.id).toBeDefined();
      await deliver("subscription.updated", sub("sub_left", "prod-next", { modifiedAt: ago(1) }));
      expect(await subscriptionRow("sub_left")).toMatchObject({ license_id: null });
      polar.orderList.push(cycle("ord_o2", 1, true, "sub_o"), cycle("ord_o4", 2, true, "sub_left"));
      const imported = await api(
        world.seller.admin,
        "POST",
        `/v1/products/${sales.product.id}/import-polar-sales`,
        { connection: world.connection },
      );
      expect(imported.body).toEqual({ imported: 0, next_page: null });
      await deliver("order.paid", cycle("ord_o2", 1, true, "sub_o"));
      expect((await paymentRow("ord_o2"))?.license_id).not.toBeNull();
    });
  });
});

describe("importing past Polar sales", () => {
  const importPage = (page = 1) =>
    api(world.seller.admin, "POST", `/v1/products/${sales.product.id}/import-polar-sales`, {
      connection: world.connection,
      page,
    });

  it("records every page once, with refunds and subscriptions and without notifications", async () => {
    for (let i = 0; i < 118; i++) {
      const buyer = { email: `b${i % 40}@example.test`, customerId: `pcus_import_${i % 40}` };
      polar.orderList.push(sale(`ord_i${i}`, { createdAt: ago(200 - i), ...buyer }));
    }
    polar.orderList.push(
      sale("ord_partial", { createdAt: ago(50), refunded: 900 }),
      sale("ord_full", {
        createdAt: ago(49),
        refunded: 1900,
        subscription: sub("sub_import", undefined, { status: "canceled" }),
      }),
      { ...sale("ord_unpaid", { createdAt: ago(48) }), paid: false },
      sale("ord_young", { createdAt: ago(0.001) }),
      order("ord_other_product", { product: licensedPolarProduct, createdAt: ago(47) }),
    );
    const pass = async () => {
      let imported = 0;
      for (let page: number | null = 1; page !== null; ) {
        const { status, body } = await importPage(page);
        expect(status).toBe(200);
        imported += body.imported;
        page = body.next_page;
      }
      return imported;
    };
    expect(await pass()).toBe(120);
    const tables = [
      "payments",
      "refunds",
      "customers",
      "subscriptions",
      "licenses",
      "emails",
      "notifications",
    ];
    const counts = () => Promise.all(tables.map(count));
    const after = await counts();
    expect(after).toEqual([120, 2, 41, 1, 0, 0, 0]);
    expect(await pass()).toBe(0);
    expect(await counts()).toEqual(after);

    await deliver("order.paid", sale("ord_young", { createdAt: ago(0.001) }));
    expect(await kinds()).toEqual(["sale"]);
  });

  it("stores the plan a subscription is on now, not the plan of its past order", async () => {
    const yearly = await mapPlan(sales.product, "Yearly", "prod-poise-yearly");
    const now = sub("sub_x", "prod-poise-yearly", { modifiedAt: ago(1) });
    polar.orderList.push(sale("ord_x1", { createdAt: ago(40), subscription: now }));
    expect((await importPage()).body.imported).toBe(1);
    expect(await paymentRow("ord_x1")).toMatchObject({ plan_id: sales.plan.id });
    expect(await subscriptionRow("sub_x")).toMatchObject({ plan_id: yearly.id });
  });

  it("keeps a subscription that has moved to a licensed product ready for its key", async () => {
    const now = sub("sub_w", licensedPolarProduct, { modifiedAt: ago(1) });
    polar.orderList.push(sale("ord_w1", { createdAt: ago(40), subscription: now }));
    expect((await importPage()).body.imported).toBe(1);
    expect(await subscriptionRow("sub_w")).toMatchObject({ license_id: null, plan_id: null });
    await deliver(
      "order.paid",
      order("ord_w2", {
        product: licensedPolarProduct,
        reason: "subscription_cycle",
        createdAt: ago(2),
        subscription: { ...now, modified_at: ago(2) },
      }),
    );
    const { license_id } = (await paymentRow("ord_w2")) as Json;
    expect(license_id).not.toBeNull();
    expect(await subscriptionRow("sub_w")).toMatchObject({ license_id });
  });

  it("leaves out orders of a Polar product that now sells licenses", async () => {
    await env.DB.prepare(
      "UPDATE provider_prices SET kind = 'renewal', external_price_id = NULL WHERE plan_id = ?",
    )
      .bind(sales.plan.id)
      .run();
    const current = await mapPlan(sales.product, "Current", "prod-current");
    const licensed = await createProduct("Keys");
    await mapPlan(licensed, "Keys", sales.polarProduct);
    const bought = sale("ord_now_licensed", { createdAt: ago(1) });
    polar.orderList.push(bought, order("ord_current", { product: "prod-current" }));
    expect((await importPage()).body).toEqual({ imported: 1, next_page: null });
    expect(await paymentRow("ord_current")).toMatchObject({ plan_id: current.id });
    await deliver("order.paid", bought);
    expect((await paymentRow("ord_now_licensed"))?.license_id).not.toBeNull();
  });

  it("answers an empty history and refuses a licensed or unmapped product", async () => {
    expect((await importPage()).body).toEqual({ imported: 0, next_page: null });
    const path = (id: string) => `/v1/products/${id}/import-polar-sales`;
    const body = { connection: world.connection };
    expect((await api(world.seller.admin, "POST", path(world.product.id), body)).status).toBe(409);
    const unmapped = await createProduct("Fantasma", { sales_only: true });
    expect((await api(world.seller.admin, "POST", path(unmapped.id), body)).body.error.code).toBe(
      "plan_not_mapped",
    );
    expect((await api(world.seller.read, "POST", path(sales.product.id), body)).status).toBe(403);
    polar.spy.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    expect(await importPage()).toMatchObject({
      status: 409,
      body: { error: { message: expect.stringContaining("orders:read") } },
    });
  });
});

describe("the sales-only setting", () => {
  const patch = (product: Json, body: Json) =>
    api(world.seller.admin, "PATCH", `/v1/products/${product.id}`, body);

  it("is refused for a product with licenses, a bundle or another provider, and changes nothing", async () => {
    await deliver("order.paid", order("ord_owned", { product: licensedPolarProduct }));
    const refused = await patch(world.product, { sales_only: true, name: "Renamed" });
    expect(refused).toMatchObject({
      status: 409,
      body: { error: { code: "conflict", message: expect.stringContaining("has licenses") } },
    });
    expect(
      (await api(world.seller.read, "GET", `/v1/products/${world.product.id}`)).body,
    ).toMatchObject({ name: "Lazy Blocks Pro", sales_only: false });

    const bundled = await createProduct("Bundled");
    const bundle = await mapPlan(await createProduct("Bundle"), "All", "prod-bundle");
    await api(world.seller.admin, "PATCH", `/v1/plans/${bundle.id}`, { kind: "bundle" });
    const grants = `/v1/plans/${bundle.id}/grants`;
    expect(
      (await api(world.seller.admin, "PUT", grants, { products: [sales.product.id] })).status,
    ).toBe(409);
    expect((await api(world.seller.admin, "PUT", grants, { products: [bundled.id] })).status).toBe(
      200,
    );
    expect((await patch(bundled, { sales_only: true })).body.error.message).toContain("bundles");

    const price = {
      connection_id: world.lsConnection,
      kind: "new",
      amount: 1900,
      currency: "USD",
      external_price_id: "77",
    };
    expect(
      (await api(world.seller.admin, "POST", `/v1/plans/${sales.plan.id}/provider-prices`, price))
        .status,
    ).toBe(409);
    const lemon = await createProduct("Lemon");
    const lemonPlan = await mapPlan(lemon, "One", "prod-lemon");
    await api(world.seller.admin, "POST", `/v1/plans/${lemonPlan.id}/provider-prices`, price);
    expect((await patch(lemon, { sales_only: true })).body.error.message).toContain("Only Polar");
  });

  it("refuses an Ownkey checkout and stops asking a sales-only brand for one", async () => {
    const checkout = await api(
      world.seller.admin,
      "POST",
      `/v1/plans/${sales.plan.id}/checkouts`,
      {},
    );
    expect(checkout.body.error?.code).toBe("sales_only");
    const brand = (
      await api(world.seller.admin, "POST", "/v1/brands", {
        slug: `only-sales-${seq}`,
        name: "Only sales",
      })
    ).body;
    const flagged = async () =>
      (
        await api(world.seller.read, "GET", "/v1/overview/attention")
      ).body.brands_without_checkout.map(({ id }: Json) => id);
    expect(await flagged()).toContain(brand.id);
    await api(world.seller.admin, "POST", "/v1/products", {
      brand: brand.id,
      slug: `only-${seq}`,
      name: "Only",
      sales_only: true,
    });
    expect(await flagged()).not.toContain(brand.id);
  });
});
