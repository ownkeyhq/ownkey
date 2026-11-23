import { env } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { dashboard, keyPath, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, callTool, type Json } from "./helpers";

const customer = "cus_breakdown";
const emptyCustomer = "cus_empty";
const connection = "con_breakdown";
const path = "/app/ops/payments.listByCustomerWithMoney";
const paidAt = "2026-01-10T00:00:00.000Z";
let cookie: string;
let readKey: string;

beforeAll(async () => {
  const owner = await seedDashboardUser();
  const { sellerId } = owner;
  cookie = await signIn(owner);
  const key = await dashboard(`${keyPath}create`, {
    cookie,
    body: { name: "Synthetic payments reader", scope: "read" },
  });
  expect(key.status).toBe(200);
  readKey = ((await key.json()) as Json).key;

  await env.DB.batch([
    env.DB.prepare("INSERT INTO brands (id, seller_id, slug, name) VALUES (?, ?, ?, ?)").bind(
      "brd_breakdown",
      sellerId,
      "synthetic",
      "Synthetic brand",
    ),
    env.DB.prepare(
      `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
       VALUES (?, ?, 'brd_breakdown', 'polar', 'sandbox', 'unused')`,
    ).bind(connection, sellerId),
    env.DB.prepare(
      "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_imported', ?, 'imported', 'Imported brand')",
    ).bind(sellerId),
    env.DB.prepare(
      `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
       VALUES ('con_imported', ?, 'brd_imported', 'edd', 'live', 'unused')`,
    ).bind(sellerId),
    ...[customer, emptyCustomer].map((id) =>
      env.DB.prepare(
        `INSERT INTO customers (id, seller_id, email, name, created_at)
         VALUES (?, ?, ?, 'Test Buyer', '2026-01-12T00:00:00.000Z')`,
      ).bind(id, sellerId, `${id}@example.test`),
    ),
    ...[
      ["pay_legacy", 1900, "USD", null, null, null],
      ["pay_zero", 0, "JPY", 0, 0, 0],
      ["pay_negative", 2001, "KWD", 133, 3002, -1001],
    ].map(([id, amount, currency, tax, fee, net]) =>
      env.DB.prepare(
        `INSERT INTO payments (id, seller_id, customer_id, connection_id, external_payment_id,
           kind, amount, currency, paid_at, tax_amount, fee_amount, net_amount)
         VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?)`,
      ).bind(id, sellerId, customer, connection, id, amount, currency, paidAt, tax, fee, net),
    ),
    env.DB.prepare(
      `INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id, kind,
         amount, currency, refunded_at, tax_amount)
       VALUES ('ref_breakdown', ?, 'pay_legacy', ?, 'synthetic-refund', 'refund', 100, 'USD', ?, 20)`,
    ).bind(sellerId, connection, paidAt),
    env.DB.prepare(
      `INSERT INTO payments (id, seller_id, connection_id, external_payment_id, kind, amount, currency, paid_at)
       VALUES ('pay_earlier', ?, 'con_imported', 'earlier', 'new', 500, 'USD', '2026-01-09T23:59:59.999Z'),
              ('pay_later', ?, 'con_imported', 'later', 'new', 500, 'USD', '2026-01-11T00:00:00.000Z')`,
    ).bind(sellerId, sellerId),
    env.DB.prepare(
      `INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id, kind, amount, currency, refunded_at)
       VALUES ('ref_chargeback', ?, 'pay_negative', ?, 'chargeback', 'chargeback', 1000, 'KWD', '2026-01-13T00:00:00.000Z'),
              ('ref_partial', ?, 'pay_negative', ?, 'partial', 'refund', 100, 'KWD', '2026-01-11T00:00:00.000Z')`,
    ).bind(sellerId, connection, sellerId, connection),
  ]);
});

async function payments(query = "") {
  const result = await api(readKey, "GET", `/v1/payments${query}`);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body.payments as Json[];
}

it("returns the recorded activity date through the dashboard operation", async () => {
  const response = await dashboard("/app/ops/customers.list", {
    cookie,
    body: { sort: "activity" },
  });
  expect(response.status).toBe(200);
  const { customers } = (await response.json()) as { customers: Json[] };
  expect(customers).toMatchObject([{ id: emptyCustomer }, { id: customer, activity_at: paidAt }]);
  expect(customers[0]?.activity_at).toBe(customers[0]?.created_at);
});

it("filters seller payments by their connection's brand", async () => {
  expect((await payments("?brand=brd_breakdown")).map((row) => row.id)).toEqual([
    "pay_zero",
    "pay_negative",
    "pay_legacy",
  ]);
});

it.each([
  ["edd", ["pay_later", "pay_earlier"]],
  ["polar", ["pay_zero", "pay_negative", "pay_legacy"]],
])("filters seller payments by the %s provider", async (provider, ids) => {
  expect((await payments(`?provider=${provider}`)).map((row) => row.id)).toEqual(ids);
});

