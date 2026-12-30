import { env } from "cloudflare:test";
import { addInterval } from "@ownkey/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import recorded from "../../../packages/core/test/fixtures/lemonsqueezy/licenses.json";
import { api, createFixtureConnection, type Json, seedSeller } from "./helpers";
import {
  drain,
  invoice,
  order,
  post,
  seedLicense,
  seedWorld,
  subscription,
  type World,
  webhookBody,
} from "./lemonsqueezy";

const lsApiKey = "lsq_fixture_api_key_0123456789";
const parts = ["customers", "payments", "subscriptions", "licenses"];

let world: World;
let store: string;
let fetched: string[];
let afterFetch: (path: string) => void;
let limitedPath: string | undefined;

function keyOf(label: string): Json {
  return recorded.keys[recorded.picks.indexOf(label)] as Json;
}

function pages(): Record<string, Json> {
  const page = (data: Json[], next: string | null = null) => ({ data, links: { next } });
  const keys = recorded.keys as Json[];
  const second = `https://api.lemonsqueezy.com/v1/license-keys?filter[store_id]=${store}&page[number]=2&page[size]=100`;
  const out: Record<string, Json> = {
    [`/v1/stores/${store}`]: {
      data: { type: "stores", id: store, attributes: { name: "Lazy Blocks", currency: "USD" } },
    },
    [`/v1/customers?filter[store_id]=${store}&page[size]=100`]: page(recorded.customers),
    [`/v1/orders?filter[store_id]=${store}&page[size]=100`]: page(recorded.orders),
    [`/v1/subscription-invoices?filter[store_id]=${store}&page[size]=100`]: page(recorded.invoices),
    [`/v1/subscriptions?filter[store_id]=${store}&page[size]=100`]: page(recorded.subscriptions),
    [`/v1/license-keys?filter[store_id]=${store}&page[size]=100`]: page(keys.slice(0, 6), second),
    [`/v1/license-keys?filter[store_id]=${store}&page[number]=2&page[size]=100`]: page(
      keys.slice(6),
    ),
    "/v1/license-key-instances?page[size]=100": page([
      ...(recorded.instances as Json[]),
      {
        type: "license-key-instances",
        id: "99999",
        attributes: {
          license_key_id: 424242,
          identifier: "0f0f0f0f-0000-4000-8000-000000000000",
          name: "https://someone-else.example.com",
          created_at: "2026-01-01T00:00:00.000000Z",
          updated_at: "2026-01-01T00:00:00.000000Z",
        },
      },
    ]),
  };
  for (const [id, price] of Object.entries(recorded.prices)) {
    out[`/v1/prices/${id}`] = { data: { type: "prices", id, attributes: price } };
  }
  for (const [id, variant] of Object.entries(recorded.items)) {
    out[`/v1/order-items/${id}`] = {
      data: { type: "order-items", id, attributes: { variant_id: variant } },
    };
  }
  return out;
}

let all: Record<string, Json> = {};

