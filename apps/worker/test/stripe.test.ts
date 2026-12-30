import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { newId } from "@ownkey/core";
import * as schema from "@ownkey/core/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, it, vi } from "vitest";
import { dashboard, signIn } from "./dashboard-keys";
import { api, callTool, createFixtureConnection, type Json, origin, seedSeller } from "./helpers";
import { switchPlanAtLemonSqueezy } from "./lemonsqueezy";
import { consumeEvents } from "./polar";

const secret = "whsec_OwnkeyFixtureSigningOnly";
const key = "rk_test_OwnkeyFixtureRestrictedKey";
const epoch = (date: string) => Date.parse(date) / 1000;
const paidAt = epoch("2026-01-15T12:00:00Z");
const nextCharge = epoch("2027-01-15T12:00:00Z");

function fakeStripe(account: string, taxSettings: boolean) {
  const calls: {
    method: string;
    path: string;
    fields: Record<string, string>;
    idempotencyKey: string | null;
  }[] = [];
  const sessions = new Map<string, Json>();
  const prices = new Map<string, Json>();
  const subs = new Map<string, Json>();
  const invoices = new Map<string, { invoice: string; amount_paid: number }>();
  const invoiceHistory = new Map<string, Json[]>();
  const billingSnapshot = {
    status: "active",
    cancel_at_period_end: false,
    customer: "cus_fixtureBuyer",
    billing_mode: { type: "classic" },
    items: {
      has_more: false,
      data: [{ current_period_end: nextCharge, price: { currency: "usd", unit_amount: 4900 } }],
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
      return taxSettings
        ? Response.json({ status: "active", defaults: { tax_behavior: "exclusive" } })
        : new Response(null, { status: 403 });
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
      if (fields.invoice) {
        return Response.json({
          data: [...invoices]
            .filter(([, allocation]) => allocation.invoice === fields.invoice)
            .map(([intent, allocation]) => ({ id: `inpay_${intent.slice(3)}`, ...allocation })),
        });
      }
      const intent = fields["payment[payment_intent]"] ?? "";
      const allocation = invoices.get(fields["payment[payment_intent]"] ?? "");
      return Response.json({
        data: allocation ? [{ id: `inpay_${intent.slice(3)}`, ...allocation }] : [],
      });
    }
    if (path === "/v1/customers/cus_fixtureBuyer") return Response.json({ discount: null });
    if (path === "/v1/checkout/sessions" && method === "GET") {
      return Response.json({
        data: [...sessions.values()].filter(
          (session) => fields.subscription && session.subscription === fields.subscription,
        ),
      });
    }
    if (path.startsWith("/v1/checkout/sessions/") && path.endsWith("/expire")) {
      const session = sessions.get(path.split("/").at(-2) ?? "");
      if (session?.status !== "open") return new Response(null, { status: 400 });
      session.status = "expired";
      return Response.json(session);
    }
    if (path.startsWith("/v1/checkout/sessions/"))
      return Response.json(sessions.get(path.split("/").at(-1) ?? ""));
    if (path === "/v1/invoices")
      return Response.json({
        has_more: false,
        data: (invoiceHistory.get(fields.subscription ?? "") ?? []).filter(
          (entry) => entry.created <= Number(fields["created[lte]"] ?? Number.MAX_SAFE_INTEGER),
        ),
      });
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
  return { calls, subs, invoices, invoiceHistory, billingSnapshot, sessions };
}

async function setup(
  mode: "billing" | "managed_payments",
  interval: "year" | null = "year",
  options: { taxSettings?: boolean; webhook?: boolean } = {},
) {
  const seller = await seedSeller("Stripe fixture");
  const account = `acct_${seller.sellerId.replaceAll("_", "")}`;
  const stripe = fakeStripe(account, options.taxSettings ?? true);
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
    ...(options.webhook === false ? {} : { webhook_secret: secret }),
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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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
    created: options.at ?? paidAt,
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

it("connects Stripe Billing with a key that has no Tax settings access", async () => {
  const world = await setup("billing", "year", { taxSettings: false });
  expect(
    await env.DB.prepare("SELECT tax_behavior FROM connections WHERE id = ?")
      .bind(world.connection)
      .first("tax_behavior"),
  ).toBeNull();
  await open(world);
  expect(world.stripe.calls.at(-1)?.fields).not.toHaveProperty("automatic_tax[enabled]");
});

it("filters seller payments by Stripe in both filter forms", async () => {
  const world = await setup("billing");
  const checkout = await open(world);
  await deliver(world.connection, stripeEvent("invoice.paid", invoice("in_filter", checkout)));
  for (const filter of ["provider=stripe", "providers=stripe"]) {
    const result = await api(world.seller.read, "GET", `/v1/payments?${filter}`);
    expect(result.status, result.text).toBe(200);
    expect(result.body.payments).toMatchObject([
      { provider: "stripe", external_payment_id: "in_filter" },
    ]);
  }
  const tool = await callTool(world.seller.read, "payments_list", { providers: ["stripe"] });
  expect(tool).toMatchObject({
    isError: false,
    data: { payments: [{ provider: "stripe", external_payment_id: "in_filter" }] },
  });
});

it("filters dashboard payments and revenue by Stripe", async () => {
  const world = await setup("billing");
  const checkout = await open(world);
  const today = Math.floor(Date.now() / 1000) - 60;
  await deliver(
    world.connection,
    stripeEvent("invoice.paid", invoice("in_report", checkout, { at: today })),
  );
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
  const cookie = await signIn({ sellerId, userId });
  const listed = await dashboard("/app/ops/payments.listDashboard", {
    cookie,
    body: { providers: ["stripe"] },
  });
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({
    payments: [{ provider: "stripe", external_payment_id: "in_report" }],
  });
  const result = await dashboard("/app/ops/overview.summaryForDashboard", {
    cookie,
    body: { provider: "stripe", basis: "revenue" },
  });
  const body = await result.json<{ revenue: unknown }>();
  expect(result.status, JSON.stringify(body)).toBe(200);
  expect(body.revenue).toMatchObject([{ currency: "USD", amount: 4900 }]);
});

it("refuses Stripe Checkout until the signing secret is set", async () => {
  const world = await setup("billing", "year", { webhook: false });
  const checkout = await api(world.seller.admin, "POST", `/v1/plans/${world.plan}/checkouts`, {});
  expect(checkout.body.error?.code).toBe("webhook_secret_required");
  expect(world.stripe.calls.filter(({ path }) => path === "/v1/checkout/sessions")).toHaveLength(0);
});

it("fulfills the first Stripe charge after a confirmed free trial", async () => {
  const world = await setup("billing");
  const user = newId("usr");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email, name) VALUES (?, ?, 'Fixture owner')").bind(
      user,
      `${user}@example.test`,
    ),
    env.DB.prepare(
      "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
    ).bind(newId("sus"), world.seller.sellerId, user),
  ]);
  const checkout = await open(world);
  const trial = invoice("in_trial", checkout, { total: 0, subtotal: 0 });
  Object.assign(world.stripe.sessions.get("cs_test_fixture0"), {
    subscription: "sub_fixture",
    invoice: trial,
  });
  await deliver(world.connection, stripeEvent("invoice.paid", trial, paidAt - 1));
  const first = invoice("in_afterTrial", checkout, { kind: "subscription_cycle" });
  const later = invoice("in_later", checkout, { kind: "subscription_cycle", at: nextCharge });
  world.stripe.invoiceHistory.set("sub_fixture", [later, first, trial]);
  const laterEvent = stripeEvent("invoice.paid", later, nextCharge);
  await deliver(world.connection, laterEvent, "pending");
  await deliver(world.connection, stripeEvent("invoice.paid", first));
  expect(
    await env.DB.prepare("SELECT kind, external_payment_id FROM payments WHERE checkout_id = ?")
      .bind(checkout)
      .first(),
  ).toEqual({ kind: "new", external_payment_id: "in_afterTrial" });
  expect(
    await env.DB.prepare("SELECT kind FROM notifications WHERE seller_id = ? AND user_id = ?")
      .bind(world.seller.sellerId, user)
      .first("kind"),
  ).toBe("sale");
  await deliver(world.connection, laterEvent);
});

