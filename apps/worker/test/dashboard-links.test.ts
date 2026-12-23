import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  api,
  createFixtureConnection,
  type Json,
  type Seller,
  seedCatalog,
  seedSeller,
} from "./helpers";

const organizationId = "00000000-0000-4000-8000-000000000002";
const token = "polar_synthetic_dashboard_link_token";
const failingOrganizationId = "00000000-0000-4000-8000-000000000003";

let seller: Seller;
let brandId: string;

beforeAll(async () => {
  seller = await seedSeller();
  const { brand, product, plan } = await seedCatalog(seller);
  brandId = brand.id;
  const { sellerId } = seller;
  await env.DB.batch([
    ...[
      ["con_polar", brand.id, "polar", "live", "acme shop"],
      ["con_classic", brand.id, "paddle_classic", "sandbox", null],
      ["con_edd", brand.id, "edd", "live", "edd.example.test"],
      ["con_edd_bare", brand.id, "edd", "live", null],
      ["con_lemon", brand.id, "lemonsqueezy", "live", null],
    ].map(([id, brand, provider, mode, slug]) =>
      env.DB.prepare(
        `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials, external_store_id, external_store_slug)
         VALUES (?, ?, ?, ?, ?, 'unused', ?, ?)`,
      ).bind(id, sellerId, brand, provider, mode, id, slug),
    ),
    env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES ('cus_links', ?, 'links@example.test')",
    ).bind(sellerId),
    ...[
      ["con_polar", "polar/cus 1"],
      ["con_classic", "77"],
      ["con_lemon", "88"],
    ].map(([connection, external]) =>
      env.DB.prepare(
        `INSERT INTO customer_accounts (id, seller_id, customer_id, connection_id, external_customer_id)
         VALUES (?, ?, 'cus_links', ?, ?)`,
      ).bind(`cac_${connection}`, sellerId, connection, external),
    ),
    ...[
      ["pay_polar", "con_polar", "ord 1", "sub_1"],
      ["pay_classic", "con_classic", "123-456", "789"],
      ["pay_edd", "con_edd", "42", null],
      ["pay_edd_bare", "con_edd_bare", "43", null],
      ["pay_edd_classic", "con_edd", "44", null],
      ["pay_lemon", "con_lemon", "9", "10"],
      ["pay_no_order", "con_classic", null, null],
    ].map(([id, connection, order, subscription]) =>
      env.DB.prepare(
        `INSERT INTO payments (id, seller_id, customer_id, connection_id, external_payment_id,
           external_order_id, external_subscription_id, kind, amount, currency, paid_at)
         VALUES (?, ?, 'cus_links', ?, ?, ?, ?, 'new', 4900, 'USD', '2026-01-10T00:00:00.000Z')`,
      ).bind(id, sellerId, connection, id, order, subscription),
    ),
    env.DB.prepare(
      `INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id)
       VALUES ('xrf_links', ?, 'con_classic', 'paddle-classic-initial-payment', '321-654', 'pay_edd_classic')`,
    ).bind(sellerId),
    env.DB.prepare(
      `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
       VALUES ('lic_links', ?, 'LZB-LINKS', 'LZBLINKS', ?, ?, 'cus_links', 'manual')`,
    ).bind(sellerId, product.id, plan.id),
    ...[
      ["sub_polar", "con_polar", "sub_1"],
      ["sub_classic", "con_classic", "789"],
      ["sub_lemon", "con_lemon", "10"],
    ].map(([id, connection, external]) =>
      env.DB.prepare(
        `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
         VALUES (?, ?, 'lic_links', ?, ?, 'active')`,
      ).bind(id, sellerId, connection, external),
    ),
  ]);
});

afterEach(() => vi.restoreAllMocks());

async function payment(id: string) {
  const result = await api(seller.read, "GET", `/v1/payments/${id}`);
  expect(result.status, result.text).toBe(200);
  return result.body as Json;
}

function links(p: Json) {
  return [p.order_dashboard_url, p.subscription_dashboard_url];
}

