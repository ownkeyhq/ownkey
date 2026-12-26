import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, type Json } from "./helpers";
import {
  drain,
  fakeLemonSqueezyApi,
  invoice,
  licenseKey,
  licenseRow,
  linkPolarSuccessor,
  order,
  periods,
  post,
  seedWorld,
  sign,
  subscription,
  variants,
  type World,
  webhookBody,
  webhookSecret,
} from "./lemonsqueezy";

const key = "5D3C8E2A-1B4F-4C6D-9E8F-0A1B2C3D4E5F";

let world: World;

async function deliver(name: string, type: string, id: string, attributes: Json) {
  const res = await post(world.connection, webhookBody(name, type, id, attributes));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return drain(world.connection);
}

const buy = (orderId = "100", o: Parameters<typeof order>[1] = {}) =>
  deliver("order_created", "orders", orderId, order(orderId, o));
const issue = (id = "300", o: Parameters<typeof licenseKey>[0] = {}) =>
  deliver("license_key_created", "license-keys", id, licenseKey(o));
const subscribe = (id = "900", o: Parameters<typeof subscription>[1] = {}) =>
  deliver("subscription_created", "subscriptions", id, subscription(id, o));
const renew = (id: string, o: Parameters<typeof invoice>[0] = {}) =>
  deliver("subscription_payment_success", "subscription-invoices", id, invoice(o));

async function license() {
  const row = await licenseRow(world, key);
  if (!row) throw new Error("no license");
  return row;
}

async function state() {
  const seller = world.seller.sellerId;
  const tables = [
    "licenses",
    "license_periods",
    "payments",
    "refunds",
    "subscriptions",
    "customers",
    "customer_accounts",
    "activations",
  ];
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    out[table] = (
      await env.DB.prepare(`SELECT * FROM ${table} WHERE seller_id = ? ORDER BY id`)
        .bind(seller)
        .all()
    ).results;
  }
  return out;
}

beforeEach(async () => {
  world = await seedWorld();
  world.items.set("1000", variants.personal);
  fakeLemonSqueezyApi(world);
});
afterEach(() => vi.restoreAllMocks());

describe("terminal Lemon snapshots", () => {
  const expiration = {
    ...subscription("900", {
      status: "expired",
      updatedAt: "2027-01-31T10:00:00.000Z",
      endsAt: "2027-01-31T10:00:00.000Z",
      renewsAt: null,
    }),
    cancelled: true,
    order_id: null,
    order_item_id: null,
    product_id: null,
    variant_id: null,
    first_subscription_item: null,
  };

  it.each(["subscription_expired", "subscription_updated"])(
    "processes %s without commerce IDs and only ends a known subscription",
    async (name) => {
      const event = () =>
        env.DB.prepare(
          "SELECT status, error FROM provider_events WHERE connection_id = ? AND type = ?",
        )
          .bind(world.connection, name)
          .first();
      const readSubscription = () =>
        env.DB.prepare("SELECT * FROM subscriptions WHERE connection_id = ?")
          .bind(world.connection)
          .first<Json>();

      await deliver(name, "subscriptions", "901", expiration);
      expect(await event()).toEqual({ status: "processed", error: null });
      expect(await readSubscription()).toBeNull();
      expect(
        await env.DB.prepare("SELECT count(*) AS total FROM emails WHERE seller_id = ?")
          .bind(world.seller.sellerId)
          .first("total"),
      ).toBe(0);

      await buy();
      await issue();
      await subscribe();
      const before = await readSubscription();
      const { plan_id, paid_until } = await license();
      await deliver(name, "subscriptions", "900", expiration);
      const ended = await readSubscription();
      expect(ended).toMatchObject({
        status: "ended",
        current_period_end: "2027-01-31T10:00:00.000Z",
        license_id: before.license_id,
        external_order_id: before.external_order_id,
      });
      expect(await license()).toMatchObject({ plan_id, paid_until });

      await deliver("subscription_updated", "subscriptions", "900", {
        ...expiration,
        updated_at: "2026-12-01T10:00:00.000Z",
        ends_at: "2026-12-01T10:00:00.000Z",
      });
      expect(await readSubscription()).toEqual(ended);
      expect(
        await env.DB.prepare(
          "SELECT count(*) AS failures FROM provider_events WHERE connection_id = ? AND status <> 'processed'",
        )
          .bind(world.connection)
          .first("failures"),
      ).toBe(0);
    },
  );

  it.each([
    ["subscription_updated", "active"],
    ["subscription_plan_changed", "expired"],
  ])("rejects %s with %s status and missing commerce IDs", async (name, status) => {
    await deliver(name, "subscriptions", "900", { ...expiration, status });
    expect(
      await env.DB.prepare("SELECT status FROM provider_events WHERE connection_id = ?")
        .bind(world.connection)
        .first("status"),
    ).toBe("failed");
  });

  it("preserves a Polar successor when a Lemon expiration has no commerce IDs", async () => {
    await buy();
    await issue();
    await subscribe();
    await linkPolarSuccessor(world, (await license()).id, "900");
    const { subscriptions: _before, ...before } = await state();

    await deliver("subscription_updated", "subscriptions", "900", expiration);

    const { subscriptions: _after, ...after } = await state();
    expect(after).toEqual(before);
    expect(
      await env.DB.prepare("SELECT status FROM subscriptions WHERE connection_id = ?")
        .bind(world.connection)
        .first("status"),
    ).toBe("ended");
  });

  it.each([
    ["subscription_updated", "cancelled", "canceled"],
    ["subscription_updated", "expired", "ended"],
    ["subscription_cancelled", "cancelled", "canceled"],
    ["subscription_cancelled", "expired", "ended"],
    ["subscription_expired", "expired", "ended"],
  ])("preserves the migrated entitlement for %s with %s", async (name, status, expected) => {
    await buy();
    await issue();
    await subscribe();
    const lic = await license();
    const update = (updatedAt: string, variant: number) =>
      deliver(name, "subscriptions", "900", {
        ...subscription("900", { status, updatedAt, endsAt: updatedAt }),
        variant_id: variant,
      });
    expect((await update("2026-02-01T00:00:00Z", variants.agency)).retryMessages).toEqual([]);
    const readSubscription = () =>
      env.DB.prepare("SELECT status, current_period_end FROM subscriptions WHERE connection_id = ?")
        .bind(world.connection)
        .first();
    expect(await readSubscription()).toEqual({
      status: expected,
      current_period_end: "2026-02-01T00:00:00.000Z",
    });
    if (name === "subscription_updated") expect((await license()).plan_id).toBe(world.agency.id);

    await linkPolarSuccessor(world, lic.id, "900");
    const { subscriptions: _before, ...before } = await state();
    expect((await update("2026-03-01T00:00:00Z", variants.personal)).retryMessages).toEqual([]);
    expect(await readSubscription()).toEqual({
      status: expected,
      current_period_end: "2026-03-01T00:00:00.000Z",
    });
    const { subscriptions: _after, ...after } = await state();
    expect(after).toEqual(before);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS failures FROM provider_events WHERE connection_id = ? AND status <> 'processed'",
      )
        .bind(world.connection)
        .first("failures"),
    ).toBe(0);
  });

  it.each(["disabled", "expired"])("preserves a linked key after a %s update", async (status) => {
    await buy();
    await issue();
    await subscribe();
    const lic = await license();
    const update = (limit: number) =>
      deliver("license_key_updated", "license-keys", "300", licenseKey({ status, limit }));
    expect((await update(4)).retryMessages).toEqual([]);
    expect(await license()).toMatchObject({
      activation_limit: 4,
      disabled_reason: status === "disabled" ? "manual" : null,
    });
    await env.DB.prepare(
      "UPDATE licenses SET disabled_at = NULL, disabled_reason = NULL WHERE id = ?",
    )
      .bind(lic.id)
      .run();
    await linkPolarSuccessor(world, lic.id, "900");
    const before = await state();
    expect((await update(8)).retryMessages).toEqual([]);
    expect(await state()).toEqual(before);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS failures FROM provider_events WHERE connection_id = ? AND status <> 'processed'",
      )
        .bind(world.connection)
        .first("failures"),
    ).toBe(0);
  });

  it("fences a disable when Polar links the license during the Lemon order-item lookup", async () => {
    await buy();
    await issue();
    await subscribe();
    const lic = await license();
    const { subscriptions: _before, ...before } = await state();
    vi.mocked(fetch).mockImplementationOnce(async () => {
      await linkPolarSuccessor(world, lic.id, "900");
      return Response.json({ data: { attributes: { variant_id: variants.personal } } });
    });
    expect(
      (
        await deliver("license_key_updated", "license-keys", "300", {
          ...licenseKey({ disabled: true, limit: 9 }),
          user_email: "updated@example.test",
          customer_id: 78,
        })
      ).retryMessages,
    ).toEqual([]);
    const { subscriptions: _after, ...after } = await state();
    expect(after).toEqual(before);
    expect(
      await env.DB.prepare(
        "SELECT license_id FROM subscriptions WHERE connection_id = ? AND migrated_from_id IS NOT NULL",
      )
        .bind(`${world.connection}_polar`)
        .first("license_id"),
    ).toBe(lic.id);
    expect(
      await env.DB.prepare(
        "SELECT status FROM provider_events WHERE connection_id = ? AND type = 'license_key_updated'",
      )
        .bind(world.connection)
        .first("status"),
    ).toBe("processed");
  });
});

