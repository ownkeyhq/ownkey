import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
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

describe("payments.listDashboard search, filters, types and amount sort", () => {
  const day = (n: number) => `2026-02-0${n}T00:00:00.000Z`;
  let seller: string;
  let toolbarCookie: string;
  let toolbarReadKey: string;

  beforeAll(async () => {
    const user = await seedDashboardUser();
    seller = user.sellerId;
    toolbarCookie = await signIn(user);
    const key = await dashboard(`${keyPath}create`, {
      cookie: toolbarCookie,
      body: { name: "Synthetic toolbar reader", scope: "read" },
    });
    expect(key.status).toBe(200);
    toolbarReadKey = ((await key.json()) as Json).key;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_toolbar', ?, 'toolbar', 'Toolbar')",
      ).bind(seller),
      ...[
        ["con_tb_polar", "polar"],
        ["con_tb_lemon", "lemonsqueezy"],
      ].map(([id, provider]) =>
        env.DB.prepare(
          `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
           VALUES (?, ?, 'brd_toolbar', ?, 'live', 'unused')`,
        ).bind(id, seller, provider),
      ),
      ...[
        ["prd_tb_a", "Alpha", "https://cdn.example.test/alpha.png"],
        ["prd_tb_b", "Beta", null],
      ].flatMap(([id, name, logo]) => [
        env.DB.prepare(
          "INSERT INTO products (id, seller_id, brand_id, slug, name, logo_url) VALUES (?, ?, 'brd_toolbar', ?, ?, ?)",
        ).bind(id, seller, id, name, logo),
        env.DB.prepare(
          "INSERT INTO plans (id, seller_id, product_id, name) VALUES (?, ?, ?, 'Test plan')",
        ).bind(`${id}_plan`, seller, id),
      ]),
      ...[
        ["cus_tb_ada", "ada@lovelace.example", "Ada Lovelace"],
        ["cus_tb_bob", "bob@example.test", null],
      ].map(([id, email, name]) =>
        env.DB.prepare(
          "INSERT INTO customers (id, seller_id, email, name) VALUES (?, ?, ?, ?)",
        ).bind(id, seller, email, name),
      ),
      ...[
        ["lic_tb_a", "prd_tb_a"],
        ["lic_tb_b", "prd_tb_b"],
      ].map(([id, product]) =>
        env.DB.prepare(
          `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
           VALUES (?, ?, ?, ?, ?, ?, 'cus_tb_ada', 'manual')`,
        ).bind(id, seller, id, id, product, `${product}_plan`),
      ),
      ...(
        [
          ["pay_tb_1", "con_tb_polar", "cus_tb_ada", "lic_tb_a", "new", 5000, "USD", "ORD-1001", 1],
          [
            "pay_tb_2",
            "con_tb_lemon",
            "cus_tb_bob",
            "lic_tb_b",
            "renewal",
            5000,
            "USD",
            "ORD-1002",
            2,
          ],
          [
            "pay_tb_3",
            "con_tb_lemon",
            "cus_tb_ada",
            "lic_tb_b",
            "upgrade",
            2000,
            "EUR",
            "ORD-2001",
            3,
          ],
          [
            "pay_tb_4",
            "con_tb_polar",
            "cus_tb_bob",
            "lic_tb_a",
            "renewal",
            9000,
            "USD",
            "ORD-1003",
            4,
          ],
          ["pay_tb_5", "con_tb_polar", null, null, "new", 5000, "USD", "ORD-9999", 5],
        ] as const
      ).map(([id, connection, customer, license, kind, amount, currency, order, n]) =>
        env.DB.prepare(
          `INSERT INTO payments (id, seller_id, connection_id, customer_id, license_id,
             external_payment_id, external_order_id, kind, amount, currency, paid_at, net_amount)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          id,
          seller,
          connection,
          customer,
          license,
          id,
          order,
          kind,
          amount,
          currency,
          day(n),
          n === 5 || n === 3 ? null : n === 4 ? -100 : 0,
        ),
      ),
      env.DB.prepare(
        `INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id,
           kind, amount, currency, refunded_at)
         VALUES ('ref_tb', ?, 'pay_tb_4', 'con_tb_polar', 'synthetic-tb', 'refund', 9000, 'USD', ?)`,
      ).bind(seller, day(6)),
      env.DB.prepare(
        `INSERT INTO historical_paddle_adjustments
         (id, seller_id, payment_id, connection_id, external_refund_id, external_order_id, kind, amount, currency, refunded_at)
         VALUES ('ref_tb_archived', ?, 'pay_tb_3', 'con_tb_lemon', 'synthetic-tb-archived', 'ORD-2001', 'refund', 500, 'EUR', ?)`,
      ).bind(seller, day(6)),
    ]);
  });

  async function page(body: Record<string, unknown>) {
    const response = await dashboard(path, { cookie: toolbarCookie, body });
    const output = (await response.json()) as { payments: Json[]; currencies: string[] };
    expect(response.status, JSON.stringify(output)).toBe(200);
    return output;
  }
  const ids = async (body: Record<string, unknown>) =>
    (await page(body)).payments.map(({ id }) => id);

  it.each([
    ["part of the customer's name", "LOVELACE", ["pay_tb_3", "pay_tb_1"]],
    ["part of the customer's email", "bob@exa", ["pay_tb_4", "pay_tb_2"]],
    ["part of the order id", "ord-100", ["pay_tb_4", "pay_tb_2", "pay_tb_1"]],
    ["the order id of a payment without a customer", "9999", ["pay_tb_5"]],
    ["another seller's customer", "cus_buyer@", []],
    ["LIKE wildcards as plain text", "%_%", []],
  ])("searches by %s", async (_case, q, expected) => {
    expect(await ids({ q })).toEqual(expected);
  });

  it("filters by several providers and several products together", async () => {
    expect(
      await ids({ providers: ["polar", "lemonsqueezy"], products: ["prd_tb_a", "prd_tb_b"] }),
    ).toEqual(["pay_tb_4", "pay_tb_3", "pay_tb_2", "pay_tb_1"]);
    expect(await ids({ providers: ["lemonsqueezy"] })).toEqual(["pay_tb_3", "pay_tb_2"]);
    expect(await ids({ products: ["prd_tb_a"], provider: "polar" })).toEqual([
      "pay_tb_4",
      "pay_tb_1",
    ]);
    expect(await ids({ products: ["prd_theme"] })).toEqual([]);
  });

  it.each([
    [["renewal"], ["pay_tb_4", "pay_tb_2"]],
    [["upgrade"], ["pay_tb_3"]],
    [["refunded"], ["pay_tb_4", "pay_tb_3"]],
    [
      ["new", "refunded"],
      ["pay_tb_5", "pay_tb_4", "pay_tb_3", "pay_tb_1"],
    ],
  ])(
    "filters types %j, a refund or an archived adjustment counting as refunded",
    async (types, expected) => {
      expect(await ids({ types })).toEqual(expected);
    },
  );

  it("sorts verified net amounts before unknown amounts and pages across equal known zeros", async () => {
    const first = await page({ sort: "amount", currency: "USD", limit: 2 });
    expect(first.payments.map(({ id, net_amount }) => [id, net_amount])).toEqual([
      ["pay_tb_2", 0],
      ["pay_tb_1", 0],
    ]);
    expect(first.currencies).toEqual(["EUR", "USD"]);
    const second = await page({ sort: "amount", currency: "USD", limit: 1, before: "pay_tb_1" });
    expect(second.payments.map(({ id, net_amount }) => [id, net_amount])).toEqual([
      ["pay_tb_4", -100],
    ]);
    expect(second.currencies).toEqual([]);
    const last = await page({ sort: "amount", currency: "USD", before: "pay_tb_4" });
    expect(last.payments.map(({ id, net_amount }) => [id, net_amount])).toEqual([
      ["pay_tb_5", null],
    ]);
    expect(await ids({ sort: "amount", currency: "USD", before: "pay_tb_5" })).toEqual([]);
    expect(await ids({ sort: "amount", currency: "EUR" })).toEqual(["pay_tb_3"]);
    expect(await ids({ sort: "amount", currency: "JPY" })).toEqual([]);
  });

  async function publicList(query: string) {
    const result = await api(toolbarReadKey, "GET", `/v1/payments${query}`);
    expect(result.status).toBe(200);
    return result.body.payments as Json[];
  }

  it("searches and combines public payment filters while accepting a single product", async () => {
    const matches = await publicList("?q=lovelace");
    expect(matches.map(({ id }) => id)).toEqual(["pay_tb_3", "pay_tb_1"]);
    expect(matches[0]).not.toHaveProperty("products");
    expect(
      (
        await publicList(
          "?products=prd_tb_a&products=prd_tb_b&providers=polar&providers=lemonsqueezy&types=new&types=renewal",
        )
      ).map(({ id }) => id),
    ).toEqual(["pay_tb_4", "pay_tb_2", "pay_tb_1"]);
    expect((await publicList("?product=prd_tb_a")).map(({ id }) => id)).toEqual([
      "pay_tb_4",
      "pay_tb_1",
    ]);
  });

  it("requires a currency and pages the public amount sort across equal amounts", async () => {
    expect((await api(toolbarReadKey, "GET", "/v1/payments?sort=amount")).status).toBe(400);
    const first = await publicList("?sort=amount&currency=USD&limit=2");
    expect(first.map(({ id }) => id)).toEqual(["pay_tb_4", "pay_tb_5"]);
    const secondPage = await publicList(`?sort=amount&currency=USD&before=${first[1]?.id}`);
    expect(secondPage.map(({ id }) => id)).toEqual(["pay_tb_2", "pay_tb_1"]);
  });

  it("carries the product logo with each payment's products", async () => {
    const [payment] = (await page({ q: "ORD-1001" })).payments;
    expect(payment?.products).toEqual([
      { id: "prd_tb_a", name: "Alpha", logo_url: "https://cdn.example.test/alpha.png" },
    ]);
  });

  it("refuses an amount sort without a currency and inputs past their bounds", async () => {
    for (const body of [
      { sort: "amount" },
      { currency: "USD" },
      { q: "or" },
      { types: ["chargeback"] },
      { providers: ["stripe"] },
      { products: Array.from({ length: 51 }, (_, i) => `prd_${i}`) },
    ]) {
      const response = await dashboard(path, { cookie: toolbarCookie, body });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
  });
});

it("filters and finds an EDD payment linked to a Paddle order as that Paddle order", async () => {
  const user = await seedDashboardUser("support");
  const { sellerId } = user;
  const linkCookie = await signIn(user);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_link', ?, 'link', 'Link')",
    ).bind(sellerId),
    ...[
      ["con_link_edd", "edd"],
      ["con_link_classic", "paddle_classic"],
    ].map(([id, provider]) =>
      env.DB.prepare(
        `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
         VALUES (?, ?, 'brd_link', ?, 'live', 'unused')`,
      ).bind(id, sellerId, provider),
    ),
    ...[
      ["pay_link_classic", "4401"],
      ["pay_link_edd", "4501"],
    ].map(([id, order]) =>
      env.DB.prepare(
        `INSERT INTO payments (id, seller_id, connection_id, external_payment_id, external_order_id,
           kind, amount, currency, paid_at)
         VALUES (?, ?, 'con_link_edd', ?, ?, 'new', 4900, 'USD', ?)`,
      ).bind(id, sellerId, id, order, firstDay),
    ),
    env.DB.prepare(
      `INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id)
       VALUES ('xrf_link', ?, 'con_link_classic', 'paddle-classic-initial-payment', '321-654', 'pay_link_classic')`,
    ).bind(sellerId),
  ]);
  const ids = async (body: Record<string, unknown>) => {
    const response = await dashboard(path, { cookie: linkCookie, body });
    const output = (await response.json()) as { payments: Json[] };
    expect(response.status, JSON.stringify(output)).toBe(200);
    return output.payments.map(({ id }) => id);
  };
  expect(await ids({ providers: ["paddle_classic"] })).toEqual(["pay_link_classic"]);
  expect(await ids({ providers: ["edd"] })).toEqual(["pay_link_edd"]);
  expect(await ids({ q: "321-654" })).toEqual(["pay_link_classic"]);
  expect(await ids({ q: "4401" })).toEqual(["pay_link_classic"]);
});
