import { env } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { dashboard, keyPath, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, type Json } from "./helpers";

const path = "/app/ops/payments.listDashboard";
const firstDay = "2026-01-10T00:00:00.000Z";
const secondDay = "2026-01-11T00:00:00.000Z";
const thirdDay = "2026-01-12T00:00:00.000Z";
let cookie: string;
let readKey: string;

beforeAll(async () => {
  const support = await seedDashboardUser("support");
  const owner = await seedDashboardUser();
  const { sellerId } = support;
  cookie = await signIn(support);
  const key = await dashboard(`${keyPath}create`, {
    cookie: await signIn(owner),
    body: { name: "Synthetic payments reader", scope: "read" },
  });
  expect(key.status).toBe(200);
  readKey = ((await key.json()) as Json).key;

  await env.DB.batch([
    ...[
      ["brd_primary", sellerId],
      ["brd_other", sellerId],
      ["brd_foreign", owner.sellerId],
    ].map(([id, seller]) =>
      env.DB.prepare("INSERT INTO brands (id, seller_id, slug, name) VALUES (?, ?, ?, ?)").bind(
        id,
        seller,
        id,
        id,
      ),
    ),
    ...[
      ["con_checkout", sellerId, "brd_primary", "polar"],
      ["con_edd_primary", sellerId, "brd_primary", "edd"],
      ["con_edd_other", sellerId, "brd_other", "edd"],
      ["con_foreign", owner.sellerId, "brd_foreign", "edd"],
    ].map(([id, seller, brand, provider]) =>
      env.DB.prepare(
        `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
         VALUES (?, ?, ?, ?, 'live', 'unused')`,
      ).bind(id, seller, brand, provider),
    ),
    ...(
      [
        ["prd_theme", sellerId, "brd_primary", "Theme"],
        ["prd_bundle", sellerId, "brd_primary", "Bundle"],
        ["prd_other", sellerId, "brd_other", "Other"],
        ["prd_foreign", owner.sellerId, "brd_foreign", "Foreign"],
      ] as const
    ).flatMap(([id, seller, brand, name]) => [
      env.DB.prepare(
        "INSERT INTO products (id, seller_id, brand_id, slug, name) VALUES (?, ?, ?, ?, ?)",
      ).bind(id, seller, brand, id, name),
      env.DB.prepare(
        "INSERT INTO plans (id, seller_id, product_id, name) VALUES (?, ?, ?, 'Test plan')",
      ).bind(id.replace("prd_", "pln_"), seller, id),
    ]),
    ...[
      ["cus_buyer", sellerId],
      ["cus_foreign", owner.sellerId],
    ].map(([id, seller]) =>
      env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
        id,
        seller,
        `${id}@example.test`,
      ),
    ),
    ...[
      ["lic_theme", sellerId, "theme", "cus_buyer"],
      ["lic_theme_extra", sellerId, "theme", "cus_buyer"],
      ["lic_bundle", sellerId, "bundle", "cus_buyer"],
      ["lic_other", sellerId, "other", "cus_buyer"],
      ["lic_foreign", owner.sellerId, "foreign", "cus_foreign"],
    ].map(([id, seller, product, customer]) =>
      env.DB.prepare(
        `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'edd')`,
      ).bind(id, seller, id, id, `prd_${product}`, `pln_${product}`, customer),
    ),
    env.DB.prepare(
      `INSERT INTO checkouts (id, seller_id, brand_id, connection_id, plan_id, kind, amount, currency)
       VALUES ('chk_list', ?, 'brd_primary', 'con_checkout', 'pln_bundle', 'new', 3000, 'USD')`,
    ).bind(sellerId),
    ...[
      [
        "pay_direct",
        sellerId,
        "con_checkout",
        "cus_buyer",
        "lic_theme",
        null,
        "direct",
        null,
        firstDay,
      ],
      [
        "pay_checkout",
        sellerId,
        "con_checkout",
        "cus_buyer",
        null,
        "chk_list",
        "checkout",
        null,
        firstDay,
      ],
      ["pay_period", sellerId, "con_checkout", "cus_buyer", null, null, "period", null, firstDay],
      [
        "pay_edd_multi",
        sellerId,
        "con_edd_primary",
        "cus_buyer",
        null,
        null,
        "edd-order:42",
        "42",
        secondDay,
      ],
      [
        "pay_edd_other",
        sellerId,
        "con_edd_other",
        "cus_buyer",
        null,
        null,
        "edd-order:42",
        "42",
        secondDay,
      ],
      [
        "pay_unlinked",
        sellerId,
        "con_edd_primary",
        "cus_buyer",
        null,
        null,
        "edd-order:420",
        "420",
        thirdDay,
      ],
      [
        "pay_foreign",
        owner.sellerId,
        "con_foreign",
        "cus_foreign",
        "lic_foreign",
        null,
        "edd-order:42",
        "42",
        firstDay,
      ],
    ].map(([id, seller, connection, customer, license, checkout, externalId, order, date]) =>
      env.DB.prepare(
        `INSERT INTO payments (id, seller_id, connection_id, customer_id, license_id, checkout_id,
           external_payment_id, external_order_id, kind, amount, currency, paid_at, tax_amount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', 3000, 'USD', ?, 400)`,
      ).bind(id, seller, connection, customer, license, checkout, externalId, order, date),
    ),
    env.DB.prepare(
      `INSERT INTO license_periods (id, seller_id, license_id, payment_id, starts_at, ends_at)
       VALUES ('per_list', ?, 'lic_theme', 'pay_period', ?, ?)`,
    ).bind(sellerId, firstDay, secondDay),
    ...[
      ["xrf_theme", sellerId, "con_edd_primary", "42:11", "lic_theme"],
      ["xrf_theme_extra", sellerId, "con_edd_primary", "42:12", "lic_theme_extra"],
      ["xrf_bundle", sellerId, "con_edd_primary", "42:20", "lic_bundle"],
      ["xrf_other", sellerId, "con_edd_other", "42:11", "lic_other"],
      ["xrf_foreign", owner.sellerId, "con_foreign", "42:11", "lic_foreign"],
      ["xrf_misowned", sellerId, "con_edd_primary", "42:50", "lic_foreign"],
    ].map(([id, seller, connection, externalId, license]) =>
      env.DB.prepare(
        `INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id)
         VALUES (?, ?, ?, 'edd-order-license', ?, ?)`,
      ).bind(id, seller, connection, externalId, license),
    ),
    env.DB.prepare(
      `INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id,
         kind, amount, currency, refunded_at)
       VALUES ('ref_list', ?, 'pay_edd_multi', 'con_edd_primary', 'synthetic',
               'chargeback', 100, 'USD', ?)`,
    ).bind(sellerId, thirdDay),
  ]);
});