it("keeps a paused Stripe term out of grace, reports same-second cancellation, and preserves its final status", async () => {
  const world = await setup("billing");
  const user = newId("usr");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email, name) VALUES (?, ?, 'Fixture owner')").bind(
      user,
      `${user}@example.test`,
    ),
    env.DB.prepare(
      "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
    ).bind(newId("sus"), world.seller.sellerId, user),
  ]);
  const checkout = await open(world);
  await deliver(world.connection, stripeEvent("invoice.paid", invoice("in_paused", checkout)));
  const stored = env.DB.prepare(
    "SELECT status, grace_blocked FROM subscriptions WHERE connection_id = ?",
  ).bind(world.connection);
  const subscription = world.stripe.subs.get("sub_fixture");
  const change = () =>
    deliver(world.connection, stripeEvent("customer.subscription.updated", { id: "sub_fixture" }));
  subscription.status = "unpaid";
  await change();
  expect(await stored.first()).toEqual({ status: "paused", grace_blocked: 1 });
  subscription.status = "active";
  await change();
  expect(await stored.first()).toEqual({ status: "active", grace_blocked: 0 });
  Object.assign(subscription, {
    status: "past_due",
    pause_collection: { behavior: "keep_as_draft" },
  });
  await change();
  expect(await stored.first()).toEqual({ status: "paused", grace_blocked: 1 });
  Object.assign(subscription, {
    status: "active",
    cancel_at_period_end: true,
  });
  await change();
  expect(await stored.first()).toEqual({ status: "canceled", grace_blocked: 1 });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM notifications WHERE seller_id = ? AND kind = 'subscription_canceled'",
    )
      .bind(world.seller.sellerId)
      .first("n"),
  ).toBe(1);
  subscription.status = "canceled";
  await change();
  Object.assign(subscription, {
    status: "active",
    pause_collection: null,
    cancel_at_period_end: false,
  });
  await change();
  expect(await stored.first()).toEqual({ status: "ended", grace_blocked: 1 });
});

