import { env } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { afterEach, expect, it, vi } from "vitest";
import { api, type Json, seedSeller } from "./helpers";
import { consumeEvents } from "./polar";

const secret = "whsec_OwnkeyFixtureSigningOnly";
const key = "rk_test_OwnkeyFixtureRestrictedKey";
const epoch = (date: string) => Date.parse(date) / 1000;
const paidAt = epoch("2026-01-15T12:00:00Z");
const nextCharge = epoch("2027-01-15T12:00:00Z");

function fakeStripe(account: string, periodEnd = nextCharge) {
  const calls: {
    method: string;
    path: string;
    fields: Record<string, string>;
    idempotencyKey: string | null;
  }[] = [];
  const sessions = new Map<string, Json>();
  const prices = new Map<string, Json>();
  const subs = new Map<string, Json>();
  const invoices = new Map<string, string>();
  const billingSnapshot = {
    status: "active",
    cancel_at_period_end: false,
    customer: "cus_fixtureBuyer",
    billing_mode: { type: "classic" },
    items: {
      has_more: false,
      data: [{ current_period_end: periodEnd, price: { currency: "usd", unit_amount: 4900 } }],
    },
  };
  const mappedPrice = {
    id: "price_fixture",
    active: true,
    product: "prod_fixture",
    unit_amount: 4900,
    tax_behavior: "exclusive",
    currency: "usd",
    recurring: { interval: "year", interval_count: 1 },
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.stripe.com") throw new Error("Unexpected fetch in Stripe test");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${key}`);
    expect(headers.get("stripe-version")).toBe("2026-11-18.endive");
    const method = init?.method ?? "GET";
    const fields = Object.fromEntries(
      init?.body ? new URLSearchParams(String(init.body)) : url.searchParams,
    );
    const path = url.pathname;
    calls.push({ method, path, fields, idempotencyKey: headers.get("idempotency-key") });
    if (path === "/v1/account")
      return Response.json({ id: account, business_profile: { name: "Fixture Stripe account" } });
    if (path === "/v1/tax/settings")
      return Response.json({ status: "active", defaults: { tax_behavior: "exclusive" } });
    if (path === "/v1/prices/price_fixture") return Response.json(mappedPrice);
    if (path === "/v1/prices" && method === "GET") {
      const stored = prices.get(fields["lookup_keys[0]"] ?? "");
      return Response.json({ data: stored ? [stored] : [] });
    }
    if (path === "/v1/prices" && method === "POST") {
      const created = {
        ...mappedPrice,
        id: "price_locked",
        unit_amount: Number(fields.unit_amount),
      };
      prices.set(fields.lookup_key ?? "", created);
      return Response.json(created);
    }
    if (path === "/v1/checkout/sessions" && method === "POST") {
      const id = `cs_test_fixture${sessions.size}`;
      const response = {
        id,
        url: `https://checkout.stripe.com/c/pay/${id}`,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        status: "open",
      };
      sessions.set(id, response);
      return Response.json(response);
    }
    if (path.startsWith("/v1/subscriptions/")) {
      const id = path.slice("/v1/subscriptions/".length);
      const snapshot = subs.get(id) ?? { id, ...billingSnapshot };
      if (method === "POST" && fields.trial_end) {
        snapshot.status = "trialing";
        snapshot.items = {
          ...snapshot.items,
          data: [{ ...snapshot.items.data[0], current_period_end: Number(fields.trial_end) }],
        };
      }
      if (method === "POST" && fields.cancel_at_period_end) snapshot.cancel_at_period_end = true;
      if (method === "DELETE") snapshot.status = "canceled";
      subs.set(id, snapshot);
      return Response.json(snapshot);
    }
    if (path === "/v1/invoice_payments") {
      const invoice = invoices.get(fields["payment[payment_intent]"] ?? "");
      return Response.json({ data: invoice ? [{ invoice }] : [] });
    }
    if (path === "/v1/customers/cus_fixtureBuyer") return Response.json({ discount: null });
    if (path === "/v1/checkout/sessions" && method === "GET") return Response.json({ data: [] });
    if (path.startsWith("/v1/invoices/"))
      return Response.json({ hosted_invoice_url: "https://invoice.stripe.com/i/fixture" });
    if (path === "/v1/billing_portal/sessions")
      return Response.json({ url: "https://billing.stripe.com/p/session/fixture" });
    if (path === "/v1/charges/ch_dispute")
      return Response.json({
        id: "ch_dispute",
        payment_intent: "pi_dispute",
        currency: "usd",
        amount: 4900,
        amount_refunded: 0,
      });
    throw new Error(`Unexpected Stripe mock route: ${method} ${path}`);
  });
  return { calls, subs, invoices, billingSnapshot, sessions };
}

