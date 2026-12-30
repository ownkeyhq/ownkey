import { env, SELF } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { afterEach, expect, it, vi } from "vitest";
import { api, type Json, origin, seedCatalog, seedSeller } from "./helpers";
import { switchPlanAtLemonSqueezy } from "./lemonsqueezy";
import { consumeEvents } from "./polar";

const secret = "pdl_fixture_webhook_secret";
const key = `pdl_sdbx_apikey_${"a".repeat(26)}_${"B".repeat(22)}_FIX`;
const payoutPage = "https://lazyblocks.com/paddle";
const portal = "https://sandbox-customer-portal.paddle.com/cpl_fixture?token=fixture-only";
const receipt = "https://paddle-sandbox-invoice-service-pdfs.s3.amazonaws.com/invoices/fixture.pdf";
const firstPaid = "2026-03-15T12:00:00.000Z";
const firstEnd = "2027-03-15T12:00:00.000Z";
const fixtureId = (prefix: string) => `${prefix}_fixture${newId("evt").slice(5)}`;
const buyerEmail = "paddle-buyer@example.test";

function fakePaddle(account: string, product: string) {
  const customer = fixtureId("ctm");
  const transactions = new Map<string, Json>();
  const subscriptions = new Map<string, Json>();
  const calls: { method: string; path: string; body: Json }[] = [];
  const settings = { discountCodes: false, receipt };
  const answer = (data: unknown) => Response.json({ data });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.host).toBe("sandbox-api.paddle.com");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${key}`);
    expect(new Headers(init?.headers).get("paddle-version")).toBe("1");
    expect(init?.redirect).toBe("manual");
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path, body });
    if (path === "/account") return answer({ id: account, display_name: "Paddle fixture" });
    if (path === "/settings/tax") return answer({ default_tax_mode: "inclusive" });
    if (path === "/settings/currency-conversions")
      return answer({ USD: { enabled: true }, EUR: { enabled: false } });
    if (path === "/settings/checkout-url") return answer({ default_url: payoutPage });
    if (path === "/settings/checkout-features")
      return answer({ discounts_enabled: settings.discountCodes });
    if (path === "/customers") return answer([{ id: customer }]);
    if (path === `/customers/${customer}`)
      return answer({ id: customer, email: buyerEmail, name: "Fixture Buyer" });
    if (path.startsWith(`/customers/${customer}/addresses/`)) return answer({ country_code: "US" });
    if (path === `/customers/${customer}/portal-sessions`)
      return answer({
        customer_id: customer,
        urls: { subscriptions: [{ id: body.subscription_ids[0], view_subscription: portal }] },
      });
    if (path === "/transactions" && method === "POST") {
      const id = fixtureId("txn");
      const transaction = {
        ...body,
        id,
        status: "draft",
        checkout: { url: `${payoutPage}?_ptxn=${id}` },
      };
      expect(body.items[0].price.product_id).toBe(product);
      transactions.set(id, transaction);
      return answer(transaction);
    }
    if (path.startsWith("/transactions/")) {
      const [, , id, invoice] = path.split("/");
      const transaction = transactions.get(id ?? "");
      if (!transaction) return new Response(null, { status: 404 });
      if (invoice === "invoice") return answer({ url: settings.receipt });
      if (method === "PATCH") transaction.status = body.status;
      return answer(transaction);
    }
    if (path.startsWith("/subscriptions/")) {
      const [, , id, cancel] = path.split("/");
      const sub = subscriptions.get(id ?? "");
      if (!sub) return new Response(null, { status: 404 });
      if (method === "PATCH") {
        sub.next_billed_at = body.next_billed_at;
        sub.current_billing_period.ends_at = body.next_billed_at;
        sub.updated_at = "2027-03-01T10:00:01.000002Z";
      }
      if (cancel === "cancel") {
        if (body.effective_from === "immediately") sub.status = "canceled";
        else sub.scheduled_change = { action: "cancel", effective_at: sub.next_billed_at };
        sub.updated_at = "2028-04-15T12:00:00.001Z";
      }
      return answer(sub);
    }
    throw new Error(`Unexpected Paddle Billing mock route: ${method} ${path}`);
  });
  return { calls, customer, transactions, subscriptions, settings };
}

async function setup(webhook = true) {
  const seller = await seedSeller("Paddle Billing fixture");
  const { brand, plan } = await seedCatalog(seller);
  const account = fixtureId("slr");
  const product = fixtureId("pro");
  const paddle = fakePaddle(account, product);
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  const input = {
    brand: brand.id,
    provider: "paddle_billing",
    mode: "sandbox",
    store_id: account,
    api_key: key,
    ...(webhook ? { webhook_secret: secret } : {}),
  };
  const created = await api(seller.admin, "POST", "/v1/connections", input);
  expect(created.status, created.text).toBe(200);
  const connection = created.body.id as string;
  const mapping = await api(seller.admin, "POST", `/v1/plans/${plan.id}/provider-prices`, {
    connection_id: connection,
    kind: "new",
    amount: 4900,
    currency: "USD",
    external_product_id: product,
  });
  expect(mapping.status, mapping.text).toBe(200);
  const activated = await api(seller.admin, "PUT", `/v1/brands/${brand.id}/checkout-connection`, {
    connection_id: connection,
  });
  expect(activated.status, activated.text).toBe(200);
  return { seller, brand, plan, product, connection, paddle, input, created };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function event(event_type: string, data: unknown, occurred_at = firstPaid) {
  return { event_id: fixtureId("evt"), event_type, occurred_at, data };
}

async function send(
  connection: string,
  eventBody: ReturnType<typeof event>,
  options: { tamper?: boolean; offset?: number } = {},
) {
  const raw = JSON.stringify(eventBody);
  const now = Math.floor(Date.now() / 1000) + (options.offset ?? 0);
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", hmac, encoder.encode(`${now}:${raw}`));
  const hex = Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  return api(
    null,
    "POST",
    `/webhooks/paddle-billing/${connection}`,
    options.tamper ? `${raw} ` : raw,
    {
      "Paddle-Signature": `ts=${now};h1=${"0".repeat(64)};h1=${hex}`,
    },
  );
}

async function queued(connection: string, incoming: ReturnType<typeof event>) {
  const intake = await send(connection, incoming);
  expect(intake.status, intake.text).toBe(200);
  const stored = await env.DB.prepare(
    "SELECT id, body FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
  )
    .bind(connection, incoming.event_id)
    .first<{ id: string; body: string }>();
  if (!stored) throw new Error("Paddle Billing did not store its webhook");
  return stored;
}

async function apply(connection: string, incoming: ReturnType<typeof event>) {
  const stored = await queued(connection, incoming);
  await consumeEvents([stored.id]);
  expect(
    await env.DB.prepare("SELECT status FROM provider_events WHERE id = ?")
      .bind(stored.id)
      .first("status"),
  ).toBe("processed");
  return stored.body;
}

type World = Awaited<ReturnType<typeof setup>>;

function subscription(world: World, items: Json, end = firstEnd) {
  const sub = {
    id: fixtureId("sub"),
    customer_id: world.paddle.customer,
    status: "active",
    next_billed_at: end,
    current_billing_period: { ends_at: end },
    scheduled_change: null,
    updated_at: firstPaid,
    items,
  };
  world.paddle.subscriptions.set(sub.id, sub);
  return sub;
}

async function open(world: World) {
  const response = await api(
    world.seller.admin,
    "POST",
    `/v1/plans/${world.plan.id}/checkouts`,
    {},
  );
  expect(response.status, response.text).toBe(200);
  const id = new URL(response.body.url).searchParams.get("_ptxn") ?? "";
  const transaction = world.paddle.transactions.get(id);
  expect(transaction).toBeDefined();
  return { checkout: response.body, transaction };
}

function paid(world: World, transaction: Json, subscription_id: string | null, paidAt = firstPaid) {
  const subtotal = Number(transaction.items[0].price.unit_price.amount);
  const capture = {
    ...transaction,
    status: "completed",
    customer_id: world.paddle.customer,
    subscription_id,
    address_id: fixtureId("add"),
    details: {
      totals: {
        subtotal: String(subtotal),
        discount: "0",
        total: String(subtotal + 980),
        tax: "980",
        grand_total: String(subtotal + 980),
        fee: "300",
        earnings: String(subtotal - 300),
        currency_code: "USD",
      },
    },
    payments: [
      {
        status: "captured",
        captured_at: paidAt,
        method_details: { cardholder_name: "discard-this-field" },
      },
    ],
  };
  world.paddle.transactions.set(transaction.id, capture);
  return capture;
}

function refund(transaction: Json, subtotal: number, patch: Json = {}) {
  return {
    id: fixtureId("adj"),
    transaction_id: transaction.id,
    action: "refund",
    status: "approved",
    currency_code: "USD",
    totals: { subtotal: String(subtotal), tax: "50", fee: "10", currency_code: "USD" },
    updated_at: "2027-04-15T12:00:00.000Z",
    ...patch,
  };
}

it("connects Paddle Billing separately and verifies account, mode and seller ownership", async () => {
  const { seller, connection, input, created } = await setup();
  expect(created.body).toMatchObject({
    provider: "paddle_billing",
    capabilities: { new_payments: true, renewals: true, price_mapping: "product" },
  });
  expect(created.body.webhook_url).toMatch(`/webhooks/paddle-billing/${connection}`);
  expect(created.body).not.toHaveProperty("api_key");
  const endpoint = `/v1/connections/${connection}/test`;
  expect((await api(seller.admin, "POST", endpoint)).body).toMatchObject({
    ok: true,
    store: { id: input.store_id },
  });
  expect((await api((await seedSeller()).admin, "POST", endpoint)).status).toBe(404);
  expect(
    (await api(seller.admin, "POST", "/v1/connections", { ...input, store_id: fixtureId("slr") }))
      .status,
  ).toBe(400);
  expect(
    (await api(seller.admin, "POST", "/v1/connections", { ...input, mode: "live" })).status,
  ).toBe(400);
  expect((await api(null, "POST", `/webhooks/paddle-classic/${connection}`, {})).status).toBe(404);
});

it("refuses a payable Paddle checkout until the connection can verify webhooks", async () => {
  const world = await setup(false);
  const checkout = await api(
    world.seller.admin,
    "POST",
    `/v1/plans/${world.plan.id}/checkouts`,
    {},
  );
  expect(checkout.body.error.code).toBe("paddle_checkout_setup");
  expect(world.paddle.transactions.size).toBe(0);
});

it("rule-05 and rule-07: fulfills payment once and settles independent Paddle refunds on the right period", async () => {
  const world = await setup();
  const { checkout, transaction } = await open(world);
  await env.DB.prepare("UPDATE plans SET interval = 'month', interval_count = 3 WHERE id = ?")
    .bind(world.plan.id)
    .run();
  expect(transaction.items).toMatchObject([
    {
      quantity: 1,
      price: {
        tax_mode: "external",
        unit_price: { amount: "4900", currency_code: "USD" },
        billing_cycle: { interval: "year", frequency: 1 },
        trial_period: null,
      },
    },
  ]);
  expect(transaction.custom_data).toEqual({ ownkey_checkout_id: checkout.id });
  const sub = subscription(world, transaction.items);
  const initial = paid(world, { ...transaction, origin: "api" }, sub.id);
  const first = event("transaction.completed", initial);
  expect((await send(world.connection, first, { tamper: true })).status).toBe(401);
  expect((await send(world.connection, first, { offset: -30 })).status).toBe(401);
  expect(
    (await api(null, "POST", `/webhooks/paddle-billing/${world.connection}`, first)).status,
  ).toBe(401);
  expect((await send(world.connection, { ...first, data: {} })).status).toBe(400);
  const credit = event("transaction.completed", {
    origin: "subscription_update",
    details: { totals: { total: "-1500" } },
  });
  expect((await send(world.connection, credit)).status).toBe(200);
  expect(
    await env.DB.prepare(
      "SELECT id FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
    )
      .bind(world.connection, credit.event_id)
      .first(),
  ).toBeNull();
  expect((await send(world.connection, event("transaction.paid", initial))).status).toBe(200);
  await apply(world.connection, event("subscription.created", sub));
  const later = paid(
    world,
    { ...transaction, id: fixtureId("txn"), origin: "subscription_recurring" },
    sub.id,
    firstEnd,
  );
  const renewalEvent = await queued(
    world.connection,
    event("transaction.completed", later, firstEnd),
  );
  await consumeEvents([renewalEvent.id]);
  expect(
    await env.DB.prepare("SELECT status FROM provider_events WHERE id = ?")
      .bind(renewalEvent.id)
      .first("status"),
  ).toBe("pending");
  const saved = await apply(world.connection, first);
  expect(saved).not.toContain("discard-this-field");
  expect((await send(world.connection, first)).body.duplicate).toBe(true);
  await apply(world.connection, event("transaction.completed", initial));
  await consumeEvents([renewalEvent.id]);
  const license = await env.DB.prepare(
    "SELECT l.id, l.paid_until, l.locked_renewal_amount, p.amount, p.tax_amount, p.fee_amount, p.id AS payment, p.customer_id FROM licenses l JOIN payments p ON p.license_id = l.id WHERE p.checkout_id = ?",
  )
    .bind(checkout.id)
    .first<{ id: string; payment: string; customer_id: string }>();
  expect(license).toMatchObject({
    paid_until: "2028-03-15T12:00:00.000Z",
    locked_renewal_amount: 4900,
    amount: 4900,
    tax_amount: 980,
    fee_amount: 300,
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM emails WHERE license_id = ? AND template = 'license_issued'",
    )
      .bind(license?.id)
      .first("n"),
  ).toBe(1);
  const session = await api(
    world.seller.admin,
    "POST",
    `/v1/customers/${license?.customer_id}/sessions`,
  );
  expect(session.status, session.text).toBe(200);
  expect(
    (await api(session.body.token, "POST", `/v1/account/licenses/${license?.id}/manage`)).body,
  ).toEqual({ url: portal });
  expect(
    (await api(session.body.token, "POST", `/v1/account/payments/${license?.payment}/receipt-link`))
      .body,
  ).toEqual({ url: receipt });
  const regionalReceipt =
    "https://s3.us-east-1.amazonaws.com/paddle-sandbox-invoice-service-pdfs/invoices/fixture.pdf?X-Amz-Signature=fixture-only";
  world.paddle.settings.receipt = regionalReceipt;
  expect(
    (await api(session.body.token, "POST", `/v1/account/payments/${license?.payment}/receipt-link`))
      .body,
  ).toEqual({ url: regionalReceipt });
  for (const url of [
    "https://other.example.test/invoices/fixture.pdf",
    "https://s3.us-east-1.amazonaws.com/paddle-production-invoice-service-pdfs/invoices/fixture.pdf",
    "https://s3.us-east-1.amazonaws.com/paddle-sandbox-invoice-service-pdfs/fixture.pdf",
  ]) {
    world.paddle.settings.receipt = url;
    const response = await api(
      session.body.token,
      "POST",
      `/v1/account/payments/${license?.payment}/receipt-link`,
    );
    expect(response.status).toBe(502);
  }
  const half = refund(later, 2450);
  await apply(
    world.connection,
    event("adjustment.created", { ...half, status: "pending_approval" }),
  );
  await apply(world.connection, event("adjustment.updated", half));
  await apply(world.connection, event("adjustment.updated", half));
  expect(
    await env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?")
      .bind(license?.id)
      .first("paid_until"),
  ).toBe("2028-03-15T12:00:00.000Z");
  await apply(world.connection, event("adjustment.updated", refund(later, 2450)));
  expect(
    await env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?")
      .bind(license?.id)
      .first("paid_until"),
  ).toBe(firstEnd);
  const rows = await env.DB.prepare(
    "SELECT amount, tax_amount FROM refunds WHERE connection_id = ? ORDER BY id",
  )
    .bind(world.connection)
    .all();
  expect(rows.results).toEqual([
    { amount: 2450, tax_amount: 50 },
    { amount: 2450, tax_amount: 50 },
  ]);
  await apply(world.connection, event("adjustment.updated", half));
  const cancellation = await env.DB.prepare(
    "SELECT id FROM provider_events WHERE connection_id = ? AND type = 'subscription.cancel_after_refund'",
  )
    .bind(world.connection)
    .all<{ id: string }>();
  expect(cancellation.results).toHaveLength(1);
  const oldSnapshot = structuredClone(sub);
  await consumeEvents(cancellation.results.map(({ id }) => id));
  expect(world.paddle.calls).toContainEqual({
    method: "POST",
    path: `/subscriptions/${sub.id}/cancel`,
    body: { effective_from: "immediately" },
  });
  await apply(world.connection, event("subscription.updated", oldSnapshot));
  expect(
    await env.DB.prepare("SELECT status FROM subscriptions WHERE connection_id = ?")
      .bind(world.connection)
      .first("status"),
  ).toBe("ended");
});

it("rule-08 and rule-09: reuses and safely replaces a Paddle renewal at the existing key’s locked price", async () => {
  vi.setSystemTime(new Date("2027-03-01T10:00:00.000Z"));
  const world = await setup();
  const { checkout, transaction } = await open(world);
  const previous = subscription(world, transaction.items);
  await apply(
    world.connection,
    event("transaction.completed", paid(world, { ...transaction, origin: "api" }, previous.id)),
  );
  const id = await env.DB.prepare("SELECT license_id FROM checkouts WHERE id = ?")
    .bind(checkout.id)
    .first("license_id");
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 1 WHERE connection_id = ?",
    ).bind(world.connection),
    env.DB.prepare("UPDATE plans SET price_amount = 8900, renewal_amount = 8900 WHERE id = ?").bind(
      world.plan.id,
    ),
  ]);
  const path = `/v1/licenses/${id}/renewal-checkout`;
  world.paddle.settings.discountCodes = true;
  expect((await api(world.seller.admin, "POST", path)).body.error.code).toBe(
    "paddle_checkout_setup",
  );
  world.paddle.settings.discountCodes = false;
  const both = await Promise.all([
    api(world.seller.admin, "POST", path),
    api(world.seller.admin, "POST", path),
  ]);
  const renewal = both.find(({ status }) => status === 200);
  expect(renewal?.body).toMatchObject({ kind: "renewal", amount: 4900 });
  expect((await api(world.seller.admin, "POST", path)).body.id).toBe(renewal?.body.id);
  const first = new URL(renewal?.body.url).searchParams.get("_ptxn") ?? "";
  let abandoned = world.paddle.transactions.get(first);
  expect(abandoned).toMatchObject({
    customer_id: world.paddle.customer,
    items: [{ price: { unit_price: { amount: "4900" } } }],
  });
  expect(abandoned).not.toHaveProperty("discount_id");
  abandoned.status = "canceled";
  const reopened = await api(world.seller.admin, "POST", path);
  expect(reopened.status, reopened.text).toBe(200);
  expect(reopened.body.id).not.toBe(renewal?.body.id);
  abandoned = world.paddle.transactions.get(
    new URL(reopened.body.url).searchParams.get("_ptxn") ?? "",
  );
  abandoned.status = "paid";
  expect((await api(world.seller.admin, "POST", path)).body.error?.code).toBe("checkout_pending");
  vi.setSystemTime(new Date("2027-03-03T10:00:00.000Z"));
  expect((await api(world.seller.admin, "POST", path)).body.error.code).toBe("checkout_pending");
  abandoned.status = "draft";
  const replacement = await api(world.seller.admin, "POST", path);
  expect(replacement.status, replacement.text).toBe(200);
  expect(abandoned.status).toBe("canceled");
  const nextId = new URL(replacement.body.url).searchParams.get("_ptxn") ?? "";
  const next = world.paddle.transactions.get(nextId);
  const sub = subscription(world, next.items, "2028-03-03T10:00:00.000Z");
  sub.updated_at = "2027-03-01T10:00:00.000001Z";
  await env.DB.prepare(
    "UPDATE subscriptions SET status = 'active', cancel_at_period_end = 0 WHERE external_subscription_id = ?",
  )
    .bind(previous.id)
    .run();
  await apply(
    world.connection,
    event(
      "transaction.completed",
      paid(world, { ...next, origin: "api" }, sub.id, "2027-03-03T10:00:00.000Z"),
    ),
  );
  expect(world.paddle.calls).toContainEqual({
    method: "POST",
    path: `/subscriptions/${previous.id}/cancel`,
    body: { effective_from: "next_billing_period" },
  });
  expect(world.paddle.calls).toContainEqual({
    method: "PATCH",
    path: `/subscriptions/${sub.id}`,
    body: { next_billed_at: "2028-03-15T12:00:00.000Z", proration_billing_mode: "do_not_bill" },
  });
  expect(
    await env.DB.prepare(
      "SELECT license_id, current_period_end FROM subscriptions WHERE external_subscription_id = ?",
    )
      .bind(sub.id)
      .first(),
  ).toEqual({ license_id: id, current_period_end: "2028-03-15T12:00:00.000Z" });
});

it.each(["ready", "paid"])(
  "rule-08: a plan change closes an unpaid Paddle renewal link and keeps a paid one (%s)",
  async (status) => {
    vi.setSystemTime(new Date("2027-03-01T10:00:00.000Z"));
    const world = await setup();
    const { checkout, transaction } = await open(world);
    const first = subscription(world, transaction.items);
    await apply(
      world.connection,
      event("transaction.completed", paid(world, { ...transaction, origin: "api" }, first.id)),
    );
    const license = await env.DB.prepare("SELECT license_id FROM checkouts WHERE id = ?")
      .bind(checkout.id)
      .first<string>("license_id");
    await env.DB.prepare(
      "UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 1 WHERE connection_id = ?",
    )
      .bind(world.connection)
      .run();
    const route = `/v1/licenses/${license}/renewal-checkout`;
    const old = await api(world.seller.admin, "POST", route);
    expect(old.status, old.text).toBe(200);
    const follow = async () =>
      (
        await SELF.fetch(`${origin}${new URL(old.body.share_url).pathname}`, { redirect: "manual" })
      ).headers.get("location");
    expect(await follow()).toBe(old.body.url);

    const pending = world.paddle.transactions.get(
      new URL(old.body.url).searchParams.get("_ptxn") ?? "",
    );
    pending.status = status;
    const plan = await switchPlanAtLemonSqueezy(world.seller.admin, license ?? "", {
      brand: world.brand.id,
      product: world.plan.product_id,
    });
    expect(
      await env.DB.prepare("SELECT plan_id FROM licenses WHERE id = ?")
        .bind(license)
        .first("plan_id"),
    ).toBe(plan);
    const mapped = await api(world.seller.admin, "POST", `/v1/plans/${plan}/provider-prices`, {
      connection_id: world.connection,
      kind: "new",
      amount: 9900,
      currency: "USD",
      external_product_id: world.product,
    });
    expect(mapped.status, mapped.text).toBe(200);

    if (status === "ready") {
      expect(pending.status).toBe("canceled");
      expect(await follow()).toMatch(new RegExp(`/account/[^?]+\\?license=${license}$`));
      const next = await api(world.seller.admin, "POST", route);
      expect(next.status, next.text).toBe(200);
      expect(next.body).toMatchObject({ amount: 9900, plan_id: plan, status: "open" });
      return;
    }
    expect((await api(world.seller.admin, "POST", route)).body.error.code).toBe("checkout_pending");
    const sub = subscription(world, pending.items, "2028-03-01T10:00:00.000Z");
    await apply(
      world.connection,
      event(
        "transaction.completed",
        paid(world, { ...pending, origin: "api" }, sub.id, "2027-03-01T10:00:00.000Z"),
      ),
    );
    expect(
      await env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?")
        .bind(license)
        .first("paid_until"),
    ).toBe("2028-03-15T12:00:00.000Z");
  },
);

it.each(["base", "add-on", "ambiguous"])("handles a Classic port with %s", async (variant) => {
  const world = await setup();
  const { checkout, transaction } = await open(world);
  const original = subscription(world, transaction.items);
  await apply(
    world.connection,
    event("transaction.completed", paid(world, { ...transaction, origin: "api" }, original.id)),
  );
  const keyBefore = await env.DB.prepare(
    "SELECT id, key, paid_until, locked_renewal_amount FROM licenses WHERE id = (SELECT license_id FROM checkouts WHERE id = ?)",
  )
    .bind(checkout.id)
    .first<{ id: string }>();
  expect(keyBefore?.id).toBeTruthy();
  const migratedItems = [...transaction.items];
  if (variant !== "base") {
    const addon = await api(world.seller.admin, "POST", "/v1/products", {
      brand: world.brand.id,
      slug: "support-addon",
      name: "Support add-on",
    });
    expect(addon.status, addon.text).toBe(200);
    const plan = await api(world.seller.admin, "POST", "/v1/plans", {
      product: addon.body.id,
      name: "Annual support",
      activation_limit: 1,
      interval: "year",
      price_amount: 900,
      renewal_amount: 900,
      currency: "USD",
    });
    expect(plan.status, plan.text).toBe(200);
    const product = variant === "add-on" ? fixtureId("pro") : world.product;
    const mapped = await api(
      world.seller.admin,
      "POST",
      `/v1/plans/${plan.body.id}/provider-prices`,
      {
        connection_id: world.connection,
        kind: "new",
        amount: 900,
        currency: "USD",
        external_product_id: product,
      },
    );
    expect(mapped.status, mapped.text).toBe(200);
    if (variant === "add-on") {
      expect(product).not.toBe(world.product);
      const [item] = transaction.items;
      migratedItems.push({
        ...item,
        price: {
          ...item.price,
          product_id: product,
          unit_price: { amount: "900", currency_code: "USD" },
        },
      });
    }
  }
  const otherBrand = await api(world.seller.admin, "POST", "/v1/brands", {
    slug: "billing-brand",
    name: "Billing brand",
  });
  expect(otherBrand.status, otherBrand.text).toBe(200);
  await env.DB.prepare("UPDATE connections SET brand_id = ? WHERE id = ?")
    .bind(otherBrand.body.id, world.connection)
    .run();
  const classic = newId("con");
  const predecessor = newId("sub");
  const oldReference = "12345678";
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES (?, ?, ?, 'paddle_classic', 'sandbox', 'fixture')",
    ).bind(classic, world.seller.sellerId, world.brand.id),
    env.DB.prepare(
      "DELETE FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
    ).bind(world.connection, original.id),
    env.DB.prepare(
      "INSERT INTO subscriptions (id, seller_id, connection_id, external_subscription_id, license_id, status) VALUES (?, ?, ?, ?, ?, 'canceled')",
    ).bind(predecessor, world.seller.sellerId, classic, oldReference, keyBefore?.id),
  ]);
  const unknown = {
    ...subscription(world, transaction.items),
    import_meta: { imported_from: "paddle_classic", external_id: "99999999" },
  };
  await apply(world.connection, event("subscription.imported", unknown));
  expect(
    await env.DB.prepare(
      "SELECT reason, resolved_license_id FROM match_queue WHERE connection_id = ? AND external_subscription_id = ?",
    )
      .bind(world.connection, unknown.id)
      .first(),
  ).toEqual({ reason: "no_match", resolved_license_id: null });
  const migrated = {
    ...subscription(world, migratedItems),
    import_meta: { imported_from: "paddle_classic", external_id: oldReference },
  };
  world.paddle.subscriptions.set(migrated.id, migrated);
  const renewalAt = "2027-03-15T12:00:00.000Z";
  const firstRenewal = paid(
    world,
    { ...transaction, id: fixtureId("txn"), origin: "subscription_recurring", custom_data: null },
    migrated.id,
    renewalAt,
  );
  const deferred = await queued(
    world.connection,
    event("transaction.completed", firstRenewal, renewalAt),
  );
  const unrelated = { ...firstRenewal, id: fixtureId("txn"), origin: "subscription_update" };
  world.paddle.transactions.set(unrelated.id, unrelated);
  await apply(world.connection, event("adjustment.created", refund(unrelated, 1000)));
  const adjustment = refund(firstRenewal, 1000);
  const earlyRefund = await queued(world.connection, event("adjustment.created", adjustment));
  await consumeEvents([earlyRefund.id]);
  expect(
    await env.DB.prepare("SELECT status FROM provider_events WHERE id = ?")
      .bind(earlyRefund.id)
      .first("status"),
  ).toBe("pending");
  await consumeEvents([deferred.id]);
  expect(
    await env.DB.prepare("SELECT status FROM provider_events WHERE id = ?")
      .bind(deferred.id)
      .first("status"),
  ).toBe("pending");
  await apply(world.connection, event("subscription.imported", migrated));
  await apply(world.connection, event("subscription.imported", migrated));
  const link = await env.DB.prepare(
    "SELECT license_id, migrated_from_id FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
  )
    .bind(world.connection, migrated.id)
    .first();
  if (variant === "ambiguous") {
    expect(link).toEqual({ license_id: null, migrated_from_id: null });
    const match = await env.DB.prepare(
      "SELECT reason FROM match_queue WHERE connection_id = ? AND external_subscription_id = ? AND resolved_at IS NULL",
    )
      .bind(world.connection, migrated.id)
      .first("reason");
    expect(match).toBe("subscription_conflict");
    return;
  }
  expect(link).toEqual({ license_id: keyBefore?.id, migrated_from_id: predecessor });
  const license = () =>
    env.DB.prepare("SELECT id, key, paid_until, locked_renewal_amount FROM licenses WHERE id = ?")
      .bind(keyBefore?.id)
      .first();
  expect(await license()).toEqual(keyBefore);
  await consumeEvents([deferred.id]);
  expect(await license()).toEqual({ ...keyBefore, paid_until: "2028-03-15T12:00:00.000Z" });
  await consumeEvents([earlyRefund.id]);
  expect(
    await env.DB.prepare(
      "SELECT amount FROM refunds WHERE connection_id = ? AND external_refund_id = ?",
    )
      .bind(world.connection, adjustment.id)
      .first("amount"),
  ).toBe(1000);
});

it.each(["another brand's mapped product", "an unmapped product"])(
  "queues a Classic import arriving on another brand's Billing connection with %s",
  async (mapping) => {
    const world = await setup();
    const { checkout, transaction } = await open(world);
    const original = subscription(world, transaction.items);
    await apply(
      world.connection,
      event("transaction.completed", paid(world, { ...transaction, origin: "api" }, original.id)),
    );
    const license = await env.DB.prepare("SELECT license_id FROM checkouts WHERE id = ?")
      .bind(checkout.id)
      .first<string>("license_id");
    const other = await seedCatalog(world.seller, "-other");
    const classic = newId("con");
    const oldReference = "12345678";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES (?, ?, ?, 'paddle_classic', 'sandbox', 'fixture')",
      ).bind(classic, world.seller.sellerId, other.brand.id),
      env.DB.prepare(
        "UPDATE subscriptions SET status = 'ended' WHERE connection_id = ? AND external_subscription_id = ?",
      ).bind(world.connection, original.id),
      env.DB.prepare(
        "INSERT INTO subscriptions (id, seller_id, connection_id, external_subscription_id, license_id, status) VALUES (?, ?, ?, ?, ?, 'canceled')",
      ).bind(newId("sub"), world.seller.sellerId, classic, oldReference, license),
    ]);
    const account = fixtureId("slr");
    const product = fixtureId("pro");
    const paddle = fakePaddle(account, product);
    const target = await api(world.seller.admin, "POST", "/v1/connections", {
      ...world.input,
      brand: other.brand.id,
      store_id: account,
    });
    expect(target.status, target.text).toBe(200);
    const connection = target.body.id as string;
    if (mapping === "another brand's mapped product") {
      const saved = await api(
        world.seller.admin,
        "POST",
        `/v1/plans/${other.plan.id}/provider-prices`,
        {
          connection_id: connection,
          kind: "new",
          amount: 4900,
          currency: "USD",
          external_product_id: product,
        },
      );
      expect(saved.status, saved.text).toBe(200);
    }
    const [item] = transaction.items;
    const migrated = {
      ...subscription(world, [{ ...item, price: { ...item.price, product_id: product } }]),
      customer_id: paddle.customer,
      import_meta: { imported_from: "paddle_classic", external_id: oldReference },
    };
    await apply(connection, event("subscription.imported", migrated));
    await apply(connection, event("subscription.imported", migrated));
    expect(
      await env.DB.prepare(
        "SELECT license_id, migrated_from_id, status FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
      )
        .bind(connection, migrated.id)
        .first(),
    ).toEqual({ license_id: null, migrated_from_id: null, status: "active" });
    expect(
      (
        await env.DB.prepare(
          "SELECT reason, candidates, resolved_at FROM match_queue WHERE connection_id = ? AND external_subscription_id = ?",
        )
          .bind(connection, migrated.id)
          .all()
      ).results,
    ).toEqual([
      { reason: "subscription_conflict", candidates: JSON.stringify([license]), resolved_at: null },
    ]);
    const held = await api(world.seller.admin, "POST", `/v1/licenses/${license}/renewal-checkout`);
    expect(held.body.error.code).toBe("not_renewable");
  },
);

it("rule-05: a Paddle chargeback delivered before a one-time purchase waits for its payment and disables only that key", async () => {
  const world = await setup();
  await env.DB.prepare("UPDATE plans SET interval = NULL, renewal_amount = NULL WHERE id = ?")
    .bind(world.plan.id)
    .run();
  const { checkout, transaction } = await open(world);
  expect(transaction.items[0].price.billing_cycle).toBeNull();
  const completed = paid(world, { ...transaction, origin: "api" }, null);
  const adjustment = refund(completed, 4900, { action: "chargeback" });
  const before = await queued(world.connection, event("adjustment.created", adjustment));
  await consumeEvents([before.id]);
  expect(
    await env.DB.prepare("SELECT status FROM provider_events WHERE id = ?")
      .bind(before.id)
      .first("status"),
  ).toBe("pending");
  await apply(world.connection, event("transaction.completed", completed));
  await consumeEvents([before.id]);
  await apply(world.connection, event("adjustment.updated", adjustment));
  expect(
    await env.DB.prepare(`SELECT l.locked_renewal_amount, l.disabled_reason, r.kind, r.amount, lp.voided_at
    FROM checkouts c JOIN licenses l ON l.id = c.license_id JOIN payments p ON p.license_id = l.id
    JOIN refunds r ON r.payment_id = p.id JOIN license_periods lp ON lp.payment_id = p.id WHERE c.id = ?`)
      .bind(checkout.id)
      .first(),
  ).toEqual({
    locked_renewal_amount: null,
    disabled_reason: "chargeback",
    kind: "chargeback",
    amount: 4900,
    voided_at: adjustment.updated_at,
  });
});

it("holds Renew during an ambiguous Classic migration and links the Paddle buyer on manual resolution", async () => {
  vi.setSystemTime(new Date("2027-03-01T10:00:00.000Z"));
  const world = await setup();
  const { checkout, transaction } = await open(world);
  const initial = subscription(world, transaction.items);
  await apply(
    world.connection,
    event("transaction.completed", paid(world, { ...transaction, origin: "api" }, initial.id)),
  );
  const license = await env.DB.prepare("SELECT license_id FROM checkouts WHERE id = ?")
    .bind(checkout.id)
    .first<string>("license_id");
  const oldReference = "12345678";
  await env.DB.prepare(
    "UPDATE subscriptions SET status = 'ended' WHERE external_subscription_id = ?",
  )
    .bind(initial.id)
    .run();
  for (const id of [newId("con"), newId("con")]) {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES (?, ?, ?, 'paddle_classic', 'sandbox', 'fixture')",
      ).bind(id, world.seller.sellerId, world.brand.id),
      env.DB.prepare(
        "INSERT INTO subscriptions (id, seller_id, connection_id, external_subscription_id, license_id, status) VALUES (?, ?, ?, ?, ?, 'canceled')",
      ).bind(newId("sub"), world.seller.sellerId, id, oldReference, license),
    ]);
  }
  const migrated = {
    ...subscription(world, transaction.items),
    customer_id: fixtureId("ctm"),
    import_meta: { imported_from: "paddle_classic", external_id: oldReference },
  };
  world.paddle.subscriptions.set(migrated.id, migrated);
  await apply(world.connection, event("subscription.imported", migrated));
  const held = await api(world.seller.admin, "POST", `/v1/licenses/${license}/renewal-checkout`);
  expect(held.body.error.code).toBe("not_renewable");
  const match = await env.DB.prepare(
    "SELECT id, reason FROM match_queue WHERE connection_id = ? AND external_subscription_id = ?",
  )
    .bind(world.connection, migrated.id)
    .first<{ id: string; reason: string }>();
  expect(match?.reason).toBe("several_matches");
  const resolved = await api(world.seller.admin, "POST", `/v1/match-queue/${match?.id}/resolve`, {
    license,
  });
  expect(resolved.status, resolved.text).toBe(200);
  const linked = await env.DB.prepare(`SELECT ca.customer_id = l.customer_id AS matches
    FROM customer_accounts ca JOIN subscriptions s ON s.connection_id = ca.connection_id
    JOIN licenses l ON l.id = s.license_id WHERE s.external_subscription_id = ? AND ca.external_customer_id = ?`)
    .bind(migrated.id, migrated.customer_id)
    .first("matches");
  expect(linked).toBe(1);
});

it("attaches a payment without overwriting a newer Paddle snapshot delivered before it", async () => {
  const world = await setup();
  const { checkout, transaction } = await open(world);
  const sub = subscription(world, transaction.items);
  await apply(
    world.connection,
    event("subscription.canceled", {
      ...sub,
      status: "canceled",
      custom_data: { ownkey_checkout_id: checkout.id },
      updated_at: "2026-03-15T12:00:00.000001Z",
    }),
  );
  await apply(
    world.connection,
    event("transaction.completed", paid(world, { ...transaction, origin: "api" }, sub.id)),
  );
  const result = await env.DB.prepare(`SELECT s.status, s.license_id = c.license_id AS linked
    FROM subscriptions s JOIN checkouts c ON c.connection_id = s.connection_id
    WHERE c.id = ? AND s.external_subscription_id = ?`)
    .bind(checkout.id, sub.id)
    .first();
  expect(result).toEqual({ status: "ended", linked: 1 });
});

it("creates a cancellation notice only for the subscription in the Paddle event", async () => {
  const active = async () => {
    const world = await setup();
    const { checkout, transaction } = await open(world);
    const sub = {
      ...subscription(world, transaction.items),
      custom_data: { ownkey_checkout_id: checkout.id },
    };
    const userId = newId("usr");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(
        userId,
        `${userId}@example.test`,
      ),
      env.DB.prepare(
        "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
      ).bind(newId("sus"), world.seller.sellerId, userId),
    ]);
    await apply(world.connection, event("subscription.created", sub));
    return { connection: world.connection, sub, userId };
  };
  const other = await active();
  const own = await active();
  await apply(
    own.connection,
    event("subscription.canceled", {
      ...own.sub,
      status: "canceled",
      updated_at: "2026-04-15T12:00:00.000Z",
    }),
  );
  const { results } = await env.DB.prepare(
    `SELECT n.user_id, n.kind, s.external_subscription_id AS subscription
     FROM notifications n JOIN subscriptions s ON s.id = n.subject_id
     WHERE n.user_id IN (?, ?)`,
  )
    .bind(other.userId, own.userId)
    .all();
  expect(results).toEqual([
    { user_id: own.userId, kind: "subscription_canceled", subscription: own.sub.id },
  ]);
});