it("records a refund of the cash portion of a Stripe invoice paid partly with credit", async () => {
  const world = await setup("billing");
  const checkout = await open(world);
  await deliver(world.connection, stripeEvent("invoice.paid", invoice("in_credit", checkout)));
  world.stripe.invoices.set("pi_credit", { invoice: "in_credit", amount_paid: 2940 });
  await deliver(
    world.connection,
    stripeEvent(
      "charge.refunded",
      {
        id: "ch_credit",
        payment_intent: "pi_credit",
        currency: "usd",
        amount: 2940,
        amount_refunded: 2940,
      },
      paidAt + 1,
    ),
  );
  expect(
    await env.DB.prepare("SELECT amount FROM refunds WHERE connection_id = ?")
      .bind(world.connection)
      .first("amount"),
  ).toBe(2450);
  expect(
    await env.DB.prepare(
      "SELECT l.disabled_reason FROM checkouts co JOIN licenses l ON l.id = co.license_id WHERE co.id = ?",
    )
      .bind(checkout)
      .first("disabled_reason"),
  ).toBeNull();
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
  subscription.status = "past_due";
  await deliver(
    world.connection,
    stripeEvent("customer.subscription.updated", { id: "sub_fixture" }, nextCharge),
  );
  expect(
    await env.DB.prepare("SELECT status FROM subscriptions WHERE connection_id = ?")
      .bind(world.connection)
      .first("status"),
  ).toBe("past_due");
  expect(
    (await api(world.seller.admin, "POST", `/v1/licenses/${purchase?.id}/renewal-checkout`)).body
      .error.code,
  ).toBe("not_renewable");
  subscription.status = "active";
  await deliver(
    world.connection,
    stripeEvent("customer.subscription.updated", { id: "sub_fixture" }, nextCharge),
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
  world.stripe.invoices.set("pi_split", { invoice: "in_cycle", amount_paid: 2940 });
  world.stripe.invoices.set("pi_cycle", { invoice: "in_cycle", amount_paid: 2940 });
  await deliver(
    world.connection,
    stripeEvent(
      "charge.refunded",
      {
        id: "ch_split",
        payment_intent: "pi_split",
        currency: "usd",
        amount: 2940,
        amount_refunded: 2940,
      },
      nextCharge + 1,
    ),
    "failed",
  );
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM refunds WHERE connection_id = ?")
      .bind(world.connection)
      .first("n"),
  ).toBe(0);
  world.stripe.invoices.delete("pi_split");
  world.stripe.invoices.set("pi_cycle", { invoice: "in_cycle", amount_paid: 5880 });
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
  vi.setSystemTime(new Date("2026-07-02T00:00:00Z"));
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
  let renewed = [a, b].find(({ status }) => status === 200);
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
  const polar = await createFixtureConnection(world.seller.admin, {
    brand: world.brand,
    provider: "polar",
    mode: "sandbox",
    api_key: "polar_oat_fixture_renewal_switch",
    store_id: "00000000-0000-4000-8000-000000000098",
  });
  expect(polar.status, polar.text).toBe(200);
  expect(
    (
      await api(world.seller.admin, "POST", `/v1/plans/${world.plan}/provider-prices`, {
        connection_id: polar.body.id,
        kind: "new",
        amount: 4900,
        currency: "USD",
        external_product_id: "prod_fixturePolar",
      })
    ).status,
  ).toBe(200);
  const brandCheckout = `/v1/brands/${world.brand}/checkout-connection`;
  expect(
    (await api(world.seller.admin, "PUT", brandCheckout, { connection_id: polar.body.id })).status,
  ).toBe(200);
  expect((await api(world.seller.admin, "POST", route)).body.error.code).toBe("checkout_pending");
  expect(
    (await api(world.seller.admin, "PUT", brandCheckout, { connection_id: world.connection }))
      .status,
  ).toBe(200);
  const previous = await env.DB.prepare("SELECT external_checkout_id FROM checkouts WHERE id = ?")
    .bind(renewed?.body.id)
    .first<string>("external_checkout_id");
  const pending = world.stripe.sessions.get(previous ?? "");
  Object.assign(pending, {
    status: "complete",
    payment_status: "unpaid",
    subscription: { status: "incomplete" },
    invoice: { status: "open" },
  });
  await env.DB.prepare("UPDATE checkouts SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(renewed?.body.id)
    .run();
  expect((await api(world.seller.admin, "POST", route)).body.error.code).toBe("checkout_pending");
  Object.assign(pending, {
    subscription: { status: "incomplete_expired" },
    invoice: { status: "void" },
  });
  renewed = await api(world.seller.admin, "POST", route);
  expect(renewed.status, renewed.text).toBe(200);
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

it("rule-07: Stripe payments add the period they paid for after the license moves to another plan", async () => {
  vi.setSystemTime(new Date("2026-07-02T00:00:00Z"));
  const world = await setup("billing");
  await deliver(
    world.connection,
    stripeEvent("invoice.paid", invoice("in_first", await open(world))),
  );
  const license = await env.DB.prepare("SELECT license_id FROM payments WHERE connection_id = ?")
    .bind(world.connection)
    .first<string>("license_id");
  await env.DB.prepare(
    "UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 1 WHERE connection_id = ?",
  )
    .bind(world.connection)
    .run();
  const renewal = await api(world.seller.admin, "POST", `/v1/licenses/${license}/renewal-checkout`);
  expect(renewal.status, renewal.text).toBe(200);
  const monthly = await api(world.seller.admin, "POST", "/v1/plans", {
    product: world.product,
    name: "Monthly",
    activation_limit: 1,
    interval: "month",
    price_amount: 500,
    renewal_amount: 500,
    currency: "USD",
  });
  await env.DB.prepare("UPDATE licenses SET plan_id = ? WHERE id = ?")
    .bind(monthly.body.id, license)
    .run();
  const yearly = {
    ...world.stripe.billingSnapshot,
    id: "sub_yearly",
    items: {
      has_more: false,
      data: [
        {
          current_period_end: epoch("2027-07-01T12:00:00Z"),
          price: {
            currency: "usd",
            unit_amount: 4900,
            recurring: { interval: "year", interval_count: 1 },
          },
        },
      ],
    },
  };
  const paidUntil = async (id: string, kind: string, at: string, latest = id) => {
    world.stripe.subs.set("sub_yearly", { ...yearly, latest_invoice: latest });
    const paid = invoice(id, renewal.body.id, { kind, at: epoch(at) });
    paid.parent.subscription_details.subscription = "sub_yearly";
    await deliver(world.connection, stripeEvent("invoice.paid", paid, epoch(at)));
    return env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?")
      .bind(license)
      .first("paid_until");
  };
  expect(await paidUntil("in_renewal", "subscription_create", "2026-07-01T12:00:00Z")).toBe(
    "2028-01-15T12:00:00.000Z",
  );
  expect(await paidUntil("in_next", "subscription_cycle", "2028-01-15T12:00:00Z")).toBe(
    "2029-01-15T12:00:00.000Z",
  );
  // This invoice was paid before the subscription moved to its yearly price.
  const late = await paidUntil(
    "in_late",
    "subscription_cycle",
    "2029-01-15T12:00:00Z",
    "in_yearly",
  );
  expect(late).toBe("2029-02-15T12:00:00.000Z");
});

it.each(["open", "complete", "unreachable", "starting"])(
  "rule-08: a plan change closes an unpaid Stripe renewal link and keeps a paid one (%s)",
  async (session) => {
    vi.setSystemTime(new Date("2026-07-02T00:00:00Z"));
    const world = await setup("billing");
    await deliver(
      world.connection,
      stripeEvent("invoice.paid", invoice("in_first", await open(world))),
    );
    const license = await env.DB.prepare("SELECT license_id FROM payments WHERE connection_id = ?")
      .bind(world.connection)
      .first<string>("license_id");
    await env.DB.prepare(
      "UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 1 WHERE connection_id = ?",
    )
      .bind(world.connection)
      .run();
    const route = `/v1/licenses/${license}/renewal-checkout`;
    const old = await api(world.seller.admin, "POST", route);
    expect(old.status, old.text).toBe(200);
    const share = new URL(old.body.share_url).pathname;
    const follow = async () =>
      (await SELF.fetch(`${origin}${share}`, { redirect: "manual" })).headers.get("location");
    expect(await follow()).toBe(old.body.url);
    const account = new URL(world.stripe.calls.at(-1)?.fields.cancel_url ?? "");
    expect(account.pathname).toMatch(/^\/account\//);
    expect(account.search).toBe(`?license=${license}`);

    const pending = world.stripe.sessions.get("cs_test_fixture1");
    Object.assign(pending, { status: session, payment_status: "unpaid" });
    const saveSession = (id: string | null) =>
      env.DB.prepare("UPDATE checkouts SET external_checkout_id = ? WHERE id = ?")
        .bind(id, old.body.id)
        .run();
    if (session === "starting") {
      pending.status = "open";
      await saveSession(null);
    }
    if (session === "unreachable") world.stripe.sessions.delete("cs_test_fixture1");
    const plan = await switchPlanAtLemonSqueezy(world.seller.admin, license ?? "", world);
    expect(
      await env.DB.prepare("SELECT plan_id FROM licenses WHERE id = ?")
        .bind(license)
        .first("plan_id"),
    ).toBe(plan);
    expect(await follow()).toBe(account.href);
    if (session === "unreachable") {
      Object.assign(pending, { status: "open" });
      world.stripe.sessions.set("cs_test_fixture1", pending);
      expect((await api(world.seller.admin, "POST", route)).body.error.code).toBe(
        "plan_not_mapped",
      );
      expect(pending.status).toBe("expired");
      return;
    }
    const mapped = await api(world.seller.admin, "POST", `/v1/plans/${plan}/provider-prices`, {
      connection_id: world.connection,
      kind: "new",
      amount: 9900,
      currency: "USD",
      external_price_id: "price_fixture",
    });
    expect(mapped.status, mapped.text).toBe(200);

    if (session === "starting") {
      expect((await api(world.seller.admin, "POST", route)).body.error.code).toBe(
        "checkout_pending",
      );
      await saveSession("cs_test_fixture1");
    }
    if (session === "open") expect(pending.status).toBe("expired");
    if (session === "open" || session === "starting") {
      const next = await api(world.seller.admin, "POST", route);
      expect(next.status, next.text).toBe(200);
      expect(next.body).toMatchObject({ amount: 9900, plan_id: plan, status: "open" });
      expect(pending.status).toBe("expired");
      return;
    }
    expect((await api(world.seller.admin, "POST", route)).body.error.code).toBe("checkout_pending");
    const paid = invoice("in_old_link", old.body.id, { at: epoch("2026-07-01T12:00:00Z") });
    paid.parent.subscription_details.subscription = "sub_oldLink";
    await deliver(world.connection, stripeEvent("invoice.paid", paid, paid.created));
    expect(
      await env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?")
        .bind(license)
        .first("paid_until"),
    ).toBe("2028-01-15T12:00:00.000Z");
  },
);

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

it("adds the Stripe service without changing existing connections", async () => {
  const db = env.TEST_MIGRATION_DB;
  const index = env.TEST_MIGRATIONS.findIndex(({ name }) =>
    name.endsWith("_stripe_connections.sql"),
  );
  expect(index).toBeGreaterThan(0);
  await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, index));
  const seller = newId("sel");
  const brand = newId("brd");
  await db.batch([
    db.prepare("INSERT INTO sellers (id, name) VALUES (?, 'Fixture')").bind(seller),
    db
      .prepare("INSERT INTO brands (id, seller_id, slug, name) VALUES (?, ?, 'fixture', 'Fixture')")
      .bind(brand, seller),
  ]);
  const insertExisting = (id: string, store: string) =>
    db
      .prepare(
        "INSERT INTO connections (id, seller_id, brand_id, provider, mode, external_store_id, credentials) VALUES (?, ?, ?, 'polar', 'sandbox', ?, 'fixture')",
      )
      .bind(id, seller, brand, store)
      .run();
  const readExisting = () =>
    drizzle(db)
      .select(schema.connectionColumns)
      .from(schema.connections)
      .where(eq(schema.connections.sellerId, seller));
  const before = newId("con");
  await insertExisting(before, "pre-migration");
  const rowsBefore = await readExisting();
  expect(rowsBefore).toMatchObject([{ id: before, externalStoreId: "pre-migration" }]);
  const column = () =>
    db
      .prepare("SELECT name FROM pragma_table_info('connections') WHERE name = 'stripe_mode'")
      .first();
  expect(await column()).toBeNull();

  await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(index, index + 1));
  expect(await column()).toEqual({ name: "stripe_mode" });
  expect(await readExisting()).toEqual(rowsBefore);
  const after = newId("con");
  await insertExisting(after, "post-migration");
  const rowsAfter = await drizzle(db)
    .select({ id: schema.connections.id, stripeMode: schema.connections.stripeMode })
    .from(schema.connections)
    .where(eq(schema.connections.sellerId, seller));
  expect(rowsAfter).toEqual(
    expect.arrayContaining([
      { id: before, stripeMode: null },
      { id: after, stripeMode: null },
    ]),
  );
});