async function setup(mode: "billing" | "managed_payments", interval: "year" | null = "year") {
  const seller = await seedSeller("Stripe fixture");
  const account = `acct_${seller.sellerId.replaceAll("_", "")}`;
  const stripe = fakeStripe(account);
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  const brand = (
    await api(seller.admin, "POST", "/v1/brands", {
      slug: "stripe-fixture",
      name: "Stripe fixture",
    })
  ).body.id;
  const product = (
    await api(seller.admin, "POST", "/v1/products", {
      brand,
      slug: "plugin",
      name: "Fixture Plugin",
      key_prefix: "TEST",
    })
  ).body.id;
  const plan = (
    await api(seller.admin, "POST", "/v1/plans", {
      product,
      name: "Single site",
      interval,
      price_amount: 4900,
      renewal_amount: interval ? 4900 : null,
      currency: "USD",
      activation_limit: 1,
    })
  ).body.id;
  const input = {
    brand,
    provider: "stripe",
    mode: "sandbox",
    stripe_mode: mode,
    api_key: key,
    store_id: account,
    webhook_secret: secret,
  };
  const made = await api(seller.admin, "POST", "/v1/connections", input);
  expect(made.status, made.text).toBe(200);
  expect(made.body).toMatchObject({
    provider: "stripe",
    stripe_mode: mode,
    capabilities: { new_payments: true, renewals: true, price_mapping: "price" },
  });
  const connection = made.body.id as string;
  const mapped = await api(seller.admin, "POST", `/v1/plans/${plan}/provider-prices`, {
    connection_id: connection,
    kind: "new",
    amount: 4900,
    currency: "USD",
    external_price_id: "price_fixture",
  });
  expect(mapped.status, mapped.text).toBe(200);
  expect(
    (
      await api(seller.admin, "PUT", `/v1/brands/${brand}/checkout-connection`, {
        connection_id: connection,
      })
    ).status,
  ).toBe(200);
  return { seller, brand, product, plan, connection, stripe, input };
}

afterEach(() => vi.restoreAllMocks());

function stripeEvent(type: string, object: unknown, created = paidAt) {
  return {
    id: `evt_fixture${newId("evt").slice(4)}`,
    type,
    created,
    api_version: "2026-11-18.endive",
    livemode: false,
    data: { object },
  };
}

