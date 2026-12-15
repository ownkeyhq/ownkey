import { env } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { afterEach, expect, it, vi } from "vitest";
import { api, type Json, seedSeller } from "./helpers";
import {
  consume,
  invoice,
  subscription as lemonSubscription,
  licenseKey,
  post,
  seedWorld,
  sign,
  variants,
  webhookBody,
} from "./lemonsqueezy";

const migratedAt = "2026-04-04T00:00:00.000Z";
const prepaid = "2027-01-31T10:00:00.000Z";
const stripeSecret = "whsec_OwnkeyFixtureSigningOnly";

async function setup() {
  const { seller, product, personal, agency, connection: lemon } = await seedWorld();
  const old = await env.DB.prepare(
    "SELECT brand_id, external_store_id FROM connections WHERE id = ?",
  )
    .bind(lemon)
    .first<{ brand_id: string; external_store_id: string }>();
  if (!old) throw new Error("Missing Lemon connection fixture");
  const account = `acct_${newId("con").slice(4)}`;
  const license = newId("lic");
  const source = newId("sub");
  const customer = newId("cus");
  const activation = newId("act");
  const subscription = "sub_fixtureMigrated";
  const stripeCustomer = "cus_fixtureMigrated";
  const stripe = {
    id: subscription,
    livemode: true,
    customer: stripeCustomer,
    status: "active",
    cancel_at_period_end: false,
    items: {
      has_more: false,
      data: [
        {
          current_period_end: Date.parse(prepaid) / 1000,
          price: {
            id: "price_toolkit",
            product: "prod_fixture",
            currency: "usd",
            unit_amount: 3900,
            recurring: { interval: "year", interval_count: 1 },
          },
        },
      ],
    },
  };
  let apiAccount = account;
  const calls: string[] = [];
  const allocation = new Map<string, string>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    expect(url.hostname).toBe("api.stripe.com");
    calls.push(`${method} ${url.pathname}`);
    if (method === "GET" && url.pathname === "/v1/account")
      return Response.json({ id: apiAccount });
    if (method === "GET" && url.pathname.startsWith("/v1/subscriptions/"))
      return Response.json({ ...stripe, id: url.pathname.split("/").at(-1) });
    if (method === "GET" && url.pathname === "/v1/invoice_payments") {
      const invoice = allocation.get(url.searchParams.get("payment[payment_intent]") ?? "");
      return Response.json({
        data: invoice ? [{ id: "inpay_fixture", invoice, amount_paid: 3900 }] : [],
      });
    }
    if (method === "GET" && url.pathname === "/v1/checkout/sessions")
      return Response.json({ data: [] });
    if (method === "GET" && url.pathname.startsWith("/v1/invoices/")) {
      return Response.json({ parent: { subscription_details: { subscription } } });
    }
    throw new Error(`Unexpected fixture request ${method} ${url.pathname}`);
  });
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  const target = await api(seller.admin, "POST", "/v1/connections", {
    brand: old.brand_id,
    provider: "stripe",
    mode: "live",
    stripe_mode: "managed_payments",
    api_key: "rk_live_OwnkeyFixtureRestrictedKey",
    store_id: account,
    webhook_secret: stripeSecret,
  });
  expect(target.status, target.text).toBe(200);
  const connection = target.body.id as string;
  const mapping = await api(seller.admin, "POST", `/v1/plans/${personal.id}/provider-prices`, {
    connection_id: connection,
    kind: "new",
    amount: 4900,
    currency: "USD",
    external_product_id: "prod_fixture",
    external_price_id: "price_new",
  });
  expect(mapping.status, mapping.text).toBe(200);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES (?, ?, 'buyer@example.test')",
    ).bind(customer, seller.sellerId),
    env.DB.prepare(
      "INSERT INTO customer_accounts (id, seller_id, connection_id, external_customer_id, customer_id) VALUES (?, ?, ?, '77', ?)",
    ).bind(newId("cac"), seller.sellerId, lemon, customer),
    env.DB.prepare(`INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id,
      customer_id, paid_until, activation_limit, external_limit, locked_renewal_amount,
      locked_renewal_currency, source, external_license_id, external_order_id)
      VALUES (?, ?, 'LZB-FIXTURE', 'LZB-FIXTURE', ?, ?, ?, ?, 1, 1, 3900, 'USD', 'lemonsqueezy', '92', '82')`).bind(
      license,
      seller.sellerId,
      product.id,
      personal.id,
      customer,
      prepaid,
    ),
    env.DB.prepare(`INSERT INTO payments (id, seller_id, license_id, connection_id, external_payment_id,
      external_order_id, kind, amount, currency, paid_at, imported_at)
      VALUES (?, ?, ?, ?, '82', '82', 'new', 3900, 'USD', '2026-01-31T10:00:00.000Z', '2026-03-01T00:00:00.000Z')`).bind(
      newId("pay"),
      seller.sellerId,
      license,
      lemon,
    ),
    env.DB.prepare(`INSERT INTO license_periods (id, seller_id, license_id, payment_id, starts_at, ends_at, created_at)
      SELECT ?, seller_id, license_id, id, paid_at, ?, imported_at FROM payments WHERE connection_id = ? AND external_payment_id = '82'`).bind(
      `per_${license.slice(4)}`,
      prepaid,
      lemon,
    ),
    env.DB.prepare(`INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id,
      status, external_order_id, current_period_end, provider_updated_at) VALUES (?, ?, ?, ?, '72', 'active',
      '82', ?, '2026-02-01T00:00:00.000Z')`).bind(source, seller.sellerId, license, lemon, prepaid),
    env.DB.prepare(`INSERT INTO activations (id, seller_id, license_id, product_id, kind, instance_id, site_url, site_url_normalized, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, 'production', 'legacy-instance', 'https://fixture.example', 'https://fixture.example', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`).bind(
      activation,
      seller.sellerId,
      license,
      product.id,
    ),
  ]);
  const body = {
    meta: {
      event_name: "subscription_migrated",
      migration: {
        stripe_account_id: account,
        stripe_subscription_id: subscription,
        stripe_customer_id: stripeCustomer,
        migrated_at: migratedAt,
      },
    },
    data: {
      id: "72",
      type: "subscriptions",
      attributes: {
        store_id: Number(old.external_store_id),
        customer_id: 77,
        order_id: 82,
        product_id: 500,
        variant_id: variants.personal,
        status: "expired",
        test_mode: false,
      },
    },
  };
  return {
    seller,
    lemon,
    connection,
    body,
    stripe,
    source,
    license,
    customer,
    activation,
    product: product.id as string,
    account,
    brand: old.brand_id,
    agency: agency.id as string,
    calls,
    allocation,
    setAccount: (id: string) => {
      apiAccount = id;
    },
  };
}