describe("POST /webhooks/lemonsqueezy/{connection_id}", () => {
  it("fills an empty country through the customer account for the signed store and customer", async () => {
    await buy();
    const sellerId = world.seller.sellerId;
    const customer = () =>
      env.DB.prepare(
        `SELECT c.id, c.email, c.country, a.external_customer_id AS external_id
         FROM customers c JOIN customer_accounts a ON a.customer_id = c.id WHERE c.seller_id = ?`,
      )
        .bind(sellerId)
        .first<Json>();
    const linked = await customer();
    expect(linked.country).toBeNull();
    const store = await env.DB.prepare("SELECT external_store_id FROM connections WHERE id = ?")
      .bind(world.connection)
      .first<string>("external_store_id");
    const attributes = {
      store_id: Number(store),
      email: "unrelated@example.test",
      country: " ca ",
    };

    await deliver("customer_updated", "customers", "999999", {
      ...attributes,
      email: linked.email,
    });
    await deliver("customer_updated", "customers", linked.external_id, {
      ...attributes,
      store_id: Number(store) + 1,
    });
    await deliver("customer_updated", "customers", linked.external_id, {
      ...attributes,
      country: "ZZ",
    });
    expect(await customer()).toEqual(linked);

    await deliver("customer_updated", "customers", linked.external_id, attributes);
    await deliver("customer_updated", "customers", linked.external_id, {
      ...attributes,
      country: "JP",
    });
    expect(await customer()).toEqual({ ...linked, country: "CA" });
    expect((await state()).customers).toHaveLength(1);
  });

  it("refuses a body whose X-Signature does not match", async () => {
    const raw = webhookBody("order_created", "orders", "100", order("100"));
    expect((await post(world.connection, raw, "0".repeat(64))).status).toBe(401);
    expect((await post(world.connection, raw, await sign("other-secret", raw))).status).toBe(401);
    expect((await post(world.connection, raw, "not-hex")).status).toBe(401);
    expect((await post(world.connection, `${raw} `, await sign(webhookSecret, raw))).status).toBe(
      401,
    );
    const stored = await env.DB.prepare(
      "SELECT count(*) AS n FROM provider_events WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first<{ n: number }>();
    expect(stored?.n).toBe(0);
  });

  it("answers 404 for an unknown or closed connection, the same as a malformed id", async () => {
    const raw = webhookBody("order_created", "orders", "100", order("100"));
    expect((await post("con_unknown0000000000", raw)).status).toBe(404);
    expect((await post("not-a-connection", raw)).status).toBe(404);
    await api(world.seller.admin, "PUT", `/v1/connections/${world.connection}/state`, {
      state: "closed",
    });
    expect((await post(world.connection, raw)).status).toBe(404);
  });

  it("refuses a body over 1 MB", async () => {
    expect((await post(world.connection, "x".repeat(1_000_001))).status).toBe(413);
  });

  it("refuses a signed body that is not a Lemon Squeezy event", async () => {
    for (const raw of ["{", "[]", JSON.stringify({ meta: {} }), JSON.stringify({ data: {} })]) {
      expect((await post(world.connection, raw)).status).toBe(400);
    }
  });

  it("stores the event pending, enqueues it and answers 200; a failed enqueue answers 500", async () => {
    const send = vi.spyOn(env.EVENTS, "send");
    const raw = webhookBody("order_created", "orders", "100", order("100"));
    expect((await post(world.connection, raw)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    const row = await env.DB.prepare(
      "SELECT id, status, type FROM provider_events WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first<Json>();
    expect(row).toMatchObject({ status: "pending", type: "order_created" });
    expect(send.mock.calls[0]?.[0]).toEqual({ eventId: row.id });

    send.mockRejectedValueOnce(new Error("queue down"));
    expect((await post(world.connection, raw)).status).toBe(500);
    expect((await post(world.connection, raw)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("acknowledges a redelivered event that is processed and enqueues nothing", async () => {
    await buy();
    const send = vi.spyOn(env.EVENTS, "send");
    const res = await post(
      world.connection,
      webhookBody("order_created", "orders", "100", order("100")),
    );
    expect(res).toEqual({ status: 200, body: { received: true, duplicate: true } });
    expect(send).not.toHaveBeenCalled();
  });

  it("records explicit PayPal from a signed subscription without retaining account URLs", async () => {
    const signedLink =
      "https://billing.example.com/subscription/900/payment-details?signature=fixture";
    const row = () =>
      env.DB.prepare(
        "SELECT status, payment_method FROM subscriptions WHERE connection_id = ? AND external_subscription_id = '900'",
      )
        .bind(world.connection)
        .first<Json>();
    const attrs = {
      ...subscription("900", { processor: "paypal" }),
      urls: { update_payment_method: signedLink, customer_portal: signedLink },
    };
    const raw = webhookBody("subscription_created", "subscriptions", "900", attrs);
    expect((await post(world.connection, raw, "0".repeat(64))).status).toBe(401);
    expect(await row()).toBeNull();
    await deliver("subscription_created", "orders", "900", attrs);
    expect(await row()).toBeNull();
    expect((await post(world.connection, raw)).status).toBe(200);
    await drain(world.connection);
    expect(await row()).toEqual({ status: "active", payment_method: "paypal" });
    expect(await post(world.connection, raw)).toEqual({
      status: 200,
      body: { received: true, duplicate: true },
    });
    const stored = await env.DB.prepare(
      "SELECT body FROM provider_events WHERE connection_id = ? AND status = 'processed'",
    )
      .bind(world.connection)
      .first<{ body: string }>();
    expect(JSON.parse(stored?.body ?? "").data.attributes).toMatchObject({
      payment_processor: "paypal",
      urls: {},
    });
    expect(stored?.body).not.toContain(signedLink);

    await buy();
    await issue();
    const { customer_id } = await license();
    const session = await api(world.seller.admin, "POST", `/v1/customers/${customer_id}/sessions`);
    expect(session.status).toBe(200);
    const getAccount = () => api(session.body.token, "GET", "/v1/account?brand=lazy-blocks");
    expect((await getAccount()).body.licenses[0]).toMatchObject({
      renewable: false,
      renew_blocked_by: "subscription_active",
    });
    expect(
      await api(world.seller.admin, "PUT", `/v1/connections/${world.connection}/state`, {
        state: "legacy",
        closes_at: "2027-03-31T00:00:00Z",
      }),
    ).toMatchObject({ status: 200 });
    expect((await getAccount()).body.licenses[0]).toMatchObject({
      renewable: false,
      renew_blocked_by: "subscription_active",
    });

    const update = subscription("900", {
      status: "past_due",
      updatedAt: "2027-03-01T00:00:00.000Z",
    });
    delete update.payment_processor;
    await deliver("subscription_updated", "subscriptions", "900", update);
    expect(await row()).toEqual({ status: "past_due", payment_method: "paypal" });
    expect((await getAccount()).body.licenses[0]).toMatchObject({
      renewable: false,
      renew_blocked_by: "past_due",
      subscription: { manageable: true },
    });
  });
});

describe("a purchase, in any order of its events", () => {
  it("acknowledges an initial invoice with a receipt before its order or subscription", async () => {
    await deliver("subscription_payment_success", "subscription-invoices", "4999", {
      ...invoice({ reason: "initial" }),
      urls: { invoice_url: "https://example.test/initial-invoice" },
    });
    expect(
      await env.DB.prepare("SELECT status FROM provider_events WHERE connection_id = ?")
        .bind(world.connection)
        .first("status"),
    ).toBe("processed");
    expect((await state()).payments).toEqual([]);
  });

  it("copies an initial invoice receipt without treating the link as refund evidence", async () => {
    await buy();
    await issue();
    await subscribe();
    const receipt = "https://example.test/initial-invoice";
    await deliver("subscription_payment_refunded", "subscription-invoices", "4999", {
      ...invoice({ reason: "initial", status: "chargeback" }),
      urls: { invoice_url: receipt },
    });
    const after = await state();
    expect(after.payments).toMatchObject([{ external_payment_id: "100", receipt_url: receipt }]);
    expect(after.refunds).toEqual([]);
    expect((await license()).disabled_at).toBeNull();
  });

  it("records payment evidence from the order and a renewal invoice", async () => {
    const receipt = "https://app.lemonsqueezy.com/my-orders/fixture";
    const invoiceReceipt = `${receipt}/subscription-invoice/fixture`;
    await deliver("order_created", "orders", "100", {
      ...order("100"),
      tax_inclusive: true,
      urls: { receipt },
    });
    await deliver("subscription_payment_success", "subscription-invoices", "5001", {
      ...invoice({ tax: 0, total: 4900 }),
      tax_inclusive: false,
      urls: { invoice_url: invoiceReceipt },
    });
    await deliver("subscription_payment_success", "subscription-invoices", "5002", {
      ...invoice(),
      tax_inclusive: "false",
      urls: { invoice_url: "http://example.test/receipt" },
    });
    const { results } = await env.DB.prepare(
      `SELECT external_payment_id, amount, currency, tax_amount, fee_amount, net_amount, tax_behavior, receipt_url
       FROM payments WHERE connection_id = ? ORDER BY external_payment_id`,
    )
      .bind(world.connection)
      .all<Json>();
    expect(results).toEqual([
      {
        external_payment_id: "100",
        amount: 4900,
        currency: "USD",
        tax_amount: 270,
        fee_amount: null,
        net_amount: null,
        tax_behavior: "inclusive",
        receipt_url: receipt,
      },
      {
        external_payment_id: "invoice:5001",
        amount: 4900,
        currency: "USD",
        tax_amount: 0,
        fee_amount: null,
        net_amount: null,
        tax_behavior: "exclusive",
        receipt_url: invoiceReceipt,
      },
      {
        external_payment_id: "invoice:5002",
        amount: 4900,
        currency: "USD",
        tax_amount: 270,
        fee_amount: null,
        net_amount: null,
        tax_behavior: null,
        receipt_url: null,
      },
    ]);
  });

  const orders = [
    ["order, key, subscription", ["order", "key", "sub"]],
    ["key, order, subscription", ["key", "order", "sub"]],
    ["subscription, key, order", ["sub", "key", "order"]],
    ["subscription, order, key", ["sub", "order", "key"]],
  ] as const;

  it.each(orders)("%s gives one license paid one interval from the order", async (_n, steps) => {
    for (const step of steps) {
      if (step === "order") await buy();
      if (step === "key") await issue();
      if (step === "sub") await subscribe();
    }
    const row = await license();
    expect(row).toMatchObject({
      paid_until: "2027-01-31T10:00:00.000Z",
      plan_id: world.personal.id,
      activation_limit: 1,
      locked_renewal_amount: 4900,
      disabled_at: null,
      source: "lemonsqueezy",
      external_order_id: "100",
    });
    const payment = await env.DB.prepare("SELECT * FROM payments WHERE license_id = ?")
      .bind(row.id)
      .first<Json>();
    expect(payment).toMatchObject({
      kind: "new",
      amount: 4900,
      currency: "USD",
      external_payment_id: "100",
    });
    const sub = await env.DB.prepare(
      "SELECT license_id, status FROM subscriptions WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first<Json>();
    expect(sub).toEqual({ license_id: row.id, status: "active" });
    const customer = await env.DB.prepare("SELECT email FROM customers WHERE id = ?")
      .bind(row.customer_id)
      .first<Json>();
    expect(customer?.email).toBe("buyer@example.com");
  });
});

describe("rule-07: a new live payment adds one plan interval to the later of paid_at and paid_until", () => {
  beforeEach(async () => {
    await buy();
    await issue();
    await subscribe();
  });

  it("extends an early renewal from paid_until, not from the payment date", async () => {
    await renew("5001", { createdAt: "2027-01-20T09:00:00.000Z" });
    expect((await license()).paid_until).toBe("2028-01-31T10:00:00.000Z");
  });

  it("renews a lapsed license from the payment date", async () => {
    await renew("5001", { createdAt: "2027-06-15T08:30:00.000Z" });
    expect((await license()).paid_until).toBe("2028-06-15T08:30:00.000Z");
  });

  it("counts subscription_payment_success and _recovered for one invoice once", async () => {
    await renew("5001");
    await deliver("subscription_payment_recovered", "subscription-invoices", "5001", {
      ...invoice(),
      updated_at: "2027-02-02T00:00:00.000000Z",
    });
    const payments = await env.DB.prepare("SELECT count(*) AS n FROM payments WHERE license_id = ?")
      .bind((await license()).id)
      .first<{ n: number }>();
    expect(payments?.n).toBe(2);
    expect((await license()).paid_until).toBe("2028-01-31T10:00:00.000Z");
  });

  it("adds nothing for the initial invoice, which is the order's money", async () => {
    await renew("4999", { reason: "initial", createdAt: "2026-01-31T10:00:01.000Z" });
    expect((await license()).paid_until).toBe("2027-01-31T10:00:00.000Z");
    expect((await periods((await license()).id)).length).toBe(1);
  });

  it("adds no time for an upgrade payment", async () => {
    await renew("5002", { reason: "updated", createdAt: "2026-06-01T00:00:00.000Z" });
    expect((await license()).paid_until).toBe("2027-01-31T10:00:00.000Z");
  });
});

describe("rule-05: a refund voids only the period its payment paid for", () => {
  beforeEach(async () => {
    await buy();
    await issue();
    await subscribe();
    await renew("5001");
  });

  it("voids the refunded renewal's period and keeps the first", async () => {
    await deliver(
      "subscription_payment_refunded",
      "subscription-invoices",
      "5001",
      invoice({ refunded: 5170 }),
    );
    const row = await license();
    expect(row.paid_until).toBe("2027-01-31T10:00:00.000Z");
    expect(row.disabled_at).toBeNull();
    const voided = (await periods(row.id)).filter((p: Json) => p.voided_at !== null);
    expect(voided).toHaveLength(1);
  });

  it("voids nothing for a partial refund", async () => {
    await deliver(
      "subscription_payment_refunded",
      "subscription-invoices",
      "5001",
      invoice({ refunded: 1000 }),
    );
    expect((await license()).paid_until).toBe("2028-01-31T10:00:00.000Z");
    const refund = await env.DB.prepare(
      "SELECT amount, kind, tax_amount, fee_amount, net_amount, tax_behavior FROM refunds WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first<Json>();
    expect(refund).toEqual({
      amount: 948,
      kind: "refund",
      tax_amount: null,
      fee_amount: null,
      net_amount: null,
      tax_behavior: null,
    });
  });

  it("disables the license when the first payment is refunded", async () => {
    await deliver("order_refunded", "orders", "100", order("100", { refunded: 5170 }));
    const row = await license();
    expect(row.disabled_reason).toBe("refund");
    expect(row.disabled_at).not.toBeNull();
    expect(row.paid_until).toBe("2028-01-31T10:00:00.000Z");
  });

  it("rule-05: stops Lemon renewal for a full order refund using the original order", async () => {
    const fetcher = vi.mocked(globalThis.fetch);
    const original = fetcher.getMockImplementation();
    const storeId = await env.DB.prepare("SELECT external_store_id FROM connections WHERE id = ?")
      .bind(world.connection)
      .first<string>("external_store_id");
    const calls: string[] = [];
    fetcher.mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === "/v1/subscriptions") {
        expect(url.searchParams.get("filter[order_id]")).toBe("100");
        expect(url.searchParams.get("filter[store_id]")).toBe(storeId);
        return Response.json({
          data: [
            {
              id: "900",
              attributes: { order_id: 100, store_id: Number(storeId), status: "active" },
            },
          ],
        });
      }
      if (init?.method === "DELETE") calls.push(url.pathname);
      if (!original) throw new Error("missing Lemon Squeezy fixture");
      return original(input, init);
    });
    await deliver("order_refunded", "orders", "100", order("100", { refunded: 5170 }));
    expect(calls).toEqual([]);
    await drain(world.connection);
    expect(calls).toEqual(["/v1/subscriptions/900"]);
    await drain(world.connection);
    expect(calls).toEqual(["/v1/subscriptions/900"]);
  });

  it("rule-05: settles the full initial invoice refund even when the order shares its refund ID", async () => {
    await api(world.seller.admin, "POST", "/v1/api-keys", {
      name: "Refunds",
      scope: "automation_read",
    });
    const user = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(
        user,
        `${user}@example.test`,
      ),
      env.DB.prepare(
        "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
      ).bind(crypto.randomUUID(), world.seller.sellerId, user),
    ]);
    const jobs = () =>
      env.DB.prepare(
        "SELECT id FROM provider_events WHERE connection_id = ? AND type = 'subscription.cancel_after_refund'",
      )
        .bind(world.connection)
        .all();
    await deliver(
      "order_refunded",
      "orders",
      "100",
      order("100", { total: 5880, tax: 980, refunded: 4900 }),
    );
    expect((await license()).disabled_at).toBeNull();
    expect((await jobs()).results).toEqual([]);
    await deliver(
      "subscription_payment_refunded",
      "subscription-invoices",
      "5000",
      invoice({ reason: "initial", total: 4900, tax: 0, refunded: 4900 }),
    );
    expect((await license()).disabled_reason).toBe("refund");
    const refund = await env.DB.prepare("SELECT amount FROM refunds WHERE connection_id = ?")
      .bind(world.connection)
      .all();
    expect(refund.results).toEqual([{ amount: 4900 }]);
    const events = await env.DB.prepare(`SELECT json_extract(payload,'$.refund_kind') AS kind,
      json_extract(payload,'$.amount') AS amount FROM automation_events
      WHERE seller_id = ? AND event = 'payment.refunded' ORDER BY amount DESC`)
      .bind(world.seller.sellerId)
      .all();
    expect(events.results).toEqual([
      { kind: "partial", amount: 4083 },
      { kind: "full", amount: 817 },
    ]);
    const notices = await env.DB.prepare(
      "SELECT amount FROM notifications WHERE user_id = ? AND kind = 'refund'",
    )
      .bind(user)
      .all();
    expect(notices.results).toEqual([{ amount: 4900 }]);
    expect((await jobs()).results).toHaveLength(1);
  });

  it("keeps a cancelled subscription's license valid until paid_until", async () => {
    await deliver(
      "subscription_cancelled",
      "subscriptions",
      "900",
      subscription("900", {
        status: "cancelled",
        endsAt: "2027-01-31T10:00:00.000Z",
        updatedAt: "2026-05-01T00:00:00.000Z",
      }),
    );
    const row = await license();
    expect(row.paid_until).toBe("2028-01-31T10:00:00.000Z");
    expect(row.disabled_at).toBeNull();
  });
});

describe("rule-06: replayed and out-of-order events", () => {
  beforeEach(async () => {
    await buy();
    await issue();
    await subscribe();
  });

  it("never lowers paid_until when an older payment arrives after a newer one", async () => {
    await renew("5002", { createdAt: "2028-01-30T10:00:00.000Z" });
    const after = (await license()).paid_until;
    await renew("5001", { createdAt: "2027-01-30T10:00:00.000Z" });
    expect((await license()).paid_until >= after).toBe(true);
    expect((await license()).paid_until).toBe("2029-01-31T10:00:00.000Z");
  });

  it("never revives a disabled license", async () => {
    await deliver("order_refunded", "orders", "100", order("100", { refunded: 5170 }));
    const disabled = (await license()).disabled_at;
    expect(disabled).not.toBeNull();
    await deliver("license_key_updated", "license-keys", "300", licenseKey({ limit: 3 }));
    expect((await license()).disabled_at).toBe(disabled);
    await renew("5001");
    expect((await license()).disabled_at).toBe(disabled);
  });

  it("ignores a subscription snapshot older than the stored one", async () => {
    await deliver(
      "subscription_updated",
      "subscriptions",
      "900",
      subscription("900", { status: "past_due", updatedAt: "2026-09-01T00:00:00.000Z" }),
    );
    await deliver(
      "subscription_updated",
      "subscriptions",
      "900",
      subscription("900", { status: "active", updatedAt: "2026-08-01T00:00:00.000Z" }),
    );
    const sub = await env.DB.prepare(
      "SELECT status, provider_updated_at FROM subscriptions WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first<Json>();
    expect(sub).toEqual({ status: "past_due", provider_updated_at: "2026-09-01T00:00:00.000Z" });
  });

  it("queues a cancellation when a tied terminal snapshot applies", async () => {
    const row = await license();
    const active = await env.DB.prepare(
      "SELECT provider_updated_at FROM subscriptions WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first<{ provider_updated_at: string }>();
    if (!active) throw new Error("missing active subscription");
    vi.setSystemTime(Date.parse(row.paid_until) - 14 * 86_400_000);
    vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
    try {
      await deliver("subscription_expired", "subscriptions", "900", {
        ...subscription("900", {
          status: "expired",
          endsAt: row.paid_until,
          updatedAt: active.provider_updated_at,
        }),
        cancelled: true,
      });
      const notice = await env.DB.prepare(
        "SELECT status FROM emails WHERE license_id = ? AND template = 'subscription_canceled'",
      )
        .bind(row.id)
        .first("status");
      expect(notice).toBe("queued");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps ended when an older update arrives, and when one with the same time does", async () => {
    const ended = subscription("900", {
      status: "expired",
      endsAt: "2027-01-31T10:00:00.000Z",
      updatedAt: "2027-02-01T00:00:00.000Z",
    });
    await deliver("subscription_expired", "subscriptions", "900", ended);
    await deliver(
      "subscription_updated",
      "subscriptions",
      "900",
      subscription("900", { status: "active", updatedAt: "2027-01-15T00:00:00.000Z" }),
    );
    await deliver("subscription_updated", "subscriptions", "900", {
      ...ended,
      status: "active",
      ends_at: null,
    });
    const sub = await env.DB.prepare("SELECT status FROM subscriptions WHERE connection_id = ?")
      .bind(world.connection)
      .first<Json>();
    expect(sub?.status).toBe("ended");
  });
});

describe("rule-18: webhooks are idempotent", () => {
  it("changes nothing when every event of a purchase and a renewal is delivered again", async () => {
    const events: [string, string, string, Json][] = [
      ["order_created", "orders", "100", order("100")],
      ["license_key_created", "license-keys", "300", licenseKey()],
      ["subscription_created", "subscriptions", "900", subscription("900")],
      ["subscription_payment_success", "subscription-invoices", "5001", invoice()],
      [
        "subscription_payment_refunded",
        "subscription-invoices",
        "5001",
        invoice({ refunded: 1000 }),
      ],
    ];
    for (const e of events) await deliver(...e);
    const before = await state();
    for (const e of events) {
      const res = await post(world.connection, webhookBody(...e));
      expect(res.body).toEqual({ received: true, duplicate: true });
    }
    const replayed = await env.DB.prepare("SELECT id FROM provider_events WHERE connection_id = ?")
      .bind(world.connection)
      .all<{ id: string }>();
    for (const { id } of replayed.results) {
      const res = await api(world.seller.admin, "POST", `/v1/provider-events/${id}/replay`);
      expect(res.status).toBe(200);
    }
    await drain(world.connection);
    expect(await state()).toEqual(before);
  });
});

describe("rule-09: a provider change never changes a key, its activations or its paid_until", () => {
  it("keeps the license as it is when its connection turns legacy and its subscription expires", async () => {
    await buy();
    await issue();
    await subscribe();
    await api(world.seller.admin, "PUT", `/v1/connections/${world.connection}/state`, {
      state: "legacy",
      closes_at: "2027-03-31T00:00:00.000Z",
    });
    const before = await license();
    await deliver(
      "subscription_expired",
      "subscriptions",
      "900",
      subscription("900", {
        status: "expired",
        endsAt: "2027-01-31T10:00:00.000Z",
        updatedAt: "2027-02-01T00:00:00.000Z",
      }),
    );
    const after = await license();
    expect(after.key).toBe(before.key);
    expect(after.paid_until).toBe(before.paid_until);
    expect(after.disabled_at).toBeNull();
  });
});

describe("rule-08: a license renews at its locked price, whatever the plan's current price", () => {
  it("keeps the locked price when the plan's renewal price changes and a renewal arrives", async () => {
    await buy();
    await issue();
    await subscribe();
    await api(world.seller.admin, "PATCH", `/v1/plans/${world.personal.id}`, {
      renewal_amount: 7900,
    });
    await renew("5001");
    const row = await license();
    expect(row.locked_renewal_amount).toBe(4900);
    expect(row.locked_renewal_currency).toBe("USD");
  });
});

describe("the events queue", () => {
  it("marks an event failed at once when its key's variant has no plan, for a replay later", async () => {
    world.items.set("7000", 999);
    await buy("700", { variant: 999 });
    const res = await post(
      world.connection,
      webhookBody("license_key_created", "license-keys", "301", licenseKey({ order: 700 })),
    );
    expect(res.status).toBe(200);
    const result = await drain(world.connection);
    expect(result.retryMessages).toEqual([]);
    const row = await env.DB.prepare(
      "SELECT status, error FROM provider_events WHERE type = 'license_key_created' AND connection_id = ?",
    )
      .bind(world.connection)
      .first<Json>();
    expect(row).toEqual({ status: "failed", error: "variant 999 has no plan in Ownkey" });
  });

  it("retries a transient failure and keeps the error", async () => {
    world.items.delete("1000");
    await post(
      world.connection,
      webhookBody("license_key_created", "license-keys", "300", licenseKey()),
    );
    const result = await drain(world.connection);
    expect(result.retryMessages).toEqual([{ msgId: "msg-0" }]);
    const row = await env.DB.prepare(
      "SELECT status, attempts, error FROM provider_events WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first<Json>();
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row.error).toMatch(/Lemon Squeezy answered 404/);
  });

  it("marks a dead-lettered event failed and keeps its last error", async () => {
    world.items.delete("1000");
    await post(
      world.connection,
      webhookBody("license_key_created", "license-keys", "300", licenseKey()),
    );
    await drain(world.connection);
    const row = await env.DB.prepare("SELECT id FROM provider_events WHERE connection_id = ?")
      .bind(world.connection)
      .first<{ id: string }>();
    const { createExecutionContext, createMessageBatch, getQueueResult } = await import(
      "cloudflare:test"
    );
    const batch = createMessageBatch("ownkey-events-dlq-staging", [
      { id: "dlq-0", timestamp: new Date(), attempts: 1, body: { eventId: row?.id } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["dlq-0"]);
    const failed = await env.DB.prepare("SELECT status, error FROM provider_events WHERE id = ?")
      .bind(row?.id)
      .first<Json>();
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toMatch(/Lemon Squeezy answered 404/);
  });
});

describe("review round 1", () => {
  it("measures an initial invoice's refund against the order's money, not the invoice's tax", async () => {
    await buy("100", { total: 5880, tax: 980 });
    await issue();
    await subscribe();
    await deliver(
      "subscription_payment_refunded",
      "subscription-invoices",
      "4999",
      invoice({
        reason: "initial",
        total: 5880,
        tax: 0,
        refunded: 4900,
        createdAt: "2026-01-31T10:00:01.000Z",
      }),
    );
    const refund = await env.DB.prepare("SELECT amount FROM refunds WHERE connection_id = ?")
      .bind(world.connection)
      .first<Json>();
    expect(refund?.amount).toBe(4083);
    expect((await license()).disabled_at).toBeNull();
    await deliver(
      "order_refunded",
      "orders",
      "100",
      order("100", { total: 5880, tax: 980, refunded: 4900 }),
    );
    const refunds = await env.DB.prepare(
      "SELECT count(*) AS n FROM refunds WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first<{ n: number }>();
    expect(refunds?.n).toBe(1);
  });

  it("rule-05: refunding a renewal after the next one was paid moves no other period", async () => {
    await buy();
    await issue();
    await subscribe();
    await renew("5001", { createdAt: "2027-01-20T10:00:00.000Z" });
    await renew("5002", { createdAt: "2028-01-20T10:00:00.000Z" });
    const before = (await periods((await license()).id)).filter((p: Json) => p.voided_at === null);
    await deliver("subscription_payment_refunded", "subscription-invoices", "5001", {
      ...invoice({ refunded: 5170, createdAt: "2027-01-20T10:00:00.000Z" }),
      refunded_at: "2028-03-01T00:00:00.000000Z",
    });
    const after = await periods((await license()).id);
    expect(after.filter((p: Json) => p.voided_at === null)).toEqual(
      before.filter((p: Json) => p.starts_at !== "2027-01-31T10:00:00.000Z"),
    );
    expect((await license()).paid_until).toBe("2029-01-31T10:00:00.000Z");
  });

  it("rule-07: extends from paid_until when support added future time with explicit dates", async () => {
    await buy();
    await issue();
    await subscribe();
    const lic = await license();
    await api(world.seller.admin, "POST", `/v1/licenses/${lic.id}/periods`, {
      starts_at: "2027-06-01T00:00:00.000Z",
      ends_at: "2028-06-01T00:00:00.000Z",
    });
    await renew("5001", { createdAt: "2027-01-20T10:00:00.000Z" });
    expect((await license()).paid_until).toBe("2029-06-01T00:00:00.000Z");
  });

  it("retries an initial invoice's refund until the order's payment exists", async () => {
    await issue();
    await subscribe();
    const raw = webhookBody(
      "subscription_payment_refunded",
      "subscription-invoices",
      "4999",
      invoice({
        reason: "initial",
        total: 5170,
        tax: 270,
        refunded: 5170,
        createdAt: "2026-01-31T10:00:01.000Z",
      }),
    );
    await post(world.connection, raw);
    const result = await drain(world.connection);
    expect(result.retryMessages).toHaveLength(1);
    await buy();
    await drain(world.connection);
    expect((await license()).disabled_reason).toBe("refund");
  });

  it("keeps the newest payment failure against an older active snapshot", async () => {
    await buy();
    await issue();
    await subscribe();
    for (const at of ["2026-02-02T00:00:00.000Z", "2026-02-04T00:00:00.000Z"]) {
      await deliver("subscription_payment_failed", "subscription-invoices", `f${at.slice(9, 10)}`, {
        ...invoice({ createdAt: at, status: "pending" }),
        updated_at: at.replace(".000Z", ".000000Z"),
      });
    }
    await deliver(
      "subscription_updated",
      "subscriptions",
      "900",
      subscription("900", { status: "active", updatedAt: "2026-02-03T00:00:00.000Z" }),
    );
    const sub = await env.DB.prepare("SELECT status FROM subscriptions WHERE connection_id = ?")
      .bind(world.connection)
      .first<Json>();
    expect(sub?.status).toBe("past_due");
  });

  it("gives a renewal that arrived first its customer once the license is known", async () => {
    await renew("5001");
    await buy();
    await issue();
    await subscribe();
    const payment = await env.DB.prepare(
      "SELECT p.customer_id AS payment, l.customer_id AS license FROM payments p JOIN licenses l ON l.id = p.license_id WHERE p.connection_id = ? AND p.external_payment_id = 'invoice:5001'",
    )
      .bind(world.connection)
      .first<Json>();
    expect(payment?.license).toBeTruthy();
    expect(payment?.payment).toBe(payment?.license);
  });

  it("keeps a limit support set until Lemon Squeezy's own limit changes", async () => {
    await buy();
    await issue("300", { limit: 3 });
    const lic = await license();
    expect(lic.activation_limit).toBe(3);
    await api(world.seller.admin, "PUT", `/v1/licenses/${lic.id}/limit`, { activation_limit: 1 });
    await deliver("license_key_updated", "license-keys", "300", {
      ...licenseKey({ limit: 3 }),
      updated_at: "2026-02-01T00:00:00.000000Z",
    });
    expect((await license()).activation_limit).toBe(1);
    await deliver("license_key_updated", "license-keys", "300", licenseKey({ limit: 5 }));
    expect((await license()).activation_limit).toBe(5);
  });

  it.each([
    ["paused", "subscription_paused", false],
    ["suspended", "subscription_updated", false],
    ["unpaid", "subscription_updated", false],
    ["past_due", "subscription_updated", true],
  ])(
    "rule-12: Lemon Squeezy status %s from %s has grace eligibility %s",
    async (status, event, allowed) => {
      await buy();
      await issue();
      await subscribe();
      await deliver(event, "subscriptions", "900", {
        ...subscription("900", { status, updatedAt: "2026-03-01T00:00:00.000Z" }),
        cancelled: allowed,
      });
      const sub = await env.DB.prepare(
        "SELECT status, cancel_at_period_end FROM subscriptions WHERE connection_id = ?",
      )
        .bind(world.connection)
        .first<Json>();
      expect(sub).toEqual({ status: "past_due", cancel_at_period_end: Number(allowed) });
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2027-02-02T10:00:00.000Z"));
        const validation = await api(
          null,
          "POST",
          `/v1/products/${world.product.id}/licenses/validate`,
          {
            key,
          },
        );
        expect(validation.body).toMatchObject({
          valid: allowed,
          status: allowed ? "valid" : "expired",
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("rule-12: a late Lemon Squeezy unpause restores grace for an invoice still being retried", async () => {
    await buy();
    await issue();
    await subscribe();
    await env.DB.prepare(
      "UPDATE subscriptions SET grace_snapshot_at = NULL WHERE connection_id = ?",
    )
      .bind(world.connection)
      .run();
    await deliver("subscription_payment_failed", "subscription-invoices", "5001", {
      ...invoice({ status: "pending", createdAt: "2027-01-31T10:00:00.000Z" }),
      updated_at: "2027-01-31T10:05:00.000Z",
    });
    expect(
      await env.DB.prepare("SELECT grace_snapshot_at FROM subscriptions WHERE connection_id = ?")
        .bind(world.connection)
        .first("grace_snapshot_at"),
    ).toBeNull();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-02-02T10:00:00.000Z"));
      const validate = () =>
        api(null, "POST", `/v1/products/${world.product.id}/licenses/validate`, {
          key,
        });
      await deliver(
        "subscription_paused",
        "subscriptions",
        "900",
        subscription("900", { status: "paused", updatedAt: "2027-01-29T10:00:00.000Z" }),
      );
      expect((await validate()).body).toMatchObject({ valid: false, status: "expired" });
      await deliver(
        "subscription_unpaused",
        "subscriptions",
        "900",
        subscription("900", { status: "active", updatedAt: "2027-01-30T10:00:00.000Z" }),
      );
      expect((await validate()).body).toMatchObject({ valid: true, status: "valid" });
      await deliver(
        "subscription_cancelled",
        "subscriptions",
        "900",
        subscription("900", { status: "cancelled", updatedAt: "2027-01-30T12:00:00.000Z" }),
      );
      expect((await validate()).body).toMatchObject({ valid: false, status: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the queues, edge cases", () => {
  async function batchOf(queue: string, bodies: unknown[]) {
    const batch = createMessageBatch(
      queue,
      bodies.map((body, i) => ({ id: `m-${i}`, timestamp: new Date(), attempts: 2, body })),
    );
    const retries = batch.messages.map((m) => vi.spyOn(m, "retry"));
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    return { result: await getQueueResult(batch, ctx), retries };
  }

  it("acks a malformed message on both queues", async () => {
    for (const queue of ["ownkey-events-staging", "ownkey-events-dlq-staging"]) {
      const { result } = await batchOf(queue, [{ nope: 1 }, "evt_x"]);
      expect(result.explicitAcks.sort()).toEqual(["m-0", "m-1"]);
      expect(result.retryMessages).toEqual([]);
    }
  });

  it("never marks a processed event failed from the dead-letter queue, and leaves its effects", async () => {
    await buy();
    const before = await state();
    const row = await env.DB.prepare("SELECT id FROM provider_events WHERE connection_id = ?")
      .bind(world.connection)
      .first<{ id: string }>();
    await batchOf("ownkey-events-dlq-staging", [{ eventId: row?.id }]);
    await batchOf("ownkey-events-staging", [{ eventId: row?.id }]);
    const after = await env.DB.prepare("SELECT status, error FROM provider_events WHERE id = ?")
      .bind(row?.id)
      .first<Json>();
    expect(after).toEqual({ status: "processed", error: null });
    expect(await state()).toEqual(before);
  });

  it("retries with a growing delay", async () => {
    world.items.delete("1000");
    await post(
      world.connection,
      webhookBody("license_key_created", "license-keys", "300", licenseKey()),
    );
    const row = await env.DB.prepare("SELECT id FROM provider_events WHERE connection_id = ?")
      .bind(world.connection)
      .first<{ id: string }>();
    const { retries } = await batchOf("ownkey-events-staging", [{ eventId: row?.id }]);
    expect(retries[0]?.mock.calls).toEqual([[{ delaySeconds: 60 }]]);
  });

  it("refuses a batch from a queue it does not consume", async () => {
    await expect(batchOf("ownkey-events-production", [{ eventId: "evt_1" }])).rejects.toThrow(
      "no consumer for queue ownkey-events-production",
    );
  });

  it("re-enqueues on the cron only old events never consumed, and drops bodies after 90 days", async () => {
    const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = [
      ["evt_cronnew0000000000", "pending", 0, at(0)],
      ["evt_cronold0000000000", "pending", 0, at(1)],
      ["evt_cronretry00000000", "pending", 2, at(1)],
      ["evt_cronproc000000000", "processed", 1, at(1)],
      ["evt_cronancient000000", "processed", 1, at(91)],
      ["evt_cronfailed0000000", "failed", 6, at(91)],
    ] as const;
    await env.DB.batch(
      rows.map(([id, status, attempts, received]) =>
        env.DB.prepare(
          "INSERT INTO provider_events (id, seller_id, connection_id, external_event_id, type, status, attempts, received_at, body) VALUES (?, ?, ?, ?, 'order_created', ?, ?, ?, '{}')",
        ).bind(id, world.seller.sellerId, world.connection, id, status, attempts, received),
      ),
    );
    const sendBatch = vi.spyOn(env.EVENTS, "sendBatch");
    await worker.scheduled({ cron: "*/10 * * * *", scheduledTime: Date.now(), noRetry() {} }, env);
    const sent = sendBatch.mock.calls.flatMap((c) =>
      [...c[0]].map((m) => (m.body as Json).eventId),
    );
    expect(sent.filter((id: string) => id.startsWith("evt_cron"))).toEqual([
      "evt_cronold0000000000",
    ]);
    const bodies = await env.DB.prepare(
      "SELECT id, body IS NOT NULL AS kept FROM provider_events WHERE id LIKE 'evt_cron%' ORDER BY id",
    ).all<Json>();
    expect(Object.fromEntries(bodies.results.map((r) => [r.id, r.kept]))).toEqual({
      evt_cronancient000000: 0,
      evt_cronfailed0000000: 1,
      evt_cronnew0000000000: 1,
      evt_cronold0000000000: 1,
      evt_cronproc000000000: 1,
      evt_cronretry00000000: 1,
    });
  });
});

describe("provider plan changes", () => {
  beforeEach(async () => {
    await buy();
    await issue();
  });

  it.each([true, false])(
    "applies the variant to an existing license without adding time (update first: %s)",
    async (updateFirst) => {
      if (!updateFirst) await subscribe();
      const before = await license();
      await deliver("subscription_updated", "subscriptions", "900", {
        ...subscription("900", { updatedAt: "2026-06-01T00:00:00Z" }),
        variant_id: variants.agency,
      });
      if (updateFirst) await subscribe();
      await deliver("license_key_updated", "license-keys", "300", licenseKey({ limit: 3 }));
      expect(await license()).toMatchObject({
        id: before.id,
        key: before.key,
        paid_until: before.paid_until,
        plan_id: world.agency.id,
        activation_limit: null,
        locked_renewal_amount: 9900,
      });
    },
  );

  it("reports an unmapped variant and applies the change when the mapped event is replayed", async () => {
    await subscribe();
    const before = await license();
    await deliver("subscription_updated", "subscriptions", "900", {
      ...subscription("900", { updatedAt: "2026-06-01T00:00:00Z" }),
      variant_id: 9999,
    });
    expect(await license()).toEqual(before);
    const events = await env.DB.prepare(
      "SELECT id FROM provider_events WHERE connection_id = ? AND type = 'subscription_updated'",
    )
      .bind(world.connection)
      .first<{ id: string }>();
    const path = `/v1/provider-events/${events?.id}`;
    expect(await api(world.seller.admin, "GET", path)).toMatchObject({
      status: 200,
      body: { status: "failed", error: "Lemon Squeezy variant 9999 has no plan in Ownkey" },
    });
    expect(
      await api(world.seller.admin, "POST", `/v1/plans/${world.agency.id}/provider-prices`, {
        connection_id: world.connection,
        kind: "new",
        amount: 9900,
        currency: "USD",
        interval: "year",
        interval_count: 1,
        external_price_id: "9999",
      }),
    ).toMatchObject({ status: 200 });
    expect(await api(world.seller.admin, "POST", `${path}/replay`)).toMatchObject({ status: 200 });
    await drain(world.connection);
    expect(await api(world.seller.admin, "GET", path)).toMatchObject({
      status: 200,
      body: { status: "processed", error: null },
    });
    expect(await license()).toMatchObject({
      id: before.id,
      key: before.key,
      paid_until: before.paid_until,
      plan_id: world.agency.id,
    });
  });

  it("applies later key limit changes using the current variant's plan", async () => {
    await subscribe();
    expect(
      await api(world.seller.admin, "PATCH", `/v1/plans/${world.agency.id}`, {
        activation_limit: 10,
      }),
    ).toMatchObject({ status: 200 });
    await deliver("subscription_plan_changed", "subscriptions", "900", {
      ...subscription("900", { updatedAt: "2026-06-01T00:00:00Z" }),
      variant_id: variants.agency,
    });
    expect(await license()).toMatchObject({ plan_id: world.agency.id, activation_limit: 10 });
    await deliver("license_key_updated", "license-keys", "300", licenseKey({ limit: 3 }));
    expect(await license()).toMatchObject({ activation_limit: 10, external_limit: 3 });
    await deliver("license_key_updated", "license-keys", "300", licenseKey({ limit: 20 }));
    expect(await license()).toMatchObject({ activation_limit: 20, external_limit: 20 });
  });
});