async function send(
  connection: string,
  event: ReturnType<typeof stripeEvent>,
  options: { tamper?: boolean; offset?: number } = {},
) {
  const raw = JSON.stringify(event);
  const time = Math.floor(Date.now() / 1000) + (options.offset ?? 0);
  const text = new TextEncoder();
  const hmac = await crypto.subtle.importKey(
    "raw",
    text.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", hmac, text.encode(`${time}.${raw}`));
  const hex = Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return api(null, "POST", `/webhooks/stripe/${connection}`, options.tamper ? `${raw} ` : raw, {
    "Stripe-Signature": `t=${time},v1=${"0".repeat(64)},v1=${hex}`,
  });
}

async function deliver(
  connection: string,
  event: ReturnType<typeof stripeEvent>,
  status = "processed",
) {
  expect((await send(connection, event)).status).toBe(200);
  const query = env.DB.prepare(
    "SELECT id, status, error, body FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
  ).bind(connection, event.id);
  const row = await query.first<{ id: string; status: string }>();
  if (!row) throw new Error("Stripe event was not recorded");
  if (row.status !== "processed") await consumeEvents([row.id]);
  const consumed = await query.first<{ status: string; error: string | null; body: string }>();
  expect(consumed?.status, consumed?.error ?? undefined).toBe(status);
  return consumed;
}

function invoice(
  id: string,
  checkout: string | undefined,
  options: { kind?: string; at?: number; subtotal?: number; total?: number } = {},
) {
  return {
    id,
    status: "paid",
    billing_reason: options.kind ?? "subscription_create",
    customer: "cus_fixtureBuyer",
    customer_email: "stripe-buyer@example.test",
    customer_name: "Fixture Buyer",
    customer_address: { country: "CA", line1: "should not persist" },
    currency: "usd",
    total: options.total ?? 5880,
    total_excluding_tax: options.subtotal ?? 4900,
    subtotal: options.subtotal ?? 4900,
    status_transitions: { paid_at: options.at ?? paidAt },
    parent: {
      subscription_details: {
        subscription: "sub_fixture",
        metadata: { ownkey_checkout_id: checkout },
      },
    },
    hosted_invoice_url: "https://invoice.stripe.com/i/should-not-persist",
  };
}

async function open(world: Awaited<ReturnType<typeof setup>>) {
  const checkout = await api(world.seller.admin, "POST", `/v1/plans/${world.plan}/checkouts`, {});
  expect(checkout.status, checkout.text).toBe(200);
  return checkout.body.id as string;
}

it("stores the Stripe service and refuses credentials for another account or mode", async () => {
  const { seller, connection, input } = await setup("managed_payments");
  const listed = await api(seller.read, "GET", "/v1/connections");
  expect(listed.body.connections[0]).toMatchObject({
    stripe_mode: "managed_payments",
    has_webhook_secret: true,
  });
  expect(listed.text).not.toContain(key);
  expect(listed.text).not.toContain(secret);
  expect(
    await env.DB.prepare("SELECT tax_behavior FROM connections WHERE id = ?")
      .bind(connection)
      .first("tax_behavior"),
  ).toBe("location");
  expect(
    (await api(seller.admin, "POST", `/v1/connections/${connection}/test`)).body,
  ).toMatchObject({ ok: true, store: { id: input.store_id } });
  expect(
    (await api(seller.admin, "POST", "/v1/connections", { ...input, store_id: "acct_elsewhere" }))
      .status,
  ).toBe(400);
  expect(
    (
      await api(seller.admin, "PUT", `/v1/connections/${connection}/credentials`, {
        api_key: key.replace("_test_", "_live_"),
      })
    ).status,
  ).toBe(400);
});

it("rule-05 and rule-07: Stripe gives each paid subscription invoice one period and refunds only its own period", async () => {
  const world = await setup("billing");
  const checkout = await open(world);
  const created = world.stripe.calls.at(-1);
  expect(created).toMatchObject({
    method: "POST",
    path: "/v1/checkout/sessions",
    idempotencyKey: checkout,
    fields: {
      mode: "subscription",
      allow_promotion_codes: "true",
      "managed_payments[enabled]": "false",
      "line_items[0][price_data][product]": "prod_fixture",
      "line_items[0][price_data][unit_amount]": "4900",
      "automatic_tax[enabled]": "true",
      "subscription_data[metadata][ownkey_checkout_id]": checkout,
    },
  });
  const initialInvoice = invoice("in_first", checkout);
  const first = stripeEvent("invoice.paid", initialInvoice);
  expect((await send(world.connection, first, { tamper: true })).status).toBe(401);
  expect((await send(world.connection, first, { offset: -301 })).status).toBe(401);
  expect((await send(world.connection, { ...first, livemode: true })).status).toBe(400);
  expect(
    (await send(world.connection, { ...first, api_version: "2024-12-18.acacia" })).body.error.code,
  ).toBe("unsupported_api_version");
  await deliver(
    world.connection,
    stripeEvent("invoice.paid", invoice("in_trial", checkout, { total: 0, subtotal: 0 })),
  );
  await deliver(world.connection, stripeEvent("invoice.paid", invoice("in_unrelated", undefined)));
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM payments WHERE connection_id = ?")
      .bind(world.connection)
      .first("n"),
  ).toBe(0);
  const saved = await deliver(world.connection, first);
  expect(saved?.body).not.toContain("should-not-persist");
  expect(saved?.body).not.toContain("should not persist");
  expect((await send(world.connection, first)).body.duplicate).toBe(true);
  await deliver(world.connection, stripeEvent("invoice.paid", initialInvoice));
  const purchase = await env.DB.prepare(
    "SELECT l.id, l.paid_until, l.locked_renewal_amount, p.amount, p.tax_amount FROM licenses l JOIN payments p ON p.license_id = l.id WHERE p.checkout_id = ?",
  )
    .bind(checkout)
    .first<{ id: string }>();
  expect(purchase).toMatchObject({
    paid_until: "2027-01-15T12:00:00.000Z",
    locked_renewal_amount: 4900,
    amount: 4900,
    tax_amount: 980,
  });
  const payment = await env.DB.prepare("SELECT id, customer_id FROM payments WHERE checkout_id = ?")
    .bind(checkout)
    .first<{ id: string; customer_id: string }>();
  const session = await api(
    world.seller.admin,
    "POST",
    `/v1/customers/${payment?.customer_id}/sessions`,
  );
  expect(session.status, session.text).toBe(200);
  expect(
    (await api(session.body.token, "POST", `/v1/account/licenses/${purchase?.id}/manage`)).body,
  ).toEqual({ url: "https://billing.stripe.com/p/session/fixture" });
  expect(
    (await api(session.body.token, "POST", `/v1/account/payments/${payment?.id}/receipt-link`))
      .body,
  ).toEqual({ url: "https://invoice.stripe.com/i/fixture" });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM emails WHERE license_id = ? AND template = 'license_issued'",
    )
      .bind(purchase?.id)
      .first("n"),
  ).toBe(1);
  const subscription = world.stripe.subs.get("sub_fixture");
  subscription.items.data[0].current_period_end = epoch("2028-01-15T12:00:00Z");
  await deliver(
    world.connection,
    stripeEvent(
      "invoice.paid",
      invoice("in_cycle", checkout, { kind: "subscription_cycle", at: nextCharge }),
      nextCharge,
    ),
  );
  subscription.cancel_at_period_end = true;
  await deliver(
    world.connection,
    stripeEvent("customer.subscription.updated", { id: "sub_fixture" }, nextCharge + 1),
  );
  expect(
    await env.DB.prepare("SELECT status FROM subscriptions WHERE connection_id = ?")
      .bind(world.connection)
      .first("status"),
  ).toBe("canceled");
  expect(
    await env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?")
      .bind(purchase?.id)
      .first("paid_until"),
  ).toBe("2028-01-15T12:00:00.000Z");
  world.stripe.invoices.set("pi_cycle", "in_cycle");
  const refund = { id: "ch_cycle", payment_intent: "pi_cycle", currency: "usd", amount: 5880 };
  await deliver(
    world.connection,
    stripeEvent("charge.refunded", { ...refund, amount_refunded: 2940 }, nextCharge + 2),
  );
  expect(
    await env.DB.prepare("SELECT sum(amount) AS n FROM refunds WHERE connection_id = ?")
      .bind(world.connection)
      .first("n"),
  ).toBe(2450);
  await deliver(
    world.connection,
    stripeEvent("charge.refunded", { ...refund, amount_refunded: 5880 }, nextCharge + 3),
  );
  const periods = await env.DB.prepare(
    "SELECT per.ends_at, per.voided_at FROM license_periods per WHERE per.license_id = ? ORDER BY per.ends_at",
  )
    .bind(purchase?.id)
    .all();
  expect(periods.results).toEqual([
    { ends_at: "2027-01-15T12:00:00.000Z", voided_at: null },
    { ends_at: "2028-01-15T12:00:00.000Z", voided_at: "2027-01-15T12:00:03.000Z" },
  ]);
  const job = await env.DB.prepare(
    "SELECT id FROM provider_events WHERE connection_id = ? AND type = 'subscription.cancel_after_refund'",
  )
    .bind(world.connection)
    .first<string>("id");
  expect(job).toBeTruthy();
  if (job) await consumeEvents([job]);
  expect(world.stripe.calls).toContainEqual(
    expect.objectContaining({ method: "DELETE", path: "/v1/subscriptions/sub_fixture" }),
  );
});