async function apply(connection: string, raw: string) {
  expect((await post(connection, raw)).status).toBe(200);
  const select = env.DB.prepare(
    "SELECT id, status, error FROM provider_events WHERE connection_id = ? ORDER BY rowid DESC LIMIT 1",
  ).bind(connection);
  const event = await select.first<{ id: string }>();
  if (!event) throw new Error("Missing recorded event");
  await consume([event.id]);
  return env.DB.prepare("SELECT id, status, error FROM provider_events WHERE id = ?")
    .bind(event.id)
    .first<{ id: string; status: string; error: string | null }>();
}

function subscriptionOf(connection: string) {
  return env.DB.prepare(
    "SELECT * FROM subscriptions WHERE connection_id = ? ORDER BY rowid LIMIT 1",
  )
    .bind(connection)
    .first<Json>();
}

afterEach(() => vi.restoreAllMocks());

it("links a signed Lemon migration without changing the imported key or contacting Stripe to write", async () => {
  const f = await setup();
  const before = await env.DB.prepare("SELECT * FROM licenses WHERE id = ?")
    .bind(f.license)
    .first();
  const raw = JSON.stringify(f.body);
  expect((await post(f.lemon, raw, "0".repeat(64))).status).toBe(401);
  expect(await subscriptionOf(f.connection)).toBeNull();
  const event = await apply(f.lemon, raw);
  expect(event?.status, event?.error ?? undefined).toBe("processed");
  expect(await subscriptionOf(f.connection)).toMatchObject({
    license_id: f.license,
    migrated_from_id: f.source,
    external_subscription_id: "sub_fixtureMigrated",
    status: "active",
    amount: 3900,
  });
  expect(
    await env.DB.prepare("SELECT * FROM licenses WHERE id = ?").bind(f.license).first(),
  ).toEqual(before);
  expect(
    await env.DB.prepare("SELECT instance_id FROM activations WHERE id = ?")
      .bind(f.activation)
      .first(),
  ).toEqual({ instance_id: "legacy-instance" });
  const validation = await api(null, "POST", `/v1/products/${f.product}/licenses/validate`, {
    key: "LZB-FIXTURE",
    instance_id: "legacy-instance",
  });
  expect(validation.body).toMatchObject({
    valid: true,
    activation: { instance_id: "legacy-instance" },
  });
  expect(f.calls.every((call) => call.startsWith("GET "))).toBe(true);
});