function install() {
  all = pages();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host !== "api.lemonsqueezy.com") throw new Error(`unexpected fetch ${url.host}`);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${lsApiKey}`) {
      return new Response("{}", { status: 401 });
    }
    const path = decodeURIComponent(url.pathname + url.search);
    fetched.push(path);
    if (path === limitedPath)
      return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
    const body = all[path];
    afterFetch(path);
    return body ? Response.json(body) : new Response("{}", { status: 404 });
  });
}

async function run() {
  return api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
    connection: world.connection,
    parts,
  });
}

async function runUntilDone() {
  for (let i = 0; i < 10; i++) {
    const res = await run();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    if (res.body.done) return res.body;
  }
  throw new Error("import never finished");
}

async function license(label: string): Promise<Json> {
  return env.DB.prepare("SELECT * FROM licenses WHERE seller_id = ? AND key = ?")
    .bind(world.seller.sellerId, keyOf(label).attributes.key)
    .first<Json>();
}

async function state() {
  const out: Record<string, unknown[]> = {};
  for (const table of [
    "licenses",
    "license_periods",
    "payments",
    "refunds",
    "subscriptions",
    "customers",
    "customer_accounts",
    "activations",
    "external_refs",
  ]) {
    out[table] = (
      await env.DB.prepare(`SELECT * FROM ${table} WHERE seller_id = ? ORDER BY id`)
        .bind(world.seller.sellerId)
        .all()
    ).results;
  }
  out.lemon_instance_ids = (
    await env.DB.prepare(`SELECT external.* FROM lemon_instance_ids external
      JOIN activations a ON a.id = external.activation_id
      WHERE a.seller_id = ? ORDER BY external.license_id, external.instance_id`)
      .bind(world.seller.sellerId)
      .all()
  ).results;
  return out;
}

const iso = (ls: string) => new Date(ls).toISOString();

beforeEach(async () => {
  world = await seedWorld();
  store = (
    await env.DB.prepare("SELECT external_store_id AS s FROM connections WHERE id = ?")
      .bind(world.connection)
      .first<{ s: string }>()
  )?.s as string;
  fetched = [];
  afterFetch = () => {};
  limitedPath = undefined;
  install();
});
afterEach(() => vi.restoreAllMocks());

describe("Lemon Squeezy import, parts customers, payments, subscriptions and licenses", () => {
  it("stops before the licenses of a full trial, and goes on once the seller pays", async () => {
    const { sellerId } = world.seller;
    const { id } = await seedLicense(world);
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE sellers SET trial_ends_at = '2099-01-01T00:00:00.000Z' WHERE id = ?",
      ).bind(sellerId),
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9999)
          INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
          SELECT id || '_' || i, seller_id, 'FULL-' || i, 'FULL-' || i, product_id, plan_id, customer_id, 'manual'
          FROM licenses, n WHERE id = ?`,
      ).bind(id),
    ]);
    let refused = await run();
    for (let i = 0; i < 10 && refused.status === 200 && !refused.body.done; i++)
      refused = await run();
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.error.code).toBe("trial_license_limit");
    const status = () =>
      api(world.seller.admin, "GET", `/v1/imports?connection=${world.connection}`);
    expect((await status()).text).toContain('"failure":"trial_limit"');
    // A run that stopped before the message named the account owner.
    await env.DB.prepare("UPDATE import_runs SET error = ? WHERE error LIKE 'The free trial%'")
      .bind(
        "The free trial holds up to 10,000 licenses. A paid plan lifts this limit: open Plan and usage in the dashboard or write to support@ownkey.dev.",
      )
      .run();
    expect((await status()).text).toContain('"failure":"trial_limit"');
    const total = () =>
      env.DB.prepare("SELECT count(*) AS n FROM licenses WHERE seller_id = ?")
        .bind(sellerId)
        .first("n");
    expect(await total()).toBe(10_000);

    await env.DB.prepare("UPDATE sellers SET plan = 'pro' WHERE id = ?").bind(sellerId).run();
    await runUntilDone();
    expect(await total()).toBeGreaterThan(10_000);
  });

  it("imports valid country codes and keeps customers with invalid country data", async () => {
    all[`/v1/customers?filter[store_id]=${store}&page[size]=100`] = {
      data: [
        {
          type: "customers",
          id: "11",
          attributes: { name: null, email: "a@example.test", country: " gb " },
        },
        {
          type: "customers",
          id: "12",
          attributes: { name: null, email: "b@example.test", country: "ZZ" },
        },
        {
          type: "customers",
          id: "13",
          attributes: { name: null, email: "c@example.test", country: 123 },
        },
      ],
      links: { next: null },
    };
    expect(
      await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
        connection: world.connection,
        parts: ["customers"],
      }),
    ).toMatchObject({ status: 200, body: { done: true } });
    const { results } = await env.DB.prepare(
      "SELECT email, country FROM customers WHERE seller_id = ? ORDER BY email",
    )
      .bind(world.seller.sellerId)
      .all();
    expect(results).toEqual([
      { email: "a@example.test", country: "GB" },
      { email: "b@example.test", country: null },
      { email: "c@example.test", country: null },
    ]);
  });

  it("lets exactly one same-store connection write orders on concurrent first calls", async () => {
    const sandbox = await createFixtureConnection(world.seller.admin, {
      brand: "lazy-blocks",
      provider: "lemonsqueezy",
      mode: "sandbox",
      api_key: lsApiKey,
      store_id: store,
    });
    expect(sandbox.status).toBe(200);
    const importPayments = (connection: string, rerun = false, actor = world.seller.admin) =>
      api(actor, "POST", "/v1/imports/lemonsqueezy/run", {
        connection,
        parts: ["payments"],
        rerun,
      });
    const connections = [world.connection, sandbox.body.id];
    expect((await importPayments(sandbox.body.id, false, world.seller.read)).status).toBe(403);
    const responses = await Promise.all(
      connections.map((connection) => importPayments(connection)),
    );
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = connections[responses.findIndex(({ status }) => status === 200)];
    const loser = connections[responses.findIndex(({ status }) => status === 409)];
    expect(responses.find(({ status }) => status === 409)?.body.error.code).toBe("conflict");
    expect(fetched.filter((path) => path.startsWith("/v1/orders?"))).toHaveLength(1);
    const imported = await state();
    const payments = imported.payments ?? [];
    const refs = imported.external_refs ?? [];
    expect(payments.length).toBeGreaterThan(0);
    expect(refs.length).toBeGreaterThan(0);
    expect([...payments, ...refs].every((row) => (row as Json).connection_id === winner)).toBe(
      true,
    );
    expect(
      (await api(world.seller.read, "GET", `/v1/imports?connection=${loser}`)).body.runs,
    ).toEqual([]);
    expect((await importPayments(loser, true)).status).toBe(409);
    expect((await importPayments(winner, true)).body).toMatchObject({
      done: true,
      progress: "done",
    });
    expect((await state()).payments).toEqual(payments);
  });

  it("scopes a prior import claim to the seller and the store number", async () => {
    await runUntilDone();
    const other = await seedSeller("other-lemon-importer");
    await api(other.admin, "POST", "/v1/brands", { slug: "other", name: "Other" });
    const connection = await createFixtureConnection(other.admin, {
      brand: "other",
      provider: "lemonsqueezy",
      mode: "live",
      api_key: lsApiKey,
      store_id: store,
    });
    const result = await api(other.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: connection.body.id,
      parts: ["payments"],
    });
    expect(result.body).toMatchObject({ done: true });
    expect(
      (await api(other.read, "GET", `/v1/imports?connection=${world.connection}`)).status,
    ).toBe(404);
  });

  it("separates a stable no-progress checkpoint from a genuine API wait and resumes", async () => {
    const endpoint = "/v1/imports/lemonsqueezy/run";
    const input = { connection: world.connection, parts: ["payments"] };
    const status = () =>
      api(world.seller.read, "GET", `/v1/imports?connection=${world.connection}`);
    const ordersPath = `/v1/orders?filter[store_id]=${store}&page[size]=100`;
    const next = "https://api.lemonsqueezy.com/v1/orders?cursor=synthetic-opaque-marker";
    const nextPath = "/v1/orders?cursor=synthetic-opaque-marker";
    const original = all[ordersPath];
    all[ordersPath] = { data: [], links: { next } };
    all[nextPath] = { data: [], links: { next } };

    const realNow = Date.now.bind(Date);
    let late = false;
    afterFetch = (path) => {
      if (path === ordersPath) late = true;
    };
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => (late ? realNow() + 30_000 : realNow()));
    expect((await api(world.seller.admin, "POST", endpoint, input)).body.progress).toBe("advanced");
    clock.mockRestore();
    afterFetch = () => {};
    const stalled = await api(world.seller.admin, "POST", endpoint, input);
    expect(stalled.body).toMatchObject({ done: false, progress: "stalled", wait_seconds: null });
    const read = await status();
    expect(read.body.phases.find((phase: Json) => phase.part === "payments")).toMatchObject({
      status: "stalled",
      last_progress_at: expect.any(String),
    });
    expect(stalled.text + read.text).not.toContain("synthetic-opaque-marker");
    expect(stalled.text + read.text).not.toContain(lsApiKey);

    limitedPath = nextPath;
    expect((await api(world.seller.admin, "POST", endpoint, input)).body).toMatchObject({
      done: false,
      progress: "waiting",
      wait_seconds: 0,
    });
    expect(
      (await status()).body.phases.find((phase: Json) => phase.part === "payments").status,
    ).toBe("paused");
    limitedPath = undefined;
    all[nextPath] = original;
    expect((await api(world.seller.admin, "POST", endpoint, input)).body).toMatchObject({
      done: true,
      progress: "done",
    });
    expect(((await state()).payments ?? []).length).toBeGreaterThan(0);
  });

  it("keeps advancing when a completed part uses the rest of the call budget", async () => {
    const realNow = Date.now.bind(Date);
    let late = false;
    afterFetch = (path) => {
      if (path.startsWith("/v1/customers?")) late = true;
    };
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => (late ? realNow() + 30_000 : realNow()));
    const first = await run();
    clock.mockRestore();
    afterFetch = () => {};
    expect(first.body).toMatchObject({ done: false, progress: "advanced", wait_seconds: null });
    expect(fetched.some((path) => path.startsWith("/v1/orders?"))).toBe(false);
    const read = await api(world.seller.read, "GET", `/v1/imports?connection=${world.connection}`);
    expect(read.body.phases.find((phase: Json) => phase.part === "payments").status).toBe(
      "not_started",
    );
    expect((await run()).body).toMatchObject({ done: true, progress: "done" });
  });

  it("keeps advancing when the next part starts just before the deadline", async () => {
    const start = Date.now();
    let elapsed = 0;
    afterFetch = (path) => {
      if (path.startsWith("/v1/customers?")) elapsed = 19_500;
      if (path.startsWith("/v1/stores/")) elapsed = 30_000;
    };
    const clock = vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
    const endpoint = "/v1/imports/lemonsqueezy/run";
    const input = { connection: world.connection, parts: ["customers", "subscriptions"] };
    const first = await api(world.seller.admin, "POST", endpoint, input);
    clock.mockRestore();
    afterFetch = () => {};
    expect(first.body).toMatchObject({ done: false, progress: "advanced", wait_seconds: null });
    expect(fetched).toContain(`/v1/stores/${store}`);
    expect(fetched.some((path) => path.startsWith("/v1/subscriptions?"))).toBe(false);
    const read = await api(world.seller.read, "GET", `/v1/imports?connection=${world.connection}`);
    expect(read.body.phases.find((phase: Json) => phase.part === "subscriptions").status).toBe(
      "paused",
    );
    expect((await api(world.seller.admin, "POST", endpoint, input)).body).toMatchObject({
      done: true,
      progress: "done",
    });
  });

  it("uses the API subscription processor and preserves unknown legacy values", async () => {
    const path = `/v1/subscriptions?filter[store_id]=${store}&page[size]=100`;
    all["/v1/prices/42"] = { data: { attributes: { unit_price: 4900 } } };
    all[path] = {
      data: [
        {
          type: "subscriptions",
          id: "900",
          attributes: subscription("900", { processor: "paypal" }),
        },
        {
          type: "subscriptions",
          id: "901",
          attributes: {
            ...subscription("901"),
            payment_processor: undefined,
            card_brand: "paypal",
          },
        },
        {
          type: "subscriptions",
          id: "902",
          attributes: subscription("902", { processor: "PayPal" }),
        },
        { type: "orders", id: "903", attributes: subscription("903", { processor: "paypal" }) },
      ],
    };
    const request = { connection: world.connection, parts: ["subscriptions"] };
    const rows = async () =>
      (
        await env.DB.prepare(
          "SELECT external_subscription_id, payment_method FROM subscriptions WHERE connection_id = ? ORDER BY external_subscription_id",
        )
          .bind(world.connection)
          .all()
      ).results;
    expect(
      await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", request),
    ).toMatchObject({ status: 200, body: { done: true } });
    expect(await rows()).toEqual([
      { external_subscription_id: "900", payment_method: "paypal" },
      { external_subscription_id: "901", payment_method: null },
      { external_subscription_id: "902", payment_method: null },
    ]);
    await env.DB.prepare(
      "UPDATE subscriptions SET payment_method = 'legacy_wallet' WHERE connection_id = ? AND external_subscription_id = '902'",
    )
      .bind(world.connection)
      .run();
    for (const row of all[path].data) {
      row.attributes.updated_at = "2027-03-01T00:00:00Z";
      row.attributes.payment_processor = null;
    }
    expect(
      await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
        ...request,
        rerun: true,
      }),
    ).toMatchObject({ status: 200, body: { done: true } });
    expect(await rows()).toEqual([
      { external_subscription_id: "900", payment_method: "paypal" },
      { external_subscription_id: "901", payment_method: null },
      { external_subscription_id: "902", payment_method: "legacy_wallet" },
    ]);
  });

  it("imports every key with one period ending at the source's date", async () => {
    const result = await runUntilDone();
    const byPart = Object.fromEntries(result.runs.map((r: Json) => [r.part, r.counts]));
    expect(byPart.licenses).toMatchObject({
      licenses_seen: 12,
      activations_seen: 10,
      licenses_without_source_date: 1,
    });
    const expected: Record<string, string | null> = {};
    for (const [i, label] of recorded.picks.entries()) {
      const key = (recorded.keys as Json[])[i].attributes;
      const sub = (recorded.subscriptions as Json[]).find(
        (s) => s.attributes.order_id === key.order_id,
      )?.attributes;
      const source = key.expires_at ?? sub?.ends_at ?? sub?.renews_at ?? null;
      if (source !== null) expected[label] = iso(source);
    }
    for (const [label, date] of Object.entries(expected)) {
      expect((await license(label)).paid_until, label).toBe(date);
    }
    const periods = await env.DB.prepare(
      "SELECT count(*) AS n, count(DISTINCT license_id) AS licenses FROM license_periods WHERE seller_id = ?",
    )
      .bind(world.seller.sellerId)
      .first<Json>();
    expect(periods).toEqual({ n: 12, licenses: 12 });
  });

  it("gives a subscription key without any source date one interval from its last payment", async () => {
    await runUntilDone();
    const order = (recorded.orders as Json[]).find(
      (o) => Number(o.id) === keyOf("suspended, no dates").attributes.order_id,
    );
    const paid = new Date(order.attributes.created_at);
    paid.setUTCFullYear(paid.getUTCFullYear() + 1);
    expect((await license("suspended, no dates")).paid_until).toBe(paid.toISOString());
  });

  it.each(["live", "sandbox"])(
    "disables keys whose first payment was refunded or charged back, and no other, from a %s store",
    async (mode) => {
      await env.DB.prepare("UPDATE connections SET mode = ? WHERE id = ?")
        .bind(mode, world.connection)
        .run();
      await runUntilDone();
      const reasons: Record<string, string | null> = {};
      for (const label of recorded.picks) reasons[label] = (await license(label)).disabled_reason;
      expect(reasons).toEqual({
        "active with renewals": null,
        "active, first year": null,
        "cancelled, key expires before the subscription ends": "refund",
        "cancelled, still active": null,
        expired: null,
        "first order refunded": "refund",
        "renewal refunded": null,
        unpaid: null,
        unlimited: null,
        chargeback: "chargeback",
        disabled: "chargeback",
        "suspended, no dates": null,
      });
    },
  );

  it("records orders and renewal invoices as payments with their dates and adds no time for them", async () => {
    await runUntilDone();
    const paid = (recorded.orders as Json[]).length;
    const renewals = (recorded.invoices as Json[]).filter(
      (i) =>
        i.attributes.billing_reason !== "initial" &&
        ["paid", "refunded", "partial_refund", "chargeback"].includes(i.attributes.status),
    ).length;
    const row = await env.DB.prepare(
      "SELECT count(*) AS n, count(imported_at) AS imported, count(license_id) AS linked FROM payments WHERE seller_id = ?",
    )
      .bind(world.seller.sellerId)
      .first<Json>();
    expect(row).toEqual({ n: paid + renewals, imported: paid + renewals, linked: paid + renewals });
  });

  it("records order and invoice tax evidence for new imported payments", async () => {
    const orders = all[`/v1/orders?filter[store_id]=${store}&page[size]=100`];
    const invoices = all[`/v1/subscription-invoices?filter[store_id]=${store}&page[size]=100`];
    orders.data = [
      ...orders.data,
      {
        id: "81001",
        attributes: { ...order("81001", { total: 3900, tax: 623 }), tax_inclusive: true },
      },
    ];
    invoices.data = [
      ...invoices.data,
      {
        id: "81002",
        attributes: { ...invoice({ total: 3900, tax: 0 }), tax_inclusive: false },
      },
    ];
    const res = await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: world.connection,
      parts: ["payments"],
    });
    expect(res.status, res.text).toBe(200);
    const { results } = await env.DB.prepare(
      `SELECT external_payment_id, amount, tax_amount, fee_amount, net_amount, currency, tax_behavior
       FROM payments WHERE connection_id = ? AND external_payment_id IN ('81001', 'invoice:81002')
         AND imported_at IS NOT NULL ORDER BY external_payment_id`,
    )
      .bind(world.connection)
      .all<Json>();
    expect(results).toEqual([
      {
        external_payment_id: "81001",
        amount: 3277,
        tax_amount: 623,
        fee_amount: null,
        net_amount: null,
        currency: "USD",
        tax_behavior: "inclusive",
      },
      {
        external_payment_id: "invoice:81002",
        amount: 3900,
        tax_amount: 0,
        fee_amount: null,
        net_amount: null,
        currency: "USD",
        tax_behavior: "exclusive",
      },
    ]);
  });

  it("locks the subscription's current item price, the larger limit, and the activations' kinds", async () => {
    await runUntilDone();
    const first = await license("active, first year");
    const sub = (recorded.subscriptions as Json[]).find(
      (s) => s.attributes.order_id === keyOf("active, first year").attributes.order_id,
    );
    const price = (recorded.prices as Json)[sub.attributes.first_subscription_item.price_id];
    expect(first.locked_renewal_amount).toBe(price.unit_price);
    expect(first.activation_limit).toBe(20);
    expect((await license("unlimited")).activation_limit).toBeNull();
    const kinds = await env.DB.prepare(
      "SELECT kind, count(*) AS n FROM activations WHERE seller_id = ? GROUP BY kind ORDER BY kind",
    )
      .bind(world.seller.sellerId)
      .all<Json>();
    expect(kinds.results).toEqual([
      { kind: "local", n: 2 },
      { kind: "production", n: 6 },
      { kind: "staging", n: 2 },
    ]);
  });

  it("imports two Lemon IDs on one normalized site and releases only the requested ID", async () => {
    const first = (recorded.instances as Json[])[0];
    const firstUrl = new URL(first.attributes.name);
    const secondId = "3c0a11a5-0000-4000-8000-000000000001";
    all["/v1/license-key-instances?page[size]=100"].data.push({
      type: "license-key-instances",
      id: "81001",
      attributes: {
        ...first.attributes,
        identifier: secondId,
        name: firstUrl.host + firstUrl.pathname,
      },
    });
    await runUntilDone();
    const license = (recorded.keys as Json[]).find(
      (row) => row.id === String(first.attributes.license_key_id),
    );
    const key = license.attributes.key;
    const firstId = first.attributes.identifier;
    const base = `/v1/products/${world.product.id}/licenses`;
    const validate = (instance_id: string, licenseKey = key) =>
      api(null, "POST", `${base}/validate`, { key: licenseKey, instance_id });
    const release = (instance_id: string) =>
      api(null, "POST", `${base}/deactivate`, { key, instance_id });
    const saved = await env.DB.prepare(`SELECT a.id, a.instance_id, a.deactivated_at
      FROM activations a JOIN licenses l ON l.id = a.license_id
      WHERE l.seller_id = ? AND l.key = ? AND a.instance_id IN (?, ?)`)
      .bind(world.seller.sellerId, key, firstId, secondId)
      .all();
    expect(saved.results).toEqual([
      { id: expect.any(String), instance_id: firstId, deactivated_at: null },
    ]);
    for (const id of [firstId, secondId]) {
      expect((await validate(id)).body.activation).toMatchObject({ instance_id: id });
    }
    const other = await seedLicense(world);
    expect((await validate(secondId, other.key)).body.activation).toBeNull();

    expect((await release(firstId)).body).toEqual({ deactivated: true });
    expect((await release(firstId)).body).toEqual({ deactivated: false });
    expect((await validate(firstId)).body.activation).toBeNull();
    expect((await validate(secondId)).body.activation).toMatchObject({ instance_id: secondId });
    expect(
      (
        await api(null, "POST", `${base}/validate`, {
          key,
          site_url: first.attributes.name,
        })
      ).body.activation,
    ).toMatchObject({ instance_id: secondId });
    expect((await release(secondId)).body).toEqual({ deactivated: true });
    expect((await validate(secondId)).body.activation).toBeNull();
    expect(
      await env.DB.prepare("SELECT deactivated_at FROM activations WHERE id = ?")
        .bind(saved.results[0]?.id)
        .first("deactivated_at"),
    ).toEqual(expect.any(String));
  });

  it("rule-18: a rerun after done creates nothing and changes nothing", async () => {
    await runUntilDone();
    const before = await state();
    fetched = [];
    const res = await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: world.connection,
      parts,
      rerun: true,
    });
    expect(res.status).toBe(200);
    if (!res.body.done) await runUntilDone();
    expect(fetched.some((p) => p.startsWith("/v1/license-keys"))).toBe(true);
    expect(await state()).toEqual(before);
  });

  it("resumes a part at the page where the time budget stopped it", async () => {
    const realNow = Date.now.bind(Date);
    let late = false;
    afterFetch = (path) => {
      if (path.startsWith("/v1/license-keys") && !path.includes("page[number]=2")) late = true;
    };
    vi.spyOn(Date, "now").mockImplementation(() => (late ? realNow() + 3_600_000 : realNow()));
    const stopped = await run();
    expect(stopped.body.done).toBe(false);
    expect(stopped.body.runs.at(-1)).toMatchObject({ part: "licenses", status: "running" });
    late = false;
    afterFetch = () => {};
    fetched = [];
    const done = await runUntilDone();
    expect(done.done).toBe(true);
    expect(fetched.filter((p) => p.startsWith("/v1/license-keys"))).toEqual([
      `/v1/license-keys?filter[store_id]=${store}&page[number]=2&page[size]=100`,
    ]);
    const count = await env.DB.prepare("SELECT count(*) AS n FROM licenses WHERE seller_id = ?")
      .bind(world.seller.sellerId)
      .first<{ n: number }>();
    expect(count?.n).toBe(12);
  });

  it("rule-19: a key's license, its period and its paid_until are written in one batch", async () => {
    const victim = keyOf("expired").attributes.key;
    await env.DB.prepare(
      `CREATE TRIGGER fail_period BEFORE INSERT ON license_periods
       WHEN (SELECT key FROM licenses WHERE id = NEW.license_id) = '${victim}'
       BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
    ).run();
    try {
      const res = await run();
      for (let i = 0; i < 6 && res.status === 200 && !res.body.done; i++) {
        const next = await run();
        if (next.status !== 200) break;
      }
      const orphans = await env.DB.prepare(
        "SELECT count(*) AS n FROM licenses l WHERE l.seller_id = ? AND NOT EXISTS (SELECT 1 FROM license_periods p WHERE p.license_id = l.id)",
      )
        .bind(world.seller.sellerId)
        .first<{ n: number }>();
      expect(orphans?.n).toBe(0);
      expect(await license("expired")).toBeNull();
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_period").run();
    }
    await runUntilDone();
    expect((await license("expired")).paid_until).toBe(iso(keyOf("expired").attributes.expires_at));
  });

  it("labels each imported period lemonsqueezy_import, with or without a payment, and a period added later by hand manual", async () => {
    await runUntilDone();
    const imported = await env.DB.prepare(
      `SELECT l.id, p.payment_id FROM licenses l JOIN license_periods p ON p.id = 'per_' || substr(l.id, 5)
       WHERE l.seller_id = ? ORDER BY l.id`,
    )
      .bind(world.seller.sellerId)
      .all<{ id: string; payment_id: string | null }>();
    const unpaid = imported.results.find((r) => r.payment_id === null);
    const paid = imported.results.find((r) => r.payment_id !== null);
    if (!unpaid || !paid)
      throw new Error("The fixture needs imported periods with and without a payment");
    const path = `/v1/licenses/${unpaid.id}`;
    expect(
      await api(world.seller.admin, "POST", `${path}/periods`, {
        starts_at: "2099-01-01T00:00:00.000Z",
        ends_at: "2099-02-01T00:00:00.000Z",
      }),
    ).toMatchObject({ status: 200 });
    const got = await api(world.seller.admin, "GET", path);
    expect(got.body.periods.map((p: Json) => [p.id, p.origin])).toEqual([
      [`per_${unpaid.id.slice(4)}`, "lemonsqueezy_import"],
      [expect.not.stringMatching(`^per_${unpaid.id.slice(4)}$`), "manual"],
    ]);
    const paidPeriods = (await api(world.seller.admin, "GET", `/v1/licenses/${paid.id}`)).body
      .periods;
    expect(paidPeriods.map((p: Json) => [p.id, p.payment_id, p.origin])).toEqual([
      [`per_${paid.id.slice(4)}`, paid.payment_id, "lemonsqueezy_import"],
    ]);
  });

  it("dry run counts what each part would read", async () => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ data: [], meta: { page: { total: 7 } } }),
    );
    const res = await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/plan", {
      connection: world.connection,
      parts,
    });
    expect(res.body.records).toEqual({
      customers: 7,
      orders: 7,
      "subscription-invoices": 7,
      subscriptions: 7,
      "license-keys": 7,
    });
  });
});

describe("import and webhooks together", () => {
  const label = "active with renewals";
  const subscriptionOf = () =>
    (recorded.subscriptions as Json[]).find(
      (s) => s.attributes.order_id === keyOf(label).attributes.order_id,
    );
  const renewalOf = () =>
    (recorded.invoices as Json[]).find(
      (i) =>
        i.attributes.subscription_id === Number(subscriptionOf().id) &&
        i.attributes.billing_reason === "renewal",
    );
  const source = () => iso(subscriptionOf().attributes.renews_at);

  it("counts a renewal once when its webhook arrived before the import", async () => {
    const renewal = renewalOf();
    const res = await post(
      world.connection,
      webhookBody(
        "subscription_payment_success",
        "subscription-invoices",
        renewal.id,
        renewal.attributes,
      ),
    );
    expect(res.status).toBe(200);
    await drain(world.connection);
    await runUntilDone();
    expect((await license(label)).paid_until).toBe(source());
    const own = await env.DB.prepare(
      "SELECT count(*) AS n FROM license_periods WHERE license_id = ?",
    )
      .bind((await license(label)).id)
      .first<{ n: number }>();
    expect(own?.n).toBe(1);
  });

  it("disables a test key when the webhook of its refunded order arrived before the import", async () => {
    await env.DB.prepare("UPDATE connections SET mode = 'sandbox' WHERE id = ?")
      .bind(world.connection)
      .run();
    const refunded = (recorded.orders as Json[]).find(
      ({ id }) => id === String(keyOf("first order refunded").attributes.order_id),
    );
    const paid = { ...refunded?.attributes, status: "paid", refunded: false, refunded_amount: 0 };
    await post(world.connection, webhookBody("order_created", "orders", refunded?.id, paid));
    await drain(world.connection);
    await runUntilDone();
    expect((await license("first order refunded")).disabled_reason).toBe("refund");
  });

  it("takes a renewal paid between two imports from the second import's date", async () => {
    const sub = subscriptionOf();
    const later = addInterval(source(), "year", 1);
    const subsPage = all[`/v1/subscriptions?filter[store_id]=${store}&page[size]=100`];
    await runUntilDone();
    expect((await license(label)).paid_until).toBe(source());
    const moved = {
      ...sub,
      attributes: { ...sub.attributes, renews_at: later, updated_at: later },
    };
    subsPage.data = subsPage.data.map((s: Json) => (s.id === sub.id ? moved : s));
    const invoicesPage = all[`/v1/subscription-invoices?filter[store_id]=${store}&page[size]=100`];
    invoicesPage.data = [
      ...invoicesPage.data,
      {
        ...renewalOf(),
        id: "77777",
        attributes: { ...renewalOf().attributes, created_at: source(), updated_at: source() },
      },
    ];
    // The first call of the rerun stops after customers; the rest come without rerun.
    const realNow = Date.now.bind(Date);
    let late = false;
    afterFetch = (path) => {
      if (path.startsWith("/v1/orders")) late = true;
    };
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => (late ? realNow() + 3_600_000 : realNow()));
    const first = await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: world.connection,
      parts,
      rerun: true,
    });
    expect(first.body.done).toBe(false);
    clock.mockRestore();
    afterFetch = () => {};
    await runUntilDone();
    expect((await license(label)).paid_until).toBe(later);
  });

  it("keeps a period support added when the first live renewal of an imported key arrives", async () => {
    await runUntilDone();
    const before = (await license(label)).paid_until as string;
    const added = await api(
      world.seller.admin,
      "POST",
      `/v1/licenses/${(await license(label)).id}/periods`,
      {
        interval: "month",
      },
    );
    expect(added.status).toBe(200);
    const paid = invoice({ subscription: Number(subscriptionOf().id), createdAt: before });
    await post(
      world.connection,
      webhookBody("subscription_payment_success", "subscription-invoices", "88888", paid),
    );
    await drain(world.connection);
    expect((await license(label)).paid_until).toBe(
      addInterval(addInterval(before, "month", 1), "year", 1),
    );
    const got = await api(world.seller.admin, "GET", `/v1/licenses/${(await license(label)).id}`);
    expect(got.body.periods.map((p: Json) => p.origin)).toEqual([
      "lemonsqueezy_import",
      "manual",
      "payment",
    ]);
  });

  it("refuses the licenses part before the payments and subscriptions parts ran", async () => {
    const res = await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: world.connection,
      parts: ["customers", "licenses"],
    });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe("Run the payments and subscriptions parts before licenses");
  });

  it("gives a subscription key whose subscription was not read one interval, never lifetime", async () => {
    const sub = subscriptionOf();
    const subsPage = all[`/v1/subscriptions?filter[store_id]=${store}&page[size]=100`];
    subsPage.data = subsPage.data.filter((s: Json) => s.id !== sub.id);
    await runUntilDone();
    // Without the subscription its renewals are not this key's: the order is its last payment.
    const order = (recorded.orders as Json[]).find(
      (o) => Number(o.id) === keyOf(label).attributes.order_id,
    );
    const last = iso(order.attributes.created_at);
    expect((await license(label)).paid_until).toBe(addInterval(last, "year", 1));
  });

  it("counts once a renewal and its snapshot processed between the subscriptions and licenses parts", async () => {
    const sub = subscriptionOf();
    await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: world.connection,
      parts: ["customers", "payments", "subscriptions"],
    });
    const later = addInterval(source(), "year", 1);
    const paid = invoice({ subscription: Number(sub.id), createdAt: source() });
    await post(
      world.connection,
      webhookBody("subscription_payment_success", "subscription-invoices", "66666", paid),
    );
    await post(
      world.connection,
      webhookBody("subscription_updated", "subscriptions", sub.id, {
        ...sub.attributes,
        renews_at: later,
        updated_at: source(),
      }),
    );
    await drain(world.connection);
    await runUntilDone();
    expect((await license(label)).paid_until).toBe(later);
  });

  it("keeps support's added time carried by a live renewal when the import runs again", async () => {
    await runUntilDone();
    const lic = await license(label);
    await api(world.seller.admin, "POST", `/v1/licenses/${lic.id}/periods`, { interval: "month" });
    const paid = invoice({ subscription: Number(subscriptionOf().id), createdAt: lic.paid_until });
    await post(
      world.connection,
      webhookBody("subscription_payment_success", "subscription-invoices", "88889", paid),
    );
    await drain(world.connection);
    const extended = (await license(label)).paid_until;
    expect(extended).toBe(addInterval(addInterval(lic.paid_until, "month", 1), "year", 1));
    const res = await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: world.connection,
      parts,
      rerun: true,
    });
    if (!res.body.done) await runUntilDone();
    expect((await license(label)).paid_until).toBe(extended);
  });

  it("follows a source date that moved without a payment, on a rerun", async () => {
    await runUntilDone();
    const sub = subscriptionOf();
    const later = addInterval(source(), "month", 2);
    const subsPage = all[`/v1/subscriptions?filter[store_id]=${store}&page[size]=100`];
    subsPage.data = subsPage.data.map((s: Json) =>
      s.id === sub.id
        ? {
            ...s,
            attributes: { ...s.attributes, renews_at: later, updated_at: new Date().toISOString() },
          }
        : s,
    );
    const res = await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: world.connection,
      parts,
      rerun: true,
    });
    if (!res.body.done) await runUntilDone();
    expect((await license(label)).paid_until).toBe(later);
  });

  it("keeps a limit support set on a license imported before external_limit existed", async () => {
    await runUntilDone();
    const lic = await license(label);
    await env.DB.prepare(
      "UPDATE licenses SET external_limit = NULL, activation_limit = 0 WHERE id = ?",
    )
      .bind(lic.id)
      .run();
    const res = await api(world.seller.admin, "POST", "/v1/imports/lemonsqueezy/run", {
      connection: world.connection,
      parts,
      rerun: true,
    });
    if (!res.body.done) await runUntilDone();
    const after = await license(label);
    expect(after.activation_limit).toBe(0);
    expect(after.external_limit).toBe(keyOf(label).attributes.activation_limit);
  });
});