it("rule-08 and rule-09: Managed Payments renews the same key at its locked Stripe price", async () => {
  const world = await setup("managed_payments");
  const first = await open(world);
  expect(world.stripe.calls.at(-1)?.fields).toMatchObject({
    "managed_payments[enabled]": "true",
    "line_items[0][price]": "price_fixture",
    allow_promotion_codes: "true",
  });
  expect(world.stripe.calls.at(-1)?.fields).not.toHaveProperty("automatic_tax[enabled]");
  await deliver(world.connection, stripeEvent("invoice.paid", invoice("in_managed", first)));
  const id = await env.DB.prepare("SELECT license_id FROM checkouts WHERE id = ?")
    .bind(first)
    .first<string>("license_id");
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 1 WHERE connection_id = ?",
    ).bind(world.connection),
    env.DB.prepare("UPDATE licenses SET locked_renewal_amount = 3900 WHERE id = ?").bind(id),
  ]);
  const route = `/v1/licenses/${id}/renewal-checkout`;
  const [a, b] = await Promise.all([
    api(world.seller.admin, "POST", route),
    api(world.seller.admin, "POST", route),
  ]);
  const renewed = [a, b].find(({ status }) => status === 200);
  expect(renewed).toBeDefined();
  expect(renewed?.body).toMatchObject({ amount: 3900, kind: "renewal" });
  expect((await api(world.seller.admin, "POST", route)).body.id).toBe(renewed?.body.id);
  expect(
    world.stripe.calls.filter(({ method, path }) => method === "POST" && path === "/v1/prices"),
  ).toHaveLength(1);
  expect(world.stripe.calls.at(-1)?.fields).toMatchObject({
    "managed_payments[enabled]": "true",
    "line_items[0][price]": "price_locked",
    allow_promotion_codes: "false",
    customer: "cus_fixtureBuyer",
  });
  expect(
    await env.DB.prepare(
      "SELECT external_price_id, amount FROM provider_prices WHERE connection_id = ? AND kind = 'locked'",
    )
      .bind(world.connection)
      .first(),
  ).toEqual({ external_price_id: "price_locked", amount: 3900 });
  const early = epoch("2026-07-01T12:00:00Z");
  world.stripe.subs.set("sub_replacement", {
    ...world.stripe.billingSnapshot,
    id: "sub_replacement",
    items: {
      has_more: false,
      data: [
        {
          current_period_end: epoch("2027-07-01T12:00:00Z"),
          price: { currency: "usd", unit_amount: 3900 },
        },
      ],
    },
  });
  const paid = invoice("in_replacement", renewed?.body.id, {
    at: early,
    total: 3900,
    subtotal: 3900,
  });
  paid.parent.subscription_details.subscription = "sub_replacement";
  await deliver(world.connection, stripeEvent("invoice.paid", paid, early));
  expect(
    await env.DB.prepare("SELECT kind, license_id, amount FROM payments WHERE checkout_id = ?")
      .bind(renewed?.body.id)
      .first(),
  ).toEqual({ kind: "renewal", license_id: id, amount: 3900 });
  expect(
    await env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?")
      .bind(id)
      .first("paid_until"),
  ).toBe("2028-01-15T12:00:00.000Z");
  expect(world.stripe.calls).toContainEqual(
    expect.objectContaining({
      method: "POST",
      path: "/v1/subscriptions/sub_replacement",
      fields: { trial_end: String(epoch("2028-01-15T12:00:00Z")), proration_behavior: "none" },
    }),
  );
});