type Fixture = Awaited<ReturnType<typeof setup>>;

async function stripeEvent(f: Fixture, type: string, object: unknown, date = prepaid) {
  const id = `evt_${newId("evt").slice(4)}`;
  const raw = JSON.stringify({
    id,
    type,
    created: Date.parse(date) / 1000,
    livemode: true,
    api_version: "2026-11-18.endive",
    data: { object },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const mac = await sign(stripeSecret, `${timestamp}.${raw}`);
  const result = await api(null, "POST", `/webhooks/stripe/${f.connection}`, raw, {
    "Stripe-Signature": `t=${timestamp},v1=${mac}`,
  });
  expect(result.status, result.text).toBe(200);
  const event = await env.DB.prepare(
    "SELECT id FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
  )
    .bind(f.connection, id)
    .first<{ id: string }>();
  if (!event) throw new Error("Missing recorded Stripe event");
  await consume([event.id]);
  return event.id;
}

async function replay(f: Fixture, id: string) {
  const res = await api(f.seller.admin, "POST", `/v1/provider-events/${id}/replay`);
  expect(res.status, res.text).toBe(200);
  await consume([id]);
}

const stripeInvoice = (f: Fixture, id: string, reason: string, at: string) => ({
  id,
  status: "paid",
  billing_reason: reason,
  customer: f.stripe.customer,
  customer_email: "ignored-for-linking@example.test",
  currency: "usd",
  total: 3900,
  subtotal: 3900,
  status_transitions: { paid_at: Date.parse(at) / 1000 },
  parent: { subscription_details: { subscription: f.stripe.id } },
});

async function paymentsOf(f: Fixture) {
  return (
    await env.DB.prepare(
      "SELECT external_payment_id, kind FROM payments WHERE license_id = ? ORDER BY paid_at",
    )
      .bind(f.license)
      .all()
  ).results;
}

function paidThrough(f: Fixture) {
  return env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?")
    .bind(f.license)
    .first<{ paid_until: string }>("paid_until");
}

it("replays an early Stripe renewal and refund against the migrated key exactly once", async () => {
  const f = await setup();
  const paid = stripeInvoice(f, "in_firstRenewal", "subscription_cycle", prepaid);
  const refundAt = "2027-02-01T10:00:00.000Z";
  const refund = {
    id: "ch_migratedRenewal",
    payment_intent: "pi_migratedRenewal",
    currency: "usd",
    amount: 3900,
    amount_refunded: 3900,
  };
  f.allocation.set(refund.payment_intent, paid.id);
  const refunded = await stripeEvent(f, "charge.refunded", refund, refundAt);
  const renewed = await stripeEvent(f, "invoice.paid", paid);
  expect(await paidThrough(f)).toBe(prepaid);
  expect(await paymentsOf(f)).toEqual([{ external_payment_id: "82", kind: "new" }]);

  const raw = JSON.stringify(f.body);
  expect((await apply(f.lemon, raw))?.status).toBe("processed");
  expect(await paidThrough(f)).toBe(prepaid);
  expect((await post(f.lemon, raw)).body).toEqual({ received: true, duplicate: true });
  const initial = stripeInvoice(f, "in_openingInvoice", "subscription_create", migratedAt);
  const before = stripeInvoice(
    f,
    "in_oldInvoice",
    "subscription_cycle",
    "2026-03-20T00:00:00.000Z",
  );
  await stripeEvent(f, "invoice.paid", initial, migratedAt);
  await stripeEvent(f, "invoice.paid", before, "2026-03-20T00:00:00.000Z");
  await replay(f, refunded);
  expect(
    await env.DB.prepare("SELECT status FROM provider_events WHERE id = ?").bind(refunded).first(),
  ).toEqual({ status: "pending" });

  await replay(f, renewed);
  await replay(f, renewed);
  expect(await paidThrough(f)).toBe("2028-01-31T10:00:00.000Z");
  expect(await paymentsOf(f)).toEqual([
    { external_payment_id: "82", kind: "new" },
    { external_payment_id: paid.id, kind: "renewal" },
  ]);
  await replay(f, refunded);
  await replay(f, refunded);

  expect(await paidThrough(f)).toBe(prepaid);
  expect(
    (
      await env.DB.prepare(
        `SELECT p.external_payment_id, p.license_id, r.amount, per.voided_at FROM refunds r
      JOIN payments p ON p.id = r.payment_id JOIN license_periods per ON per.payment_id = p.id
      WHERE r.connection_id = ?`,
      )
        .bind(f.connection)
        .all()
    ).results,
  ).toEqual([
    { external_payment_id: paid.id, license_id: f.license, amount: 3900, voided_at: refundAt },
  ]);
  expect(
    (
      await env.DB.prepare(
        "SELECT type FROM provider_events WHERE connection_id = ? AND type = 'subscription.cancel_after_refund'",
      )
        .bind(f.connection)
        .all()
    ).results,
  ).toEqual([{ type: "subscription.cancel_after_refund" }]);
  expect(
    (
      await env.DB.prepare(
        "SELECT template FROM emails WHERE license_id = ? AND template = 'license_issued'",
      )
        .bind(f.license)
        .all()
    ).results,
  ).toEqual([]);
});

it("keeps Stripe in charge after late Lemon callbacks and applies a refund to the original Lemon payment", async () => {
  const f = await setup();
  expect((await apply(f.lemon, JSON.stringify(f.body)))?.status).toBe("processed");
  const stale = "2026-04-15T00:00:00.000Z";
  const before = await env.DB.prepare("SELECT * FROM licenses WHERE id = ?")
    .bind(f.license)
    .first();
  const snapshots = [
    webhookBody("subscription_plan_changed", "subscriptions", "72", {
      ...lemonSubscription("72", { order: 82, updatedAt: stale, status: "active" }),
      variant_id: variants.agency,
    }),
    webhookBody(
      "subscription_expired",
      "subscriptions",
      "72",
      lemonSubscription("72", { order: 82, updatedAt: stale, status: "expired" }),
    ),
    webhookBody(
      "license_key_updated",
      "license-keys",
      "92",
      licenseKey({ key: "LZB-FIXTURE", order: 82, limit: 42, status: "disabled", disabled: true }),
    ),
    webhookBody(
      "subscription_payment_failed",
      "subscription-invoices",
      "22",
      invoice({ subscription: 72, createdAt: stale, status: "pending" }),
    ),
    webhookBody(
      "subscription_payment_success",
      "subscription-invoices",
      "22",
      invoice({ subscription: 72, createdAt: stale }),
    ),
  ];
  for (const raw of snapshots) {
    const event = await apply(f.lemon, raw);
    expect(event?.status, event?.error ?? undefined).toBe("processed");
  }
  expect(await subscriptionOf(f.lemon)).toMatchObject({
    status: "ended",
    provider_updated_at: migratedAt,
  });
  expect(
    await env.DB.prepare("SELECT * FROM licenses WHERE id = ?").bind(f.license).first(),
  ).toEqual(before);
  expect(await paymentsOf(f)).toEqual([{ external_payment_id: "82", kind: "new" }]);

  const historicalRefund = webhookBody(
    "subscription_payment_refunded",
    "subscription-invoices",
    "21",
    invoice({
      subscription: 72,
      reason: "initial",
      total: 3900,
      tax: 0,
      refunded: 3900,
      createdAt: "2026-01-31T10:00:00.000Z",
    }),
  );
  expect((await apply(f.lemon, historicalRefund))?.status).toBe("processed");
  const cancellation = await env.DB.prepare(
    "SELECT id FROM provider_events WHERE connection_id = ? AND type = 'subscription.cancel_after_refund'",
  )
    .bind(f.lemon)
    .first<{ id: string }>();
  expect(cancellation).toBeTruthy();
  if (cancellation) await consume([cancellation.id]);
  expect(
    (await env.DB.prepare("SELECT amount FROM refunds WHERE connection_id = ?").bind(f.lemon).all())
      .results,
  ).toEqual([{ amount: 3900 }]);
  expect(await subscriptionOf(f.connection)).toMatchObject({ status: "active" });
  expect(f.calls.every((call) => call.startsWith("GET "))).toBe(true);
});

it("ignores the simulated migration when the Stripe identifiers are null", async () => {
  const f = await setup();
  f.calls.length = 0;
  const raw = JSON.stringify({
    ...f.body,
    meta: {
      event_name: f.body.meta.event_name,
      test_mode: true,
      migration: {
        stripe_subscription_id: null,
        stripe_account_id: null,
        stripe_customer_id: null,
        migrated_at: null,
      },
    },
  });
  expect((await apply(f.lemon, raw))?.status).toBe("processed");
  expect(await subscriptionOf(f.connection)).toBeNull();
  expect(await subscriptionOf(f.lemon)).toMatchObject({ status: "active" });
  expect(f.calls).toEqual([]);
});

it.each([
  "signed store",
  "signed customer",
  "signed variant",
  "other seller",
  "other brand",
  "sandbox connection",
  "Stripe account",
  "Stripe mode",
  "Stripe customer",
  "existing customer link",
  "ambiguous product",
  "wrong exact price",
  "competing subscription",
  "occupied target",
  "open checkout",
] as const)(
  "refuses a migration with %s and leaves the Lemon subscription in place",
  async (conflict) => {
    const f = await setup();
    switch (conflict) {
      case "signed store":
        f.body.data.attributes.store_id += 1;
        break;
      case "signed customer":
        f.body.data.attributes.customer_id += 1;
        break;
      case "signed variant":
        f.body.data.attributes.variant_id = variants.agency;
        break;
      case "other seller":
        await env.DB.prepare("UPDATE connections SET seller_id = ? WHERE id = ?")
          .bind((await seedSeller()).sellerId, f.connection)
          .run();
        break;
      case "other brand": {
        const brand = await api(f.seller.admin, "POST", "/v1/brands", {
          slug: "other",
          name: "Other",
        });
        expect(brand.status).toBe(200);
        await env.DB.prepare("UPDATE connections SET brand_id = ? WHERE id = ?")
          .bind(brand.body.id, f.connection)
          .run();
        break;
      }
      case "sandbox connection":
        await env.DB.prepare("UPDATE connections SET mode = 'sandbox' WHERE id = ?")
          .bind(f.connection)
          .run();
        break;
      case "Stripe account":
        f.setAccount("acct_other");
        break;
      case "Stripe mode":
        f.stripe.livemode = false;
        break;
      case "Stripe customer":
        f.stripe.customer = "cus_another";
        break;
      case "existing customer link": {
        const other = newId("cus");
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO customers (id, seller_id, email) VALUES (?, ?, 'other@example.test')",
          ).bind(other, f.seller.sellerId),
          env.DB.prepare(`INSERT INTO customer_accounts (id, seller_id, connection_id, external_customer_id, customer_id)
          VALUES (?, ?, ?, ?, ?)`).bind(
            newId("cac"),
            f.seller.sellerId,
            f.connection,
            f.stripe.customer,
            other,
          ),
        ]);
        break;
      }
      case "ambiguous product":
      case "wrong exact price": {
        const mapping = await api(f.seller.admin, "POST", `/v1/plans/${f.agency}/provider-prices`, {
          connection_id: f.connection,
          kind: "new",
          amount: 9900,
          currency: "USD",
          external_product_id: "prod_fixture",
          external_price_id: conflict === "ambiguous product" ? "price_agency" : "price_toolkit",
        });
        expect(mapping.status, mapping.text).toBe(200);
        break;
      }
      case "competing subscription":
      case "occupied target":
        await env.DB.prepare(`INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
        VALUES (?, ?, ?, ?, ?, 'active')`)
          .bind(
            newId("sub"),
            f.seller.sellerId,
            f.license,
            f.connection,
            conflict === "occupied target" ? f.stripe.id : "sub_competing",
          )
          .run();
        break;
      case "open checkout":
        await env.DB.prepare(`INSERT INTO checkouts (id, seller_id, brand_id, connection_id, license_id, plan_id, kind, amount, currency)
        SELECT ?, seller_id, ?, ?, id, plan_id, 'renewal', 3900, 'USD' FROM licenses WHERE id = ?`)
          .bind(newId("chk"), f.brand, f.connection, f.license)
          .run();
        break;
    }
    const before = await subscriptionOf(f.connection);
    const event = await apply(f.lemon, JSON.stringify(f.body));
    expect(event?.status, event?.error ?? undefined).toBe("failed");
    expect(await subscriptionOf(f.connection)).toEqual(before);
    expect(await subscriptionOf(f.lemon)).toMatchObject({ status: "active" });
    expect(await paidThrough(f)).toBe(prepaid);
  },
);