it("includes the lower paid-time boundary and excludes the upper boundary", async () => {
  expect(
    (await payments("?from=2026-01-10T00:00:00Z&to=2026-01-11T00:00:00Z")).map((row) => row.id),
  ).toEqual(["pay_zero", "pay_negative", "pay_legacy"]);
  expect((await payments("?from=2026-01-10T00:00:00.0001Z")).map((row) => row.id)).toEqual([
    "pay_later",
  ]);
});

it("pages by id across equal paid times", async () => {
  expect((await payments("?limit=2")).map((row) => row.id)).toEqual(["pay_later", "pay_zero"]);
  expect((await payments("?limit=2&before=pay_zero")).map((row) => row.id)).toEqual([
    "pay_negative",
    "pay_legacy",
  ]);
});

it("lists recorded money and joins each payment's refunds oldest first", async () => {
  const rows = await payments();
  expect(rows.find((row) => row.id === "pay_negative")).toMatchObject({
    provider: "polar",
    customer_email: "cus_breakdown@example.test",
    customer_name: "Test Buyer",
    tax_amount: 133,
    fee_amount: 3002,
    net_amount: -1001,
    refunds: [
      { id: "ref_partial", amount: 100, kind: "refund" },
      { id: "ref_chargeback", amount: 1000, kind: "chargeback" },
    ],
  });
  expect(rows[0]).toMatchObject({
    id: "pay_later",
    provider: "edd",
    customer_email: null,
    customer_name: null,
    tax_amount: null,
    fee_amount: null,
    net_amount: null,
    refunds: [],
  });
});

it("gets one seller payment with its refunds", async () => {
  const result = await api(readKey, "GET", "/v1/payments/pay_legacy");
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({
    id: "pay_legacy",
    provider: "polar",
    amount: 1900,
    currency: "USD",
    tax_amount: null,
    fee_amount: null,
    net_amount: null,
    refunds: [{ id: "ref_breakdown", amount: 100, currency: "USD" }],
  });
});

it("returns 404 for a missing payment", async () => {
  const result = await api(readKey, "GET", "/v1/payments/pay_missing");
  expect(result.status).toBe(404);
  expect(result.body).toEqual({
    error: { code: "not_found", message: 'No payment "pay_missing"' },
  });
});

it("returns recorded money, including zero and negative net, and preserves legacy nulls", async () => {
  const response = await dashboard(path, { cookie, body: { customer } });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(((await response.json()) as Json).payments).toMatchObject([
    { id: "pay_zero", amount: 0, currency: "JPY", tax_amount: 0, fee_amount: 0, net_amount: 0 },
    {
      id: "pay_negative",
      amount: 2001,
      currency: "KWD",
      tax_amount: 133,
      fee_amount: 3002,
      net_amount: -1001,
    },
    {
      id: "pay_legacy",
      amount: 1900,
      currency: "USD",
      tax_amount: null,
      fee_amount: null,
      net_amount: null,
      refunds: [{ id: "ref_breakdown", amount: 100, currency: "USD" }],
    },
  ]);
});

it("returns an empty list and requires valid input and a session for the owning seller", async () => {
  const empty = await dashboard(path, { cookie, body: { customer: emptyCustomer } });
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({ payments: [] });

  const foreign = await signIn(await seedDashboardUser("support"));
  const cases = [
    [{ body: { customer } }, 401, "signed_out"],
    [{ cookie, body: { customer }, headers: { Origin: "https://example.test" } }, 404, "not_found"],
    [{ cookie, body: {} }, 400, "invalid_input"],
    [{ cookie, body: "{" }, 400, "invalid_json"],
    [{ cookie: foreign, body: { customer } }, 404, "not_found"],
  ] as const;
  for (const [options, status, code] of cases) {
    const response = await dashboard(path, options);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
});

it("keeps the existing dashboard, REST and MCP payment and refund responses", async () => {
  const rest = await api(readKey, "GET", `/v1/customers/${customer}/payments`);
  expect(rest.status).toBe(200);
  const oldDashboard = await dashboard("/app/ops/payments.listByCustomer", {
    cookie,
    body: { customer },
  });
  expect(oldDashboard.status).toBe(200);
  expect(await oldDashboard.json()).toEqual(rest.body);

  const mcp = await callTool(readKey, "payments_listByCustomer", { customer });
  expect(mcp.isError).toBe(false);
  expect(mcp.data).toEqual(rest.body);
  const refunds = await api(readKey, "GET", "/v1/payments/pay_legacy/refunds");
  expect(refunds.status).toBe(200);
  expect(rest.body.payments[2].refunds).toEqual(refunds.body.refunds);
  for (const row of [...rest.body.payments, ...refunds.body.refunds]) {
    expect(row).not.toHaveProperty("tax_amount");
    expect(row).not.toHaveProperty("fee_amount");
    expect(row).not.toHaveProperty("net_amount");
    expect(row).not.toHaveProperty("tax_behavior");
  }
  const newTool = await callTool(readKey, "payments_listByCustomerWithMoney", { customer });
  expect(newTool.isError).toBe(true);
  expect(newTool.data).toMatchObject({ error: { code: "unknown_tool" } });
});