it("uses the PaymentIntent for delayed lifetime purchases and applies the same dispute only once", async () => {
  const world = await setup("billing", null);
  const checkout = await open(world);
  const session = {
    id: "cs_test_fixture0",
    mode: "payment",
    payment_status: "unpaid",
    payment_intent: "pi_dispute",
    customer_details: { email: "lifetime@example.test" },
    currency: "usd",
    amount_subtotal: 4900,
    amount_total: 4900,
    total_details: { amount_tax: 0 },
    metadata: { ownkey_checkout_id: checkout },
  };
  await deliver(world.connection, stripeEvent("checkout.session.completed", session));
  expect(
    await env.DB.prepare("SELECT status FROM checkouts WHERE id = ?")
      .bind(checkout)
      .first("status"),
  ).toBe("open");
  await deliver(
    world.connection,
    stripeEvent("checkout.session.async_payment_succeeded", { ...session, payment_status: "paid" }),
  );
  const dispute = {
    id: "dp_fixture",
    charge: "ch_dispute",
    amount: 2000,
    currency: "usd",
    status: "needs_response",
  };
  await deliver(world.connection, stripeEvent("charge.dispute.created", dispute, paidAt + 1));
  await deliver(
    world.connection,
    stripeEvent("charge.dispute.funds_withdrawn", dispute, paidAt + 2),
  );
  expect(
    await env.DB.prepare(
      "SELECT external_payment_id, disabled_reason FROM payments p JOIN licenses l ON l.id = p.license_id WHERE checkout_id = ?",
    )
      .bind(checkout)
      .first(),
  ).toEqual({ external_payment_id: "pi_dispute", disabled_reason: "chargeback" });
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM refunds WHERE connection_id = ?")
      .bind(world.connection)
      .first("n"),
  ).toBe(1);
});