describe("provider dashboard links", () => {
  // First in the file: a Worker that has seen the column never meets a database without it.
  it("reads payments without Polar links before the store slug migration", async () => {
    const { results: slugs } = await env.DB.prepare(
      "SELECT id, external_store_slug AS slug FROM connections WHERE external_store_slug IS NOT NULL",
    ).all<{ id: string; slug: string }>();
    await env.DB.prepare("ALTER TABLE connections DROP COLUMN external_store_slug").run();
    try {
      const provider = vi.spyOn(globalThis, "fetch");
      expect(links(await payment("pay_polar"))).toEqual([null, null]);
      expect(links(await payment("pay_classic"))[0]).toBe(
        "https://sandbox-vendors.paddle.com/orders/detail/123-456",
      );
      expect(provider).not.toHaveBeenCalled();
    } finally {
      await env.DB.batch([
        env.DB.prepare("ALTER TABLE connections ADD COLUMN external_store_slug TEXT"),
        ...slugs.map(({ id, slug }) =>
          env.DB.prepare("UPDATE connections SET external_store_slug = ? WHERE id = ?").bind(
            slug,
            id,
          ),
        ),
      ]);
    }
  });

  it("builds each payment's order and subscription links from the provider's template", async () => {
    expect(links(await payment("pay_polar"))).toEqual([
      "https://polar.sh/dashboard/acme%20shop/sales/ord%201",
      "https://polar.sh/dashboard/acme%20shop/sales/subscriptions/sub_1",
    ]);
    expect(links(await payment("pay_classic"))).toEqual([
      "https://sandbox-vendors.paddle.com/orders/detail/123-456",
      "https://sandbox-vendors.paddle.com/subscriptions/customers/manage/789",
    ]);
    expect(links(await payment("pay_edd"))).toEqual([
      "https://edd.example.test/wp-admin/edit.php?post_type=download&page=edd-payment-history&view=view-order-details&id=42",
      null,
    ]);
    expect(links(await payment("pay_edd_bare"))).toEqual([null, null]);
    expect(links(await payment("pay_lemon"))).toEqual([null, null]);
    expect(links(await payment("pay_no_order"))).toEqual([null, null]);

    const listed = await api(seller.read, "GET", "/v1/customers/cus_links/payments");
    expect(listed.status).toBe(200);
    expect(
      Object.fromEntries(listed.body.payments.map((p: Json) => [p.id, p.order_dashboard_url])),
    ).toMatchObject({
      pay_polar: "https://polar.sh/dashboard/acme%20shop/sales/ord%201",
      pay_lemon: null,
    });
  });

  it("links customer accounts and license subscriptions where a template exists", async () => {
    const customer = await api(seller.read, "GET", "/v1/customers/cus_links");
    expect(customer.status, customer.text).toBe(200);
    expect(customer.body.accounts).toHaveLength(3);
    expect(customer.body.accounts).toEqual(
      expect.arrayContaining([
        {
          connection_id: "con_polar",
          external_customer_id: "polar/cus 1",
          dashboard_url: "https://polar.sh/dashboard/acme%20shop/customers/polar%2Fcus%201",
        },
        { connection_id: "con_classic", external_customer_id: "77", dashboard_url: null },
        { connection_id: "con_lemon", external_customer_id: "88", dashboard_url: null },
      ]),
    );

    const license = await api(seller.read, "GET", "/v1/licenses/lic_links");
    expect(license.status, license.text).toBe(200);
    expect(
      Object.fromEntries(license.body.subscriptions.map((s: Json) => [s.id, s.dashboard_url])),
    ).toEqual({
      sub_polar: "https://polar.sh/dashboard/acme%20shop/sales/subscriptions/sub_1",
      sub_classic: "https://sandbox-vendors.paddle.com/subscriptions/customers/manage/789",
      sub_lemon: null,
    });
  });

  it("uses the Paddle order and provider for an EDD payment linked to that order", async () => {
    const orderUrl = "https://sandbox-vendors.paddle.com/orders/detail/321-654";
    expect(await payment("pay_edd_classic")).toMatchObject({
      provider: "paddle_classic",
      import_provider: "edd",
      external_order_id: "44",
      dashboard_order_id: "321-654",
      order_dashboard_url: orderUrl,
    });
    const listed = await api(seller.read, "GET", "/v1/payments?provider=paddle_classic");
    expect(listed.status).toBe(200);
    expect(listed.body.payments.map((p: Json) => p.id)).toContain("pay_edd_classic");
    const edd = await api(seller.read, "GET", "/v1/payments?provider=edd");
    expect(edd.status).toBe(200);
    expect(edd.body.payments.map((p: Json) => p.id).sort()).toEqual(["pay_edd", "pay_edd_bare"]);
    const customer = await api(seller.read, "GET", "/v1/customers/cus_links/payments");
    expect(customer.status).toBe(200);
    expect(customer.body.payments.find((p: Json) => p.id === "pay_edd_classic")).toMatchObject({
      provider: "paddle_classic",
      order_dashboard_url: orderUrl,
    });
  });

  it("stores an EDD order host through the admin operation", async () => {
    const path = "/v1/connections/con_edd_bare/edd-dashboard-host";
    const host = { host: "edd.example.test" };
    expect((await api(seller.read, "PUT", path, host)).status).toBe(403);
    expect(
      (await api(seller.admin, "PUT", "/v1/connections/con_polar/edd-dashboard-host", host)).status,
    ).toBe(404);
    expect(
      (await api(seller.admin, "PUT", path, { host: "https://invalid.example/path" })).status,
    ).toBe(400);
    expect((await api(seller.admin, "PUT", path, host)).status).toBe(200);
    expect((await payment("pay_edd_bare")).order_dashboard_url).toBe(
      "https://edd.example.test/wp-admin/edit.php?post_type=download&page=edd-payment-history&view=view-order-details&id=43",
    );
    await env.DB.prepare(
      "UPDATE connections SET external_store_slug = NULL WHERE id = 'con_edd_bare'",
    ).run();
  });

  async function lazyPayment(storeId: string, paymentId: string) {
    const created = await createFixtureConnection(seller.admin, {
      brand: brandId,
      provider: "polar",
      mode: "sandbox",
      api_key: token,
      store_id: storeId,
    });
    expect(created.status, created.text).toBe(200);
    await env.DB.prepare("UPDATE connections SET external_store_slug = NULL WHERE id = ?")
      .bind(created.body.id)
      .run();
    await env.DB.prepare(
      `INSERT INTO payments (id, seller_id, connection_id, external_payment_id, external_order_id, kind, amount, currency, paid_at)
       VALUES (?, ?, ?, ?, 'ord_lazy', 'new', 4900, 'USD', '2026-01-10T00:00:00.000Z')`,
    )
      .bind(paymentId, seller.sellerId, created.body.id, paymentId)
      .run();
    return created.body.id as string;
  }

  function storeSlug(connectionId: string) {
    return env.DB.prepare("SELECT external_store_slug FROM connections WHERE id = ?")
      .bind(connectionId)
      .first("external_store_slug");
  }

  it("fills a missing Polar slug once from Polar and stores it", async () => {
    const connectionId = await lazyPayment(organizationId, "pay_lazy");
    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe(`https://sandbox-api.polar.sh/v1/organizations/${organizationId}`);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
      return Response.json({ id: organizationId, name: "Fixture", slug: "late-org" });
    });
    const lazyUrl = "https://sandbox.polar.sh/dashboard/late-org/sales/ord_lazy";
    expect(links(await payment("pay_lazy"))).toEqual([lazyUrl, null]);
    expect(links(await payment("pay_lazy"))).toEqual([lazyUrl, null]);
    expect(provider.mock.calls).toHaveLength(1);
    expect(await storeSlug(connectionId)).toBe("late-org");
  });

  it("keeps the payment readable without a Polar link when Polar refuses, and asks once", async () => {
    const connectionId = await lazyPayment(failingOrganizationId, "pay_lazy_refused");
    const provider = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(null, { status: 401 }));
    expect(links(await payment("pay_lazy_refused"))).toEqual([null, null]);
    expect(links(await payment("pay_lazy_refused"))).toEqual([null, null]);
    expect(provider.mock.calls).toHaveLength(1);
    expect(await storeSlug(connectionId)).toBeNull();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 10 * 60 * 1000);
      provider.mockImplementation(async () =>
        Response.json({ id: failingOrganizationId, name: "Fixture", slug: "back-org" }),
      );
      expect(links(await payment("pay_lazy_refused"))[0]).toBe(
        "https://sandbox.polar.sh/dashboard/back-org/sales/ord_lazy",
      );
      expect(provider.mock.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