it("applies a Lemon redelivery after fixing the Stripe connection and rejects a conflicting successor", async () => {
  const f = await setup();
  const raw = JSON.stringify(f.body);
  f.setAccount("acct_other");
  const failed = await apply(f.lemon, raw);
  expect(failed?.status).toBe("failed");
  f.setAccount(f.account);
  const recovered = await apply(f.lemon, raw);
  expect(recovered).toMatchObject({ id: failed?.id, error: null, status: "processed" });

  const other = structuredClone(f.body);
  other.meta.migration.stripe_subscription_id = "sub_competing";
  expect((await apply(f.lemon, JSON.stringify(other)))?.status).toBe("failed");
  expect(
    (
      await env.DB.prepare(
        "SELECT external_subscription_id FROM subscriptions WHERE connection_id = ?",
      )
        .bind(f.connection)
        .all()
    ).results,
  ).toEqual([{ external_subscription_id: f.stripe.id }]);
});

it("links just one successor when two verified migrations race for the same key", async () => {
  const f = await setup();
  const competing = structuredClone(f.body);
  competing.meta.migration.stripe_subscription_id = "sub_competing";
  for (const body of [f.body, competing]) {
    expect((await post(f.lemon, JSON.stringify(body))).status).toBe(200);
  }
  const { results } = await env.DB.prepare(
    "SELECT id FROM provider_events WHERE connection_id = ? AND type = 'subscription_migrated'",
  )
    .bind(f.lemon)
    .all<{ id: string }>();
  expect(results).toHaveLength(2);
  await Promise.all(results.map(({ id }) => consume([id])));
  await consume(results.map(({ id }) => id));
  expect(
    (
      await env.DB.prepare(
        "SELECT license_id, migrated_from_id FROM subscriptions WHERE connection_id = ?",
      )
        .bind(f.connection)
        .all()
    ).results,
  ).toEqual([{ license_id: f.license, migrated_from_id: f.source }]);
  expect(
    (
      await env.DB.prepare(
        "SELECT status FROM provider_events WHERE connection_id = ? ORDER BY status",
      )
        .bind(f.lemon)
        .all()
    ).results,
  ).toEqual([{ status: "failed" }, { status: "processed" }]);
  expect(await paidThrough(f)).toBe(prepaid);
});