async function list(body = {}) {
  const response = await dashboard(path, { cookie, body });
  const output = (await response.json()) as { payments: Json[] };
  expect(response.status, JSON.stringify(output)).toBe(200);
  return output.payments;
}

it("shows each recorded product once and leaves an unlinked payment empty for the same buyer", async () => {
  const rows = await list();
  expect(
    rows.map(({ id, products }) => [id, products.map((product: Json) => product.name)]),
  ).toEqual([
    ["pay_unlinked", []],
    ["pay_edd_other", ["Other"]],
    ["pay_edd_multi", ["Bundle", "Theme"]],
    ["pay_period", ["Theme"]],
    ["pay_direct", ["Theme"]],
    ["pay_checkout", ["Bundle"]],
  ]);
  expect(rows.find(({ id }) => id === "pay_edd_multi")).toMatchObject({
    tax_amount: 400,
    fee_amount: null,
    net_amount: null,
    refunds: [{ id: "ref_list", kind: "chargeback", amount: 100 }],
  });
});

it("applies the seller's product and existing filters before the limit", async () => {
  const product = "prd_bundle";
  expect((await list({ product, limit: 1 })).map(({ id }) => id)).toEqual(["pay_edd_multi"]);
  expect(
    (
      await list({
        product,
        brand: "brd_primary",
        provider: "polar",
        from: firstDay,
        to: secondDay,
      })
    ).map(({ id }) => id),
  ).toEqual(["pay_checkout"]);
  expect(await list({ product: "prd_foreign" })).toEqual([]);
});

it("paginates both directions across equal dates without skipping or repeating payments", async () => {
  const first = await list({ limit: 2, sort: "oldest", provider: "polar" });
  expect(first.map(({ id }) => id)).toEqual(["pay_checkout", "pay_direct"]);
  expect(
    (await list({ before: first[1].id, limit: 2, sort: "oldest", provider: "polar" })).map(
      ({ id }) => id,
    ),
  ).toEqual(["pay_period"]);
  expect(
    (await list({ before: "pay_period", limit: 2, provider: "polar" })).map(({ id }) => id),
  ).toEqual(["pay_direct", "pay_checkout"]);
  expect(await list({ before: "pay_foreign", sort: "oldest" })).toEqual([]);
});

it("keeps the public payment response free of dashboard-only product data", async () => {
  const result = await api(readKey, "GET", "/v1/payments");
  expect(result.status).toBe(200);
  expect(result.body.payments).toHaveLength(1);
  expect(result.body.payments[0]).toMatchObject({ id: "pay_foreign" });
  expect(result.body.payments[0]).not.toHaveProperty("products");
});
