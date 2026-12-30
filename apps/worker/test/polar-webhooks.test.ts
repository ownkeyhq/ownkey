import { createScheduledController, env, SELF } from "cloudflare:test";
import { addInterval, verifyStandardWebhook } from "@ownkey/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import worker from "../src/index";
import { api, type Json, origin, seedSeller } from "./helpers";
import {
  drain,
  subscription as lemonSubscription,
  licenseKey,
  post,
  webhookBody,
} from "./lemonsqueezy";
import {
  consumeEmails,
  consumeEvents,
  deliverPolar,
  event,
  fakeProviders,
  licenseOfOrder,
  order,
  type PolarWorld,
  polarSecret,
  postPolar,
  seedPolarWorld,
  sharedEmailFrom,
  subscription,
} from "./polar";

let world: PolarWorld;
let providers: ReturnType<typeof fakeProviders>;
const mailQueue: string[] = [];
let seq = 0;

beforeAll(async () => {
  world = await seedPolarWorld();
  providers = fakeProviders();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockImplementation((async (
    messages: Iterable<MessageSendRequest>,
  ) => {
    for (const m of messages) mailQueue.push((m.body as { emailId: string }).emailId);
  }) as never);
  vi.spyOn(env.EMAIL_QUEUE, "send").mockImplementation((async (body: unknown) => {
    mailQueue.push((body as { emailId: string }).emailId);
  }) as never);
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  providers.calls.length = 0;
  mailQueue.length = 0;
});

function ids() {
  seq += 1;
  return { order: `ord_${seq}`, sub: `sub_${seq}`, email: `buyer${seq}@example.com` };
}

async function rows<T = Json>(sql: string, ...bind: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...bind)
      .all<T>()
  ).results;
}

async function purchase(at = "2026-11-18T10:00:00Z", net?: number) {
  const id = ids();
  const sub = subscription(id.sub, { modifiedAt: at, periodEnd: addInterval(at, "year", 1) });
  await deliverPolar(
    world.connection,
    event(
      "order.paid",
      order(id.order, {
        subscription: sub,
        email: id.email,
        createdAt: at,
        customerId: `pcus_${seq}`,
        ...(net === undefined ? {} : { net }),
      }),
    ),
  );
  return { ...id, sub, license: await licenseOfOrder(world.seller.sellerId, id.order) };
}

it("recovers recorded Polar proceeds after the paid event arrives before the fee", async () => {
  const buyer = { order: "ord_fee_pending", email: "pending-fee@example.test" };
  const paid = {
    ...order(buyer.order, { email: buyer.email, customerId: "pcus_fee_pending", net: 3900 }),
    tax_amount: 623,
    platform_fee_amount: 0,
    platform_fee_currency: null,
    applied_balance_amount: 0,
  };
  const tick = () => worker.scheduled(createScheduledController({ cron: "*/10 * * * *" }), env);
  const payment = async () =>
    (
      await rows(
        "SELECT id, amount, tax_amount, fee_amount, net_amount FROM payments WHERE connection_id = ? AND external_payment_id = ?",
        world.connection,
        buyer.order,
      )
    )[0];

  await deliverPolar(world.connection, event("order.paid", paid));
  const original = await payment();
  expect(original).toMatchObject({
    amount: 3900,
    tax_amount: 623,
    fee_amount: null,
    net_amount: null,
  });

  providers.orderDetails.set(buyer.order, paid);
  await tick();
  expect(await payment()).toEqual(original);

  providers.orderDetails.set(buyer.order, {
    ...paid,
    platform_fee_amount: 175,
    platform_fee_currency: "eur",
  });
  await tick();
  expect(await payment()).toEqual(original);

  const settled = { ...paid, platform_fee_amount: 175, platform_fee_currency: "usd" };
  const backlog = Array.from({ length: 39 }, (_, index) => `polar_fixture_${index}`);
  await env.DB.batch(
    backlog.map((external, index) =>
      env.DB.prepare(
        `INSERT INTO payments (id, seller_id, connection_id, external_payment_id, kind, amount, currency, paid_at)
         VALUES (?, ?, ?, ?, 'new', 3900, 'USD', ?)`,
      ).bind(
        `pay_recovery_fixture_${index}`,
        world.seller.sellerId,
        world.connection,
        external,
        paid.created_at,
      ),
    ),
  );
  for (const external of backlog) {
    providers.orderDetails.set(external, { ...paid, id: external });
  }
  const cursorKey = "ops/polar-payment-money-cursor";
  await env.FILES.put(cursorKey, "", { customMetadata: { paymentId: "z" } });
  await tick();
  expect(await payment()).toEqual(original);
  expect((await env.FILES.head(cursorKey))?.customMetadata?.paymentId).not.toBe("z");
  await env.DB.prepare(
    "DELETE FROM payments WHERE seller_id = ? AND id GLOB 'pay_recovery_fixture_*'",
  )
    .bind(world.seller.sellerId)
    .run();

  providers.orderDetails.set(buyer.order, settled);
  await env.FILES.put(cursorKey, "", { customMetadata: { paymentId: "z" } });
  await tick();
  expect(await env.FILES.head(cursorKey)).toBeNull();
  const recovered = { ...original, fee_amount: 175, net_amount: 3725 };
  expect(await payment()).toEqual(recovered);

  providers.orderDetails.set(buyer.order, { ...settled, platform_fee_amount: 200 });
  await tick();
  expect(await payment()).toEqual(recovered);
});

describe("Polar hosted checkout without a buyer email", () => {
  it("refuses invalid email, a read key and another seller's plan before calling Polar", async () => {
    const path = `/v1/plans/${world.plan.id}/checkouts`;
    const other = await seedSeller();
    expect((await api(world.seller.admin, "POST", path, { email: null })).status).toBe(400);
    expect((await api(world.seller.admin, "POST", path, { email: "" })).status).toBe(400);
    expect((await api(world.seller.admin, "POST", path, { name: "Only a name" })).status).toBe(400);
    expect((await api(world.seller.read, "POST", path)).status).toBe(403);
    expect((await api(other.admin, "POST", path)).status).toBe(404);
    expect(providers.calls).toEqual([]);
  });

  it.each([
    { profileEmail: "hosted-profile@example.com", expectedStatus: "paid" },
    { profileEmail: null, expectedStatus: "open" },
  ])(
    "handles an omitted webhook email from the buyer profile ($expectedStatus)",
    async ({ profileEmail, expectedStatus }) => {
      const checkout = await api(
        world.seller.admin,
        "POST",
        `/v1/plans/${world.plan.id}/checkouts`,
      );
      expect(checkout.status).toBe(200);
      const orderId = `ord_hosted_profile_${expectedStatus}`;
      const customerId = `pcus_${orderId}`;
      providers.customerProfiles.set(customerId, {
        id: customerId,
        email: profileEmail,
        billing_address: { country: "CA" },
      });
      const paid = order(orderId, {
        customerId,
        metadata: { ownkey_checkout_id: checkout.body.id },
      });
      delete paid.customer.email;
      paid.customer.billing_address = null;
      const delivered = event("order.paid", paid);
      await deliverPolar(world.connection, delivered);
      expect(await rows("SELECT status FROM checkouts WHERE id = ?", checkout.body.id)).toEqual([
        { status: expectedStatus },
      ]);
      const license = await licenseOfOrder(world.seller.sellerId, orderId);
      if (profileEmail === null) {
        expect(license).toBeNull();
        expect(
          await rows("SELECT id FROM payments WHERE external_payment_id = ?", orderId),
        ).toEqual([]);
        expect(
          await rows(
            "SELECT status FROM provider_events WHERE external_event_id = ?",
            delivered.id,
          ),
        ).toEqual([{ status: "failed" }]);
        expect(mailQueue).toEqual([]);
      } else {
        expect(license).toMatchObject({ plan_id: world.plan.id });
        expect(
          await rows("SELECT country FROM customers WHERE id = ?", license.customer_id),
        ).toEqual([{ country: "CA" }]);
        expect(await rows('SELECT "to" FROM emails WHERE license_id = ?', license.id)).toEqual([
          { to: profileEmail },
        ]);
      }
    },
  );

  it.each(["metadata", "provider checkout ID"])(
    "binds the discounted checkout by %s and keeps one payment, license and email on replay",
    async (firstMatch) => {
      const sellerId = world.seller.sellerId;
      const customerIds = () => rows("SELECT id FROM customers WHERE seller_id = ?", sellerId);
      const before = await customerIds();
      const result = await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`);
      expect(result.status).toBe(200);
      const checkout = result.body;
      expect(checkout).toMatchObject({
        plan_id: world.plan.id,
        kind: "new",
        status: "open",
        customer_id: null,
        license_id: null,
      });
      expect(await customerIds()).toEqual(before);
      const call = providers.calls.find(
        (c) => c.method === "POST" && c.path === "sandbox-api.polar.sh/v1/checkouts/",
      );
      expect(call?.body).toMatchObject({
        products: ["prod-personal-1"],
        metadata: { ownkey_checkout_id: checkout.id },
        allow_discount_codes: true,
        prices: { "prod-personal-1": [{ price_amount: 4900, price_currency: "usd" }] },
      });
      expect(call?.body).not.toHaveProperty("discount_id");
      expect(call?.body).not.toHaveProperty("customer_email");
      expect(call?.body).not.toHaveProperty("customer_name");
      expect(call?.body).not.toHaveProperty("external_customer_id");

      const storedCheckout = () => rows("SELECT * FROM checkouts WHERE id = ?", checkout.id);
      const [open] = await storedCheckout();
      expect(open).toMatchObject({ plan_id: world.plan.id, customer_id: null, status: "open" });
      expect(open.external_checkout_id).toMatch(/^pchk_/);
      const suffix = firstMatch === "metadata" ? "metadata" : "provider_id";
      const buyer = { order: `ord_hosted_${suffix}`, email: `hosted_${suffix}@example.com` };
      const paid = {
        ...order(buyer.order, { email: buyer.email, customerId: `pcus_hosted_${buyer.order}` }),
        discount_amount: 1960,
        net_amount: 2940,
        tax_amount: 0,
        total_amount: 2940,
        product_id: null,
      };
      const matches = {
        metadata: event("order.paid", { ...paid, metadata: { ownkey_checkout_id: checkout.id } }),
        "provider checkout ID": event("order.paid", {
          ...paid,
          checkout_id: open.external_checkout_id,
        }),
      };
      const first = matches[firstMatch as keyof typeof matches];
      await deliverPolar(world.connection, first);
      const snapshot = async () => ({
        checkout: await storedCheckout(),
        customers: await rows(
          "SELECT id FROM customers WHERE seller_id = ? AND email = ?",
          sellerId,
          buyer.email,
        ),
        payments: await rows("SELECT * FROM payments WHERE checkout_id = ?", checkout.id),
        licenses: await rows(
          "SELECT * FROM licenses WHERE seller_id = ? AND source = 'polar' AND external_order_id = ?",
          sellerId,
          buyer.order,
        ),
        emails: await rows(
          'SELECT id, customer_id, license_id, "to", template, status FROM emails WHERE seller_id = ? AND "to" = ?',
          sellerId,
          buyer.email,
        ),
      });
      const settled = await snapshot();
      const [{ id: customerId }] = settled.customers;
      const [{ id: licenseId }] = settled.licenses;
      expect(settled.customers).toHaveLength(1);
      expect(settled.checkout).toMatchObject([
        { status: "paid", customer_id: customerId, license_id: licenseId },
      ]);
      expect(settled.payments).toMatchObject([
        {
          external_payment_id: buyer.order,
          customer_id: customerId,
          license_id: licenseId,
          kind: "new",
          amount: 2940,
        },
      ]);
      expect(settled.licenses).toMatchObject([
        { plan_id: world.plan.id, customer_id: customerId, locked_renewal_amount: 4900 },
      ]);
      expect(settled.emails).toMatchObject([
        {
          customer_id: customerId,
          license_id: licenseId,
          to: buyer.email,
          template: "license_issued",
          status: "queued",
        },
      ]);
      expect(mailQueue).toEqual([settled.emails[0].id]);

      expect((await postPolar(world.connection, first)).body).toEqual({
        received: true,
        duplicate: true,
      });
      expect(mailQueue).toEqual([settled.emails[0].id]);
      for (const duplicate of Object.values(matches)) {
        await deliverPolar(world.connection, duplicate);
        expect(await snapshot()).toEqual(settled);
      }
      expect([...new Set(mailQueue)]).toEqual([settled.emails[0].id]);
    },
  );
});

describe("Polar plan selection", () => {
  const monthlyProduct = "prod-monthly";
  const annualProduct = "prod-annual";
  let monthly: string;
  let annual: string;

  function selectionIds() {
    const id = crypto.randomUUID();
    return { order: `ord_${id}`, sub: `sub_${id}`, email: `${id}@example.com` };
  }

  const createCheckout = (input: Json = {}) =>
    api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`, input);
  const checkoutRow = async (id: string) =>
    (await rows("SELECT * FROM checkouts WHERE id = ?", id))[0];
  const checkoutCall = () =>
    providers.calls.find((call) => call.method === "POST" && call.path.endsWith("/v1/checkouts/"));

  const map = (plan: string, product: string, price: string, amount: number, interval: string) =>
    api(world.seller.admin, "POST", `/v1/plans/${plan}/provider-prices`, {
      connection_id: world.connection,
      kind: "new",
      amount,
      currency: "USD",
      interval,
      interval_count: 1,
      external_product_id: product,
      external_price_id: price,
    });

  async function createPlan(name: string, interval: string, amount: number, limit: number) {
    const res = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name,
      interval,
      price_amount: amount,
      renewal_amount: amount,
      currency: "USD",
      activation_limit: limit,
    });
    expect(res.status).toBe(200);
    return res.body.id as string;
  }

  beforeAll(async () => {
    monthly = await createPlan("Monthly", "month", 1900, 5);
    annual = await createPlan("Annual", "year", 9900, 20);
    expect((await map(monthly, monthlyProduct, "price-monthly", 1900, "month")).status).toBe(200);
    expect((await map(annual, annualProduct, "price-annual", 9900, "year")).status).toBe(200);
  });

  it("rejects a malformed discount ID before creating a Polar checkout", async () => {
    const res = await createCheckout({ discount_id: "BF2026" });
    expect(res.status).toBe(400);
    expect(checkoutCall()).toBeUndefined();
  });

  it("refuses attribution metadata that would replace a reserved Ownkey key", async () => {
    const res = await createCheckout({ metadata: { ownkey_checkout_id: "chk_forged" } });
    expect(res.status).toBe(400);
    expect(checkoutCall()).toBeUndefined();
  });

  it("copies attribution metadata to the Polar checkout next to the Ownkey checkout id", async () => {
    const res = await createCheckout({
      metadata: { umami_distinct_id: "visitor-1", datafast_visitor_id: "df-2" },
    });
    expect(res.status).toBe(200);
    expect(checkoutCall()?.body.metadata).toEqual({
      umami_distinct_id: "visitor-1",
      datafast_visitor_id: "df-2",
      ownkey_checkout_id: res.body.id,
      ownkey_checkout_offers: 1,
    });
  });

  it("issues the selected plan at its saved recurring base after catalog edits, coupon and tax", async () => {
    const discountId = crypto.randomUUID();
    const returnUrl = "https://storefront.example/pricing?from=checkout#plans";
    const res = await createCheckout({
      alternate_plan_ids: [annual, monthly],
      return_url: returnUrl,
      discount_id: discountId,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ plan_id: world.plan.id, amount: 4900, status: "open" });
    expect(checkoutCall()?.body).toMatchObject({
      products: ["prod-personal-1", annualProduct, monthlyProduct],
      prices: {
        "prod-personal-1": [{ amount_type: "fixed", price_amount: 4900, price_currency: "usd" }],
        [annualProduct]: [{ amount_type: "fixed", price_amount: 9900, price_currency: "usd" }],
        [monthlyProduct]: [{ amount_type: "fixed", price_amount: 1900, price_currency: "usd" }],
      },
      metadata: { ownkey_checkout_id: res.body.id, ownkey_checkout_offers: 1 },
      success_url: expect.stringContaining(`/account/${world.brand.slug}`),
      return_url: returnUrl,
      allow_discount_codes: true,
      discount_id: discountId,
      allow_trial: false,
    });
    const headers = new Headers(providers.spy.mock.calls.at(-1)?.[1]?.headers);
    expect(headers.get("Polar-Version")).toBe("2026-10");
    const [snapshot] = await rows("SELECT offers FROM checkout_offers WHERE id = ?", res.body.id);
    expect(JSON.parse(snapshot.offers)).toEqual([
      { productId: "prod-personal-1", planId: world.plan.id, amount: 4900, currency: "USD" },
      { productId: annualProduct, planId: annual, amount: 9900, currency: "USD" },
      { productId: monthlyProduct, planId: monthly, amount: 1900, currency: "USD" },
    ]);

    const open = await checkoutRow(res.body.id);
    const id = selectionIds();
    const sub = subscription(id.sub, { product: monthlyProduct, amount: 1500 });
    const metadata = checkoutCall()?.body.metadata;
    const paid = {
      ...order(id.order, {
        subscription: sub,
        product: monthlyProduct,
        email: id.email,
        customerId: id.order,
      }),
      checkout_id: open.external_checkout_id,
      metadata,
      subtotal_amount: 1900,
      discount_amount: 400,
      net_amount: 1500,
      tax_amount: 300,
      total_amount: 1800,
    };
    const first = event("order.paid", paid);
    expect(
      (await map(monthly, "prod-monthly-replacement", "price-monthly", 2400, "month")).status,
    ).toBe(200);
    expect(
      (
        await api(world.seller.admin, "PATCH", `/v1/plans/${monthly}`, {
          price_amount: 2400,
          renewal_amount: 2400,
        })
      ).status,
    ).toBe(200);
    try {
      await deliverPolar(world.connection, first);
      expect((await postPolar(world.connection, first)).body.duplicate).toBe(true);
      const [{ id: eventId }] = await rows(
        "SELECT id FROM provider_events WHERE external_event_id = ?",
        first.id,
      );
      const replay = await api(world.seller.admin, "POST", `/v1/provider-events/${eventId}/replay`);
      expect(replay.body).toMatchObject({ id: eventId, status: "pending" });
      await consumeEvents([eventId]);
      await deliverPolar(world.connection, event("order.paid", { ...paid, metadata: {} }));
      const events = await api(
        world.seller.read,
        "GET",
        `/v1/provider-events?connection=${world.connection}&status=processed`,
      );
      expect(events.body.events).toContainEqual(expect.objectContaining({ id: eventId }));
      const license = await licenseOfOrder(world.seller.sellerId, id.order);
      expect(license).toMatchObject({
        plan_id: monthly,
        activation_limit: 5,
        paid_until: "2026-12-18T10:00:00.000Z",
        locked_renewal_amount: 1900,
        locked_renewal_currency: "USD",
      });
      expect(await checkoutRow(open.id)).toMatchObject({
        plan_id: monthly,
        amount: 1900,
        currency: "USD",
        status: "paid",
        license_id: license.id,
      });
      expect(
        await rows(
          "SELECT license_id, amount, tax_amount FROM payments WHERE checkout_id = ?",
          open.id,
        ),
      ).toEqual([{ license_id: license.id, amount: 1500, tax_amount: 300 }]);

      const cycle = order(`${id.order}_cycle`, {
        reason: "subscription_cycle",
        subscription: sub,
        product: monthlyProduct,
        customerId: id.order,
        email: id.email,
        metadata,
        createdAt: "2026-12-18T10:00:00Z",
      });
      await deliverPolar(world.connection, event("order.paid", cycle));
      expect(await licenseOfOrder(world.seller.sellerId, id.order)).toMatchObject({
        id: license.id,
        plan_id: monthly,
        paid_until: "2027-01-18T10:00:00.000Z",
        locked_renewal_amount: 1900,
      });
    } finally {
      await map(monthly, monthlyProduct, "price-monthly", 1900, "month");
      await api(world.seller.admin, "PATCH", `/v1/plans/${monthly}`, {
        price_amount: 1900,
        renewal_amount: 1900,
      });
    }
  });

  it("offers a single plan with Back and rejects unsafe URLs and ineligible alternatives", async () => {
    for (const return_url of [
      "http://storefront.example/pricing",
      "https://storefront.example.attacker.example/",
      "https://storefront.example:444/pricing",
      "https://user@storefront.example/pricing",
    ]) {
      expect((await createCheckout({ return_url })).status).toBe(400);
    }
    expect((await createCheckout({ alternate_plan_ids: [world.plan.id] })).status).toBe(400);
    expect((await createCheckout({ alternate_plan_ids: [monthly, monthly] })).status).toBe(400);
    expect((await createCheckout({ alternate_plan_ids: ["pln_missing"] })).status).toBe(404);
    const other = await seedPolarWorld();
    expect((await createCheckout({ alternate_plan_ids: [other.plan.id] })).status).toBe(404);
    expect(
      (
        await api(world.seller.admin, "PATCH", `/v1/plans/${annual}`, {
          price_amount: 9000,
        })
      ).status,
    ).toBe(200);
    try {
      expect((await createCheckout({ alternate_plan_ids: [annual] })).body.error.code).toBe(
        "price_differs",
      );
    } finally {
      await api(world.seller.admin, "PATCH", `/v1/plans/${annual}`, { price_amount: 9900 });
    }
    const unmapped = await createPlan("Unmapped", "year", 8400, 10);
    expect((await createCheckout({ alternate_plan_ids: [unmapped] })).body.error.code).toBe(
      "plan_not_mapped",
    );
    await map(unmapped, monthlyProduct, "price-duplicate-product", 8400, "year");
    expect(
      (await createCheckout({ alternate_plan_ids: [monthly, unmapped] })).body.error.code,
    ).toBe("ambiguous_plan_mapping");
    await map(unmapped, "prod-unmapped", "price-duplicate-mapping", 8400, "year");
    expect((await createCheckout({ alternate_plan_ids: [unmapped] })).body.error.code).toBe(
      "ambiguous_plan_mapping",
    );
    expect(checkoutCall()).toBeUndefined();
    const return_url = "https://lazyblocks.example/pricing";
    expect((await createCheckout({ return_url })).status).toBe(200);
    expect(checkoutCall()?.body).toMatchObject({ products: ["prod-personal-1"], return_url });
  });

  it.each([
    "missing product",
    "unoffered product",
    "wrong currency",
    "conflicting ids",
    "missing ids",
  ])("leaves the checkout open with %s in a signed order", async (invalid) => {
    const res = await createCheckout({ alternate_plan_ids: [monthly] });
    expect(res.status).toBe(200);
    const open = await checkoutRow(res.body.id);
    const id = selectionIds();
    const paid = {
      ...order(id.order, { product: monthlyProduct, email: id.email }),
      checkout_id: open.external_checkout_id,
      metadata: checkoutCall()?.body.metadata,
      ...{
        "missing product": { product_id: null },
        "unoffered product": { product_id: annualProduct },
        "wrong currency": { currency: "eur" },
        "conflicting ids": { checkout_id: "pchk_other" },
        "missing ids": { checkout_id: null, metadata: { ownkey_checkout_offers: 1 } },
      }[invalid],
    };
    const delivered = event("order.paid", paid);
    await deliverPolar(world.connection, delivered);
    expect(await checkoutRow(open.id)).toEqual(open);
    expect(await licenseOfOrder(world.seller.sellerId, id.order)).toBeNull();
    expect(await rows("SELECT id FROM payments WHERE external_payment_id = ?", id.order)).toEqual(
      [],
    );
    expect(
      await rows("SELECT status FROM provider_events WHERE external_event_id = ?", delivered.id),
    ).toEqual([{ status: "failed" }]);
  });

  it("retries a signed paid event that arrives before the provider returns the new checkout", async () => {
    const id = selectionIds();
    const providerId = "pchk_early";
    let early: ReturnType<typeof event> | undefined;
    providers.spy.mockImplementationOnce(async (_input, init) => {
      const { metadata } = JSON.parse(String(init?.body));
      early = event("order.paid", {
        ...order(id.order, { product: monthlyProduct, email: id.email, customerId: id.order }),
        checkout_id: providerId,
        metadata,
      });
      await deliverPolar(world.connection, early);
      expect(await licenseOfOrder(world.seller.sellerId, id.order)).toBeNull();
      expect(
        await rows(
          "SELECT status, attempts FROM provider_events WHERE external_event_id = ?",
          early.id,
        ),
      ).toEqual([{ status: "pending", attempts: 1 }]);
      return Response.json({
        id: providerId,
        url: "https://sandbox.polar.sh/checkout/early",
        expires_at: "2027-01-01T00:00:00Z",
      });
    });
    const res = await createCheckout({ alternate_plan_ids: [monthly] });
    expect(res.status).toBe(200);
    if (!early) throw new Error("the signed event did not arrive");
    await deliverPolar(world.connection, early);
    expect(await checkoutRow(res.body.id)).toMatchObject({ status: "paid", plan_id: monthly });
  });

  it("creates a legacy single-plan session on the previous schema and honors it after migration", async () => {
    async function pay(checkout: Json) {
      const id = selectionIds();
      await deliverPolar(
        world.connection,
        event("order.paid", {
          ...order(id.order, {
            email: id.email,
            customerId: id.order,
            metadata: { ownkey_checkout_id: checkout.id },
          }),
          product_id: null,
        }),
      );
      expect(await checkoutRow(checkout.id)).toMatchObject({
        status: "paid",
        plan_id: world.plan.id,
      });
      expect(await licenseOfOrder(world.seller.sellerId, id.order)).toMatchObject({
        plan_id: world.plan.id,
      });
    }
    await env.DB.prepare("ALTER TABLE checkout_offers RENAME TO checkout_offers_unavailable").run();
    let checkout: Json;
    try {
      expect((await createCheckout({ alternate_plan_ids: [monthly] })).status).toBe(503);
      expect(checkoutCall()).toBeUndefined();
      const res = await createCheckout();
      expect(res.status).toBe(200);
      checkout = res.body;
      expect(checkoutCall()?.body.metadata).toEqual({ ownkey_checkout_id: checkout.id });
      const paidBeforeMigration = await createCheckout();
      expect(paidBeforeMigration.status).toBe(200);
      await pay(paidBeforeMigration.body);
    } finally {
      await env.DB.prepare(
        "ALTER TABLE checkout_offers_unavailable RENAME TO checkout_offers",
      ).run();
    }
    await pay(checkout);
  });
});

describe("Polar webhook endpoint", () => {
  it("takes a Standard Webhooks signature and refuses a wrong, old or missing one", async () => {
    const e = event("subscription.updated", subscription("sub_sig", {}));
    expect((await postPolar(world.connection, e, { "webhook-signature": "v1,AAAA" })).status).toBe(
      401,
    );
    expect((await postPolar(world.connection, e, {}, "polar_whs_other_secret_0000")).status).toBe(
      401,
    );
    const old = String(Math.floor(Date.now() / 1000) - 600);
    expect((await postPolar(world.connection, e, { "webhook-timestamp": old })).status).toBe(401);
    expect((await postPolar(world.connection, e, { "webhook-id": "" })).status).toBe(401);
    expect((await postPolar("con_doesnotexist0000000", e)).status).toBe(404);
    expect((await postPolar(world.lsConnection, e)).status).toBe(404);
    const notJson = { id: "msg_notjson", raw: "{not json" };
    expect((await postPolar(world.connection, notJson)).status).toBe(400);
    const tooLarge = { id: "msg_too_large", raw: "x".repeat(1_000_001) };
    expect((await postPolar(world.connection, tooLarge)).status).toBe(413);
    expect((await postPolar(world.connection, e)).status).toBe(200);
  });

  it("verifies the Standard Webhooks test vector with a whsec_ secret", async () => {
    const headers = {
      id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
      timestamp: "1614265330",
      signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    };
    const raw = '{"test": 2432232314}';
    const at = new Date(1614265330 * 1000);
    const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    expect(await verifyStandardWebhook(secret, headers, raw, at)).toBe(true);
    expect(await verifyStandardWebhook(secret, headers, `${raw} `, at)).toBe(false);
  });

  it("rule-18: a redelivered event id is acknowledged as a duplicate once processed", async () => {
    const e = event("subscription.updated", subscription("sub_dup", {}));
    await deliverPolar(world.connection, e);
    const again = await postPolar(world.connection, e);
    expect(again).toEqual({ status: 200, body: { received: true, duplicate: true } });
    expect(
      await rows(
        "SELECT id FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
        world.connection,
        e.id,
      ),
    ).toHaveLength(1);
  });
});

describe("a new purchase on Polar", () => {
  it("fills an existing linked buyer from the paid order address and preserves the saved country", async () => {
    const buyer = { order: "ord_buyer_country", email: "buyer-country@example.test" };
    const paid = order(buyer.order, { email: buyer.email, customerId: `pcus_${buyer.order}` });
    paid.customer.billing_address = null;
    await deliverPolar(world.connection, event("order.paid", paid));
    const license = await licenseOfOrder(world.seller.sellerId, buyer.order);
    const country = () => rows("SELECT country FROM customers WHERE id = ?", license.customer_id);
    expect(await country()).toEqual([{ country: null }]);

    paid.customer.email = "changed@example.test";
    paid.customer.billing_address = { country: "ZZ" };
    await deliverPolar(
      world.connection,
      event("order.paid", { ...paid, billing_address: { country: " gb " } }),
    );
    expect(await country()).toEqual([{ country: "GB" }]);

    paid.customer.billing_address = { country: "FR" };
    await deliverPolar(world.connection, event("order.paid", paid));
    expect(await country()).toEqual([{ country: "GB" }]);
  });

  it.each([
    { mode: "exclusive", amount: 3900, tax: 623, fee: 175, net: 3725 },
    { mode: "inclusive", amount: 3277, tax: 623, fee: 0, net: 3277 },
  ])("records pretax, tax, fee and net for a verified $mode checkout", async (money) => {
    const checkout = crypto.randomUUID();
    const orderId = `ord_money_${checkout}`;
    providers.checkoutDetails.set(checkout, {
      id: checkout,
      status: "succeeded",
      net_amount: money.amount,
      tax_amount: money.tax,
      tax_behavior: money.mode,
      currency: "usd",
    });
    const paid = {
      ...order(orderId, {
        reason: "purchase",
        email: `${checkout}@example.com`,
        customerId: `pcus_${checkout}`,
        net: money.amount,
      }),
      checkout_id: checkout,
      tax_amount: money.tax,
      total_amount: money.amount + money.tax,
      platform_fee_amount: money.fee,
      platform_fee_currency: "usd",
      applied_balance_amount: 0,
    };
    await deliverPolar(world.connection, event("order.paid", paid));
    await deliverPolar(world.connection, event("order.paid", { ...paid, platform_fee_amount: 99 }));
    expect(
      await rows(
        "SELECT amount, tax_amount, fee_amount, net_amount, currency, tax_behavior FROM payments WHERE connection_id = ? AND external_payment_id = ?",
        world.connection,
        orderId,
      ),
    ).toEqual([
      {
        amount: money.amount,
        tax_amount: money.tax,
        fee_amount: money.fee,
        net_amount: money.net,
        currency: "USD",
        tax_behavior: money.mode,
      },
    ]);
  });

  it.each(["missing", "mismatched", "timed out"])(
    "records a payment with a %s checkout and a foreign-currency fee",
    async (checkoutState) => {
      const storeId = await env.DB.prepare("SELECT external_store_id FROM connections WHERE id = ?")
        .bind(world.connection)
        .first("external_store_id");
      providers.spy.mockImplementationOnce(async () =>
        Response.json({
          id: storeId,
          name: "Fixture organization",
          default_tax_behavior: "exclusive",
        }),
      );
      const verified = await api(
        world.seller.admin,
        "POST",
        `/v1/connections/${world.connection}/test`,
      );
      expect(verified.body.ok).toBe(true);
      expect(
        await env.DB.prepare("SELECT tax_behavior FROM connections WHERE id = ?")
          .bind(world.connection)
          .first(),
      ).toEqual({ tax_behavior: "exclusive" });
      const checkout = crypto.randomUUID();
      const orderId = `ord_money_${checkout}`;
      let aborted = false;
      if (checkoutState === "mismatched") {
        providers.checkoutDetails.set(checkout, {
          id: checkout,
          status: "succeeded",
          net_amount: 4000,
          tax_amount: 0,
          tax_behavior: "inclusive",
          currency: "eur",
        });
      }
      if (checkoutState === "timed out") {
        providers.spy.mockImplementationOnce(async (_input, init) => {
          const signal = init?.signal;
          if (!signal) throw new Error("checkout request has no deadline");
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(signal.reason);
            });
          });
        });
      }
      await deliverPolar(
        world.connection,
        event("order.paid", {
          ...order(orderId, {
            reason: "purchase",
            email: `${checkout}@example.com`,
            customerId: `pcus_${checkout}`,
            net: 3900,
          }),
          checkout_id: checkout,
          currency: "eur",
          tax_amount: 0,
          total_amount: 3900,
          platform_fee_amount: 175,
          platform_fee_currency: "usd",
          applied_balance_amount: 0,
        }),
      );
      expect(
        await rows(
          "SELECT amount, tax_amount, fee_amount, net_amount, currency, tax_behavior FROM payments WHERE connection_id = ? AND external_payment_id = ?",
          world.connection,
          orderId,
        ),
      ).toEqual([
        {
          amount: 3900,
          tax_amount: 0,
          fee_amount: null,
          net_amount: null,
          currency: "EUR",
          tax_behavior: null,
        },
      ]);
      if (checkoutState === "timed out") expect(aborted).toBe(true);
    },
  );

  it("issues a key {PREFIX}-XXXX-XXXX-XXXX-XXXX for the buyer and queues its email", async () => {
    const p = await purchase();
    expect(p.license.key).toMatch(
      /^LZB-[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/,
    );
    expect(p.license).toMatchObject({
      source: "polar",
      plan_id: world.plan.id,
      paid_until: "2027-11-18T10:00:00.000Z",
      activation_limit: 1,
      locked_renewal_amount: 4900,
      locked_renewal_currency: "USD",
    });
    const [customer] = await rows(
      "SELECT email FROM customers WHERE id = ?",
      p.license.customer_id,
    );
    expect(customer.email).toBe(p.email);
    expect(
      await rows(
        "SELECT external_customer_id FROM customer_accounts WHERE customer_id = ?",
        p.license.customer_id,
      ),
    ).toEqual([{ external_customer_id: "pcus_1" }]);
    const [payment] = await rows(
      "SELECT kind, amount, currency, license_id FROM payments WHERE external_payment_id = ?",
      p.order,
    );
    expect(payment).toEqual({
      kind: "new",
      amount: 4118,
      currency: "USD",
      license_id: p.license.id,
    });
    const [sub] = await rows(
      "SELECT license_id, status FROM subscriptions WHERE external_subscription_id = ?",
      p.sub.id,
    );
    expect(sub).toEqual({ license_id: p.license.id, status: "active" });
    const emails = await rows(
      'SELECT id, template, status, "to" FROM emails WHERE license_id = ?',
      p.license.id,
    );
    expect(emails).toEqual([
      { id: expect.any(String), template: "license_issued", status: "queued", to: p.email },
    ]);
    expect(mailQueue).toEqual([emails[0].id]);
  });

  it("sends the key email once from the shared mailbox with the saved sender name and support reply address", async () => {
    const productLogo = "https://example.test/product-logo.png";
    const brandLogo = "https://example.test/brand-logo.png";
    await env.DB.batch([
      env.DB.prepare("UPDATE products SET logo_url = ? WHERE id = ?").bind(
        productLogo,
        world.product.id,
      ),
      env.DB.prepare("UPDATE brands SET logo_url = ? WHERE id = ?").bind(brandLogo, world.brand.id),
    ]);
    expect(
      await api(world.seller.admin, "PATCH", `/v1/products/${world.product.id}`, {
        activate_instructions: "Paste the **key**.",
      }),
    ).toMatchObject({ status: 200 });
    const p = await purchase();
    const send = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "m1" });
    const [email] = await rows("SELECT id FROM emails WHERE license_id = ?", p.license.id);
    await consumeEmails([email.id]);
    await consumeEmails([email.id]);
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0]?.[0] as Json;
    expect(message.to).toBe(p.email);
    expect(message.from).toEqual({ email: sharedEmailFrom, name: "Custom sender name" });
    expect(message.replyTo).toBe("support@lazyblocks.example");
    expect(message.subject).toBe("Your Lazy Blocks Pro license key");
    const accountUrl = `${env.API_ORIGIN}/account/${world.brand.slug}`;
    expect(message.html).toContain(`href="${accountUrl}"`);
    expect(message.html).toContain(`src="${productLogo}"`);
    expect(message.html).not.toContain(brandLogo);
    expect(message.text).toContain(accountUrl);
    expect(message.text).toContain("Activate\nPaste the **key**.");
    expect(message.html).toContain("Paste the <strong>key</strong>.");
    expect(message.text).toContain("Sent by Lazy Blocks");
    expect(message.html).toContain("You received this because you bought Lazy Blocks Pro.");
    for (const body of [message.text, message.html.replaceAll("<wbr>", "")]) {
      expect(body).toContain("Sign in with the email you used at checkout to download your files.");
      expect(body).toContain(p.license.key);
    }
    const [row] = await rows("SELECT status, attempts, sent_at FROM emails WHERE id = ?", email.id);
    expect(row).toMatchObject({ status: "sent", attempts: 1 });
    send.mockRestore();
  });

  it.each(["approved", "other seller", "invalid address", "invalid JSON"])(
    "uses the configured sender for the exact seller and brand (%s)",
    async (scenario) => {
      const p = await purchase();
      const send = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "brand-message" });
      try {
        const [email] = await rows("SELECT id FROM emails WHERE license_id = ?", p.license.id);
        const seller = scenario === "other seller" ? "sel_other" : world.seller.sellerId;
        const brandAddress = "downloads@lazyblocks.example";
        const config =
          scenario === "invalid JSON"
            ? "["
            : JSON.stringify({
                [`${seller}/${world.brand.id}`]:
                  scenario === "invalid address" ? "invalid" : brandAddress,
              });
        const fallback = scenario === "approved" ? "" : sharedEmailFrom;
        expect((await consumeEmails([email.id], fallback, config)).retryMessages).toHaveLength(0);
        expect(send).toHaveBeenCalledTimes(1);
        const message = send.mock.calls[0]?.[0] as Json;
        expect(message.from).toEqual({
          email: scenario === "approved" ? brandAddress : sharedEmailFrom,
          name: "Custom sender name",
        });
        expect(message.replyTo).toBe("support@lazyblocks.example");
        expect(message.to).toBe(p.email);
      } finally {
        send.mockRestore();
      }
    },
  );

  it("retries missing sender configuration and a Cloudflare rejection through the queue", async () => {
    const p = await purchase();
    const send = vi
      .spyOn(env.EMAIL, "send")
      .mockRejectedValueOnce(new Error("E_SENDER_DOMAIN_NOT_AVAILABLE"))
      .mockResolvedValue({ messageId: "m2" });
    const [email] = await rows("SELECT id FROM emails WHERE license_id = ?", p.license.id);
    const state = () => rows("SELECT status, attempts, error FROM emails WHERE id = ?", email.id);
    expect((await consumeEmails([email.id], "")).retryMessages).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(await state()).toEqual([
      { status: "failed", attempts: 1, error: "email sending is not set up" },
    ]);
    expect((await consumeEmails([email.id])).retryMessages).toHaveLength(1);
    expect(await state()).toEqual([
      { status: "failed", attempts: 2, error: "E_SENDER_DOMAIN_NOT_AVAILABLE" },
    ]);
    expect((await consumeEmails([email.id])).retryMessages).toHaveLength(0);
    expect(await state()).toEqual([{ status: "sent", attempts: 3, error: null }]);
    expect(send.mock.calls.map(([message]) => (message as Json).from)).toEqual([
      { email: sharedEmailFrom, name: "Custom sender name" },
      { email: sharedEmailFrom, name: "Custom sender name" },
    ]);
    send.mockRestore();
  });

  it.each([
    { reference: "brand", moveSeller: false, error: "email brand does not belong to the seller" },
    { reference: "license", moveSeller: true, error: "the license is gone" },
  ])("fails a queued key email with a foreign $reference before sending", async (test) => {
    const p = await purchase();
    const other = await seedPolarWorld();
    const [email] = await rows("SELECT id FROM emails WHERE license_id = ?", p.license.id);
    await env.DB.prepare("UPDATE emails SET seller_id = ?, brand_id = ? WHERE id = ?")
      .bind(
        test.moveSeller ? other.seller.sellerId : world.seller.sellerId,
        other.brand.id,
        email.id,
      )
      .run();
    const send = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "m3" });
    expect((await consumeEmails([email.id])).retryMessages).toHaveLength(0);
    expect(await rows("SELECT status, attempts, error FROM emails WHERE id = ?", email.id)).toEqual(
      [{ status: "failed", attempts: 1, error: test.error }],
    );
    expect(send).not.toHaveBeenCalled();
    send.mockRestore();
  });

  it("rule-18: the same order delivered again under a new event id changes nothing", async () => {
    const p = await purchase();
    const before = await rows(
      "SELECT count(*) AS n FROM licenses WHERE seller_id = ?",
      world.seller.sellerId,
    );
    await deliverPolar(
      world.connection,
      event("order.paid", order(p.order, { subscription: p.sub, email: p.email })),
    );
    expect(
      await rows("SELECT count(*) AS n FROM licenses WHERE seller_id = ?", world.seller.sellerId),
    ).toEqual(before);
    expect(
      await rows("SELECT id FROM payments WHERE external_payment_id = ?", p.order),
    ).toHaveLength(1);
    expect(await rows("SELECT id FROM emails WHERE license_id = ?", p.license.id)).toHaveLength(1);
    expect((await licenseOfOrder(world.seller.sellerId, p.order)).paid_until).toBe(
      p.license.paid_until,
    );
  });

  describe("with a free trial", () => {
    const start = "2026-11-20T10:00:00Z";
    function trialOf(id: ReturnType<typeof ids>) {
      const at = (modified: string, end: string, more: Json = {}) => ({
        ...subscription(id.sub, { modifiedAt: modified, periodEnd: end }),
        status: "trialing",
        trial_start: start,
        trial_end: end,
        ...more,
      });
      const buyer = { email: id.email, customerId: `pcus_${id.order}` };
      const trial = at(start, "2026-12-04T10:00:00Z");
      providers.subs.set(id.sub, trial);
      return {
        at,
        trial,
        free: event(
          "order.paid",
          order(id.order, { ...buyer, subscription: trial, createdAt: start, net: 0 }),
        ),
        charge: (sub: Json, createdAt: string) => {
          providers.subs.set(id.sub, sub);
          return event(
            "order.paid",
            order(`${id.order}_${createdAt}`, {
              ...buyer,
              subscription: sub,
              reason: "subscription_cycle",
              createdAt,
            }),
          );
        },
        paidUntil: async () => (await licenseOfOrder(world.seller.sellerId, id.order)).paid_until,
      };
    }
    const deliver = (body: ReturnType<typeof event>) => deliverPolar(world.connection, body);
    const moves = () => providers.calls.filter(({ method }) => method === "PATCH");

    it("ends with the trial, follows a moved end, and adds the first paid year after it", async () => {
      const { at, trial, free, charge, paidUntil } = trialOf(ids());
      await deliver(free);
      expect(await paidUntil()).toBe("2026-12-04T10:00:00.000Z");

      await deliver(
        event("subscription.updated", at("2026-12-01T10:00:00Z", "2026-12-11T10:00:00Z")),
      );
      expect(await paidUntil()).toBe("2026-12-11T10:00:00.000Z");
      await deliver(
        event("subscription.updated", { ...trial, modified_at: "2026-11-25T10:00:00Z" }),
      );
      await deliver(free);
      expect(await paidUntil()).toBe("2026-12-11T10:00:00.000Z");

      const active = at("2026-12-11T10:00:00Z", "2027-12-11T10:00:00Z", {
        status: "active",
        trial_end: "2026-12-11T10:00:00Z",
      });
      await deliver(charge(active, "2026-12-11T10:00:00Z"));
      await deliver(event("subscription.updated", active));
      expect(await paidUntil()).toBe("2027-12-11T10:00:00.000Z");
      expect(moves()).toEqual([]);
    });

    it("keeps an end moved before the trial's order or by another event", async () => {
      const early = trialOf(ids());
      const moved = early.at("2026-12-01T10:00:00Z", "2026-12-20T10:00:00Z");
      await deliver(event("subscription.updated", moved));
      await deliver(early.free);
      expect(await early.paidUntil()).toBe("2026-12-20T10:00:00.000Z");

      const canceled = trialOf(ids());
      const end = canceled.at("2026-12-02T10:00:00Z", "2026-12-20T10:00:00Z", {
        cancel_at_period_end: true,
      });
      await deliver(canceled.free);
      await deliver(event("subscription.canceled", end));
      await deliver(event("subscription.updated", end));
      expect(await canceled.paidUntil()).toBe("2026-12-20T10:00:00.000Z");
      expect(moves()).toEqual([]);
    });

    it("applies a moved end when its event is replayed after the product got its plan", async () => {
      const { at, free, paidUntil } = trialOf(ids());
      await deliver(free);
      const moved = event(
        "subscription.updated",
        at("2026-12-01T10:00:00Z", "2026-12-20T10:00:00Z", { product_id: "prod-trial-team" }),
      );
      await deliver(moved);
      const [failed] = await rows(
        "SELECT id, status FROM provider_events WHERE external_event_id = ?",
        moved.id,
      );
      expect(failed.status).toBe("failed");
      const plan = await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name: "Trial team",
        activation_limit: 5,
        interval: "year",
        price_amount: 9900,
        renewal_amount: 9900,
        currency: "USD",
      });
      const mapping = await api(
        world.seller.admin,
        "POST",
        `/v1/plans/${plan.body.id}/provider-prices`,
        {
          connection_id: world.connection,
          kind: "new",
          amount: 9900,
          currency: "USD",
          interval: "year",
          interval_count: 1,
          external_product_id: "prod-trial-team",
          external_price_id: "price-trial-team",
        },
      );
      expect(mapping.status, mapping.text).toBe(200);
      await api(world.seller.admin, "POST", `/v1/provider-events/${failed.id}/replay`);
      await consumeEvents([failed.id]);
      expect(await paidUntil()).toBe("2026-12-20T10:00:00.000Z");
    });

    it.each(["subscription.updated", "order.paid"])(
      "starts the paid year when a trial is ended early and %s comes first",
      async (first) => {
        const { at, free, charge, paidUntil } = trialOf(ids());
        await deliver(free);
        const now = "2026-11-25T10:00:00Z";
        const active = at(now, "2027-11-25T10:00:00Z", { status: "active", trial_end: now });
        const events = [event("subscription.updated", active), charge(active, now)];
        if (first === "order.paid") events.reverse();
        for (const body of events) await deliver(body);
        expect(await paidUntil()).toBe("2027-11-25T10:00:00.000Z");
        expect(moves()).toEqual([]);
      },
    );

    // Polar gives a trial set on a paid subscription a start of its own.
    const secondTrial = { trial_start: "2027-06-01T10:00:00Z" };

    it.each(["charge", "second trial"])(
      "leaves the paid time alone when a second trial starts and the %s comes first",
      async (first) => {
        const { at, free, charge, paidUntil } = trialOf(ids());
        await deliver(free);
        const active = at("2026-12-04T10:00:00Z", "2027-12-04T10:00:00Z", {
          status: "active",
          trial_end: "2026-12-04T10:00:00Z",
        });
        const paid = charge(active, "2026-12-04T10:00:00Z");
        const second = at("2027-06-01T10:00:00Z", "2028-01-04T10:00:00Z", secondTrial);
        const events = [paid, event("subscription.updated", second)];
        if (first !== "charge") events.reverse();
        for (const body of events) await deliver(body);
        expect(await paidUntil()).toBe("2027-12-04T10:00:00.000Z");
      },
    );

    it("does not take the end of a second trial set before the first one was due to end", async () => {
      const { at, free, paidUntil } = trialOf(ids());
      await deliver(free);
      const second = at("2026-11-26T10:00:00Z", "2027-12-20T10:00:00Z", {
        trial_start: "2026-11-26T10:00:00Z",
      });
      await deliver(event("subscription.updated", second));
      expect(await paidUntil()).toBe("2026-12-04T10:00:00.000Z");
    });

    it("gives a late free order the trial before the first charge, not a later one", async () => {
      const id = ids();
      const { at, free, charge } = trialOf(id);
      const active = at("2026-12-20T10:00:00Z", "2027-12-20T10:00:00Z", {
        status: "active",
        trial_end: "2026-12-20T10:00:00Z",
      });
      const paid = charge(active, "2026-12-20T10:00:00Z");
      for (const body of [
        event("subscription.updated", at("2026-12-01T10:00:00Z", "2026-12-20T10:00:00Z")),
        paid,
        event(
          "subscription.updated",
          at("2027-06-01T10:00:00Z", "2028-01-04T10:00:00Z", secondTrial),
        ),
        free,
      ]) {
        await deliver(body);
      }
      const [late] = await rows(
        `SELECT t.ends_at, l.paid_until FROM license_periods t JOIN licenses l ON l.id = t.license_id
          JOIN payments p ON p.id = t.payment_id WHERE p.external_payment_id = ?`,
        id.order,
      );
      expect(late).toEqual({
        ends_at: "2026-12-20T10:00:00.000Z",
        paid_until: "2027-12-20T10:00:00.000Z",
      });
    });
  });

  it("links a subscription that arrived before its order", async () => {
    const id = ids();
    const sub = subscription(id.sub, { modifiedAt: "2026-11-18T10:00:00Z" });
    await deliverPolar(world.connection, event("subscription.active", sub));
    expect(
      (
        await rows(
          "SELECT license_id FROM subscriptions WHERE external_subscription_id = ?",
          id.sub,
        )
      )[0].license_id,
    ).toBeNull();
    await deliverPolar(
      world.connection,
      event("order.paid", order(id.order, { subscription: sub, email: id.email })),
    );
    const license = await licenseOfOrder(world.seller.sellerId, id.order);
    expect(
      (
        await rows(
          "SELECT license_id FROM subscriptions WHERE external_subscription_id = ?",
          id.sub,
        )
      )[0].license_id,
    ).toBe(license.id);
  });
});

describe("renewals on Polar", () => {
  it.each([
    ["month", "year", "2028-02-29T10:00:00.000Z", "2029-02-28T10:00:00.000Z"],
    ["year", "month", "2029-01-31T10:00:00.000Z", "2029-02-28T10:00:00.000Z"],
  ] as const)(
    "aligns the next charge after a %s-to-%s renewal arrives before the plan update",
    async (from, to, oldEnd, due) => {
      const id = ids();
      const monthlyProduct = `prod-cycle-month-${id.sub}`;
      const annualProduct = "prod-personal-1";
      const monthly = await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name: "Monthly cycle",
        activation_limit: 5,
        interval: "month",
        price_amount: 1000,
        renewal_amount: 900,
        currency: "USD",
      });
      expect(monthly.status, monthly.text).toBe(200);
      expect(
        await api(world.seller.admin, "POST", `/v1/plans/${monthly.body.id}/provider-prices`, {
          connection_id: world.connection,
          kind: "new",
          amount: 1000,
          currency: "USD",
          interval: "month",
          interval_count: 1,
          external_product_id: monthlyProduct,
          external_price_id: `price-${monthlyProduct}`,
        }),
      ).toMatchObject({ status: 200 });
      const purchasedAt = "2028-01-31T10:00:00Z";
      const oldProduct = from === "month" ? monthlyProduct : annualProduct;
      const sub = {
        ...subscription(id.sub, {
          product: oldProduct,
          modifiedAt: purchasedAt,
          periodEnd: oldEnd,
        }),
        recurring_interval: from,
      };
      await deliverPolar(
        world.connection,
        event(
          "order.paid",
          order(id.order, {
            subscription: sub,
            product: oldProduct,
            email: id.email,
            customerId: id.order,
            createdAt: purchasedAt,
          }),
        ),
      );
      const before = await licenseOfOrder(world.seller.sellerId, id.order);
      expect(before.paid_until).toBe(oldEnd);
      const product = to === "month" ? monthlyProduct : annualProduct;
      const paidAt = "2028-02-01T10:00:00Z";
      const changed = {
        ...sub,
        product_id: product,
        recurring_interval: to,
        modified_at: paidAt,
        current_period_end: addInterval(paidAt, to, 1),
      };
      providers.subs.set(sub.id, changed);
      providers.calls.length = 0;
      const paid = event(
        "order.paid",
        order(`${id.order}_changed`, {
          subscription: changed,
          product,
          reason: "subscription_cycle",
          email: id.email,
          customerId: id.order,
          createdAt: paidAt,
        }),
      );
      await deliverPolar(world.connection, paid);
      await deliverPolar(world.connection, event("subscription.updated", changed));
      await deliverPolar(world.connection, paid);
      expect(await licenseOfOrder(world.seller.sellerId, id.order)).toMatchObject({
        key: before.key,
        paid_until: due,
        plan_id: to === "month" ? monthly.body.id : world.plan.id,
      });
      expect(
        await rows(
          "SELECT interval, starts_at, ends_at FROM license_periods WHERE license_id = ? ORDER BY starts_at",
          before.id,
        ),
      ).toEqual([
        { interval: from, starts_at: "2028-01-31T10:00:00.000Z", ends_at: oldEnd },
        { interval: to, starts_at: oldEnd, ends_at: due },
      ]);
      expect(providers.calls.filter(({ method }) => method === "PATCH")).toEqual([
        {
          method: "PATCH",
          path: `sandbox-api.polar.sh/v1/subscriptions/${sub.id}`,
          body: { current_billing_period_end: due },
        },
      ]);
    },
  );

  it.each([
    ["month", "year", "2028-02-29T10:00:00.000Z", "2028-03-29T10:00:00.000Z"],
    ["year", "month", "2029-01-31T10:00:00.000Z", "2030-01-31T10:00:00.000Z"],
  ] as const)(
    "rule-07: a %sly charge applied after the move to a %sly plan adds the period it paid for",
    async (from, to, oldEnd, due) => {
      const id = ids();
      const product = (interval: string) =>
        interval === "year" ? "prod-personal-1" : `prod-late-month-${id.sub}`;
      const monthly = await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name: `Late monthly ${id.sub}`,
        activation_limit: 1,
        interval: "month",
        price_amount: 900,
        renewal_amount: 900,
        currency: "USD",
      });
      await api(world.seller.admin, "POST", `/v1/plans/${monthly.body.id}/provider-prices`, {
        connection_id: world.connection,
        kind: "new",
        amount: 900,
        currency: "USD",
        external_product_id: product("month"),
      });
      const bought = subscription(id.sub, {
        product: product(from),
        modifiedAt: "2028-01-31T10:00:00Z",
        periodEnd: oldEnd,
      });
      const buyer = { product: product(from), email: id.email, customerId: id.order };
      await deliverPolar(
        world.connection,
        event(
          "order.paid",
          order(id.order, { ...buyer, subscription: bought, createdAt: "2028-01-31T10:00:00Z" }),
        ),
      );
      const moved = {
        ...bought,
        product_id: product(to),
        modified_at: new Date(Date.parse(oldEnd) + 3_600_000).toISOString(),
      };
      providers.subs.set(id.sub, moved);
      await deliverPolar(world.connection, event("subscription.updated", moved));
      const late = order(`${id.order}_late`, {
        ...buyer,
        subscription: moved,
        reason: "subscription_cycle",
        createdAt: oldEnd,
      });
      await deliverPolar(world.connection, event("order.paid", late));
      await deliverPolar(world.connection, event("order.paid", late));
      expect(await licenseOfOrder(world.seller.sellerId, id.order)).toMatchObject({
        plan_id: to === "month" ? monthly.body.id : world.plan.id,
        paid_until: due,
      });
    },
  );

  it("rule-07: a charge for a product mapped to a lifetime plan adds the license's own period", async () => {
    const p = await purchase();
    const lifetime = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Lifetime",
      activation_limit: 1,
      interval: null,
      price_amount: 19900,
      currency: "USD",
    });
    const product = `prod-lifetime-${p.order}`;
    const mapping = await api(
      world.seller.admin,
      "POST",
      `/v1/plans/${lifetime.body.id}/provider-prices`,
      {
        connection_id: world.connection,
        kind: "new",
        amount: 19900,
        currency: "USD",
        external_product_id: product,
      },
    );
    expect(mapping.status, mapping.text).toBe(200);
    const cycle = order(`${p.order}_c1`, {
      product,
      subscription: { ...p.sub, product_id: product },
      reason: "subscription_cycle",
      createdAt: "2027-11-18T10:15:00Z",
    });
    await deliverPolar(world.connection, event("order.paid", cycle));
    expect(await licenseOfOrder(world.seller.sellerId, p.order)).toMatchObject({
      plan_id: world.plan.id,
      paid_until: "2028-11-18T10:15:00.000Z",
    });
  });

  it("rule-07: a cycle payment adds one interval to the later of paid_at and paid_until, once", async () => {
    const p = await purchase();
    const cycle = order(`${p.order}_c1`, {
      subscription: p.sub,
      reason: "subscription_cycle",
      createdAt: "2027-11-18T10:15:00Z",
    });
    await deliverPolar(world.connection, event("order.paid", cycle));
    expect((await licenseOfOrder(world.seller.sellerId, p.order)).paid_until).toBe(
      addInterval("2027-11-18T10:15:00.000Z", "year", 1),
    );
    await deliverPolar(world.connection, event("order.paid", cycle));
    expect(
      await rows("SELECT id FROM payments WHERE external_payment_id = ?", cycle.id),
    ).toHaveLength(1);
    expect((await licenseOfOrder(world.seller.sellerId, p.order)).paid_until).toBe(
      "2028-11-18T10:15:00.000Z",
    );
    const early = order(`${p.order}_c2`, {
      subscription: p.sub,
      reason: "subscription_cycle",
      createdAt: "2028-01-01T00:00:00Z",
    });
    await deliverPolar(world.connection, event("order.paid", early));
    expect((await licenseOfOrder(world.seller.sellerId, p.order)).paid_until).toBe(
      "2029-11-18T10:15:00.000Z",
    );
  });

  it("rule-05: a refund voids only its own period; a partial refund voids nothing", async () => {
    const p = await purchase();
    const cycle = order(`${p.order}_r1`, {
      subscription: p.sub,
      reason: "subscription_cycle",
      createdAt: "2027-11-18T10:00:00Z",
    });
    await deliverPolar(world.connection, event("order.paid", cycle));
    expect((await licenseOfOrder(world.seller.sellerId, p.order)).paid_until).toBe(
      "2028-11-18T10:00:00.000Z",
    );
    await deliverPolar(
      world.connection,
      event("order.refunded", { ...cycle, refunded_amount: 1000, refunded_tax_amount: 50 }),
    );
    expect((await licenseOfOrder(world.seller.sellerId, p.order)).paid_until).toBe(
      "2028-11-18T10:00:00.000Z",
    );
    await deliverPolar(
      world.connection,
      event("order.refunded", { ...cycle, refunded_amount: 4118, refunded_tax_amount: 782 }),
    );
    const license = await licenseOfOrder(world.seller.sellerId, p.order);
    expect(license.paid_until).toBe("2027-11-18T10:00:00.000Z");
    expect(license.disabled_at).toBeNull();
    expect(
      await rows(
        `SELECT r.amount, r.tax_amount, r.fee_amount, r.net_amount, r.tax_behavior
         FROM refunds r JOIN payments p ON p.id = r.payment_id
         WHERE p.connection_id = ? AND p.external_payment_id = ? ORDER BY r.amount`,
        world.connection,
        `${p.order}_r1`,
      ),
    ).toEqual([
      { amount: 1000, tax_amount: null, fee_amount: null, net_amount: null, tax_behavior: null },
      { amount: 3118, tax_amount: null, fee_amount: null, net_amount: null, tax_behavior: null },
    ]);
    const periods = await rows(
      "SELECT ends_at, voided_at IS NOT NULL AS voided FROM license_periods WHERE license_id = ? ORDER BY starts_at",
      license.id,
    );
    expect(periods).toEqual([
      { ends_at: "2027-11-18T10:00:00.000Z", voided: 0 },
      { ends_at: "2028-11-18T10:00:00.000Z", voided: 1 },
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-11-20T10:00:00.000Z"));
      const validation = await api(
        null,
        "POST",
        `/v1/products/${world.product.id}/licenses/validate`,
        {
          key: license.key,
        },
      );
      expect(validation.body).toMatchObject({ valid: false, status: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["paused", false],
    ["unpaid", false],
    ["incomplete", false],
    ["past_due", true],
  ])("rule-12: Polar status %s has grace eligibility %s", async (status, allowed) => {
    const purchased = await purchase();
    await deliverPolar(
      world.connection,
      event("subscription.updated", {
        ...purchased.sub,
        status,
        cancel_at_period_end: allowed,
        modified_at: "2027-11-20T10:00:00.000Z",
      }),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-11-20T10:00:00.000Z"));
      const validation = await api(
        null,
        "POST",
        `/v1/products/${world.product.id}/licenses/validate`,
        {
          key: purchased.license.key,
        },
      );
      expect(validation.body).toMatchObject({
        valid: allowed,
        status: allowed ? "valid" : "expired",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rule-05: does not grant grace after refunding a renewal that became lifetime", async () => {
    const p = await purchase();
    const cycle = order(`${p.order}_r1`, {
      subscription: p.sub,
      reason: "subscription_cycle",
      createdAt: "2027-11-18T10:00:00Z",
    });
    const plan = `/v1/plans/${world.plan.id}`;
    expect((await api(world.seller.admin, "PATCH", plan, { interval: null })).status).toBe(200);
    try {
      await deliverPolar(world.connection, event("order.paid", cycle));
      expect((await licenseOfOrder(world.seller.sellerId, p.order)).paid_until).toBeNull();
      await deliverPolar(
        world.connection,
        event("order.refunded", { ...cycle, refunded_amount: 4118 }),
      );
      const license = await licenseOfOrder(world.seller.sellerId, p.order);
      expect(license.paid_until).toBe("2027-11-18T10:00:00.000Z");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2027-11-20T10:00:00.000Z"));
      const validation = await api(
        null,
        "POST",
        `/v1/products/${world.product.id}/licenses/validate`,
        {
          key: license.key,
        },
      );
      expect(validation.body).toMatchObject({ valid: false, status: "expired" });
    } finally {
      vi.useRealTimers();
      await api(world.seller.admin, "PATCH", plan, { interval: "year" });
    }
  });

  it("rule-05: a cancellation for an older refunded renewal blocks grace when paid access ends", async () => {
    const purchased = await purchase();
    const cycle = (suffix: string, createdAt: string) =>
      order(`${purchased.order}_${suffix}`, {
        subscription: purchased.sub,
        reason: "subscription_cycle",
        createdAt,
      });
    const first = cycle("first", "2027-11-18T10:00:00.000Z");
    const second = cycle("second", "2028-11-18T10:00:00.000Z");
    await deliverPolar(world.connection, event("order.paid", first));
    await deliverPolar(world.connection, event("order.paid", second));
    await deliverPolar(
      world.connection,
      event("order.refunded", { ...first, refunded_amount: 4118 }),
    );
    const license = await licenseOfOrder(world.seller.sellerId, purchased.order);
    expect(license.paid_until).toBe("2029-11-18T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2029-11-20T10:00:00.000Z"));
      const validate = () =>
        api(null, "POST", `/v1/products/${world.product.id}/licenses/validate`, {
          key: license.key,
        });
      expect((await validate()).body).toMatchObject({ valid: false, status: "expired" });
      const cancelEvent = `refund-cancel:order:${first.id}:refunded:4118`;
      await env.DB.prepare(
        "UPDATE provider_events SET body = NULL WHERE connection_id = ? AND external_event_id = ?",
      )
        .bind(world.connection, cancelEvent)
        .run();
      expect((await validate()).body).toMatchObject({ valid: false, status: "expired" });
      await env.DB.prepare(
        "UPDATE provider_events SET status = 'failed', processed_at = NULL, updated_at = ? WHERE connection_id = ? AND external_event_id = ?",
      )
        .bind("2029-11-18T11:00:00.000Z", world.connection, cancelEvent)
        .run();
      await deliverPolar(
        world.connection,
        event("subscription.past_due", {
          ...purchased.sub,
          status: "past_due",
          modified_at: "2029-11-20T10:00:00.000Z",
        }),
      );
      expect((await validate()).body).toMatchObject({ valid: true, status: "valid" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rule-06: a refund of the first payment disables; a replayed payment never revives it", async () => {
    const p = await purchase();
    const first = order(p.order, { subscription: p.sub, email: p.email });
    await deliverPolar(
      world.connection,
      event("order.refunded", { ...first, refunded_amount: 4118 }),
    );
    expect((await licenseOfOrder(world.seller.sellerId, p.order)).disabled_reason).toBe("refund");
    await deliverPolar(world.connection, event("order.paid", first));
    expect((await licenseOfOrder(world.seller.sellerId, p.order)).disabled_reason).toBe("refund");
  });

  it("rule-05: queues one Polar revoke only after a full first payment refund commits", async () => {
    await purchase("2026-11-18T10:00:00Z", 4900);
    const p = await purchase();
    const first = order(p.order, { subscription: p.sub, email: p.email });
    const jobs = () =>
      rows<{ id: string; status: string; error: string | null }>(
        `SELECT id, status, error FROM provider_events WHERE connection_id = ?
          AND type = 'subscription.cancel_after_refund' AND json_extract(body, '$.subscriptionId') = ?`,
        world.connection,
        p.sub.id,
      );
    const revokes = () =>
      providers.calls.filter(
        (call) => call.method === "DELETE" && call.path.endsWith(`/v1/subscriptions/${p.sub.id}`),
      );
    await deliverPolar(
      world.connection,
      event("order.refunded", { ...first, refunded_amount: 1000 }),
    );
    expect(await jobs()).toEqual([]);
    const full = { ...first, refunded_amount: 4118 };
    await deliverPolar(world.connection, event("order.refunded", full));
    await deliverPolar(world.connection, event("order.refunded", full));
    expect((await licenseOfOrder(world.seller.sellerId, p.order)).disabled_reason).toBe("refund");
    expect(revokes()).toHaveLength(0);
    expect(await jobs()).toEqual([{ id: expect.any(String), status: "pending", error: null }]);
    const [job] = await jobs();
    if (!job) throw new Error("missing the cancellation job");
    providers.subs.set(p.sub.id, { ...p.sub, status: "unpaid" });
    providers.cancelFailures.set(p.sub.id, 403);
    await consumeEvents([job.id]);
    expect(await jobs()).toEqual([
      {
        id: job.id,
        status: "pending",
        error: expect.stringMatching(/403/),
      },
    ]);
    providers.cancelFailures.delete(p.sub.id);
    await consumeEvents([job.id, job.id]);
    expect(revokes()).toHaveLength(2);
    expect(providers.subs.get(p.sub.id)?.status).toBe("canceled");
    expect((await jobs())[0]?.status).toBe("processed");
  });

  it("rule-06: an older subscription snapshot never overwrites a newer one; ended stays ended", async () => {
    const p = await purchase();
    await deliverPolar(
      world.connection,
      event("subscription.canceled", {
        ...p.sub,
        status: "canceled",
        modified_at: "2026-12-01T00:00:00Z",
      }),
    );
    await deliverPolar(
      world.connection,
      event("subscription.updated", {
        ...p.sub,
        status: "active",
        modified_at: "2026-11-20T00:00:00Z",
      }),
    );
    expect(
      (
        await rows("SELECT status FROM subscriptions WHERE external_subscription_id = ?", p.sub.id)
      )[0].status,
    ).toBe("ended");
  });

  it("refunds out of order wait for their payment", async () => {
    const id = ids();
    const sub = subscription(id.sub, {});
    const paid = order(id.order, { subscription: sub, email: id.email });
    await postPolar(world.connection, event("order.refunded", { ...paid, refunded_amount: 4118 }));
    const [pending] = await rows(
      "SELECT id FROM provider_events WHERE connection_id = ? AND type = 'order.refunded' AND status = 'pending'",
      world.connection,
    );
    const result = await consumeEvents([pending.id]);
    expect(result.retryMessages).toHaveLength(1);
    await deliverPolar(world.connection, event("order.paid", paid));
    await consumeEvents([pending.id]);
    expect((await licenseOfOrder(world.seller.sellerId, id.order)).disabled_reason).toBe("refund");
  });
});

async function importedLicense(locked: number, paidUntil = "2026-12-20T00:00:00.000Z") {
  seq += 1;
  const licenseId = `lic_imported${seq}`;
  const customerId = `cus_imported${seq}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customerId,
      world.seller.sellerId,
      `renew${seq}@example.com`,
    ),
    env.DB.prepare(
      `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, paid_until, activation_limit, locked_renewal_amount, locked_renewal_currency, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'USD', 'lemonsqueezy')`,
    ).bind(
      licenseId,
      world.seller.sellerId,
      `IMPORTED-${seq}`,
      `IMPORTED-${seq}`,
      world.product.id,
      world.plan.id,
      customerId,
      paidUntil,
      locked,
    ),
    env.DB.prepare(
      "INSERT INTO license_periods (id, seller_id, license_id, starts_at, ends_at, created_at) VALUES (?, ?, ?, '2025-12-20T00:00:00.000Z', ?, '2026-11-01T00:00:00.000Z')",
    ).bind(`per_${licenseId.slice(4)}`, world.seller.sellerId, licenseId, paidUntil),
  ]);
  return { licenseId, customerId };
}

async function lsSubscription(
  licenseId: string,
  status: string,
  cancel: boolean,
  periodEnd = "2027-01-15T00:00:00.000Z",
) {
  seq += 1;
  await env.DB.prepare(
    "INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status, cancel_at_period_end, current_period_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      `sub_ls${seq}`,
      world.seller.sellerId,
      licenseId,
      world.lsConnection,
      `${700 + seq}`,
      status,
      cancel ? 1 : 0,
      periodEnd,
    )
    .run();
  return `${700 + seq}`;
}

describe("matchQueue.resolve", () => {
  async function queueMatch(provider = "Lemon Squeezy", previousId = "missing", status = "active") {
    const sub = subscription(ids().sub, { status });
    const migrated = event("subscription.migrated", sub, {
      provider,
      provider_subscription_id: previousId,
    });
    await deliverPolar(world.connection, migrated);
    const [item] = await rows(
      "SELECT id FROM match_queue WHERE connection_id = ? AND external_subscription_id = ?",
      world.connection,
      sub.id,
    );
    expect(item?.id).toMatch(/^mtq_/);
    return { sub, migrated, item: item.id as string, path: `/v1/match-queue/${item.id}/resolve` };
  }

  const findSubscription = (externalId: string) =>
    rows(
      "SELECT * FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
      world.connection,
      externalId,
    );

  it("rule-12: linking a queued unpaid subscription keeps its grace blocked", async () => {
    const { sub, path } = await queueMatch("Lemon Squeezy", "missing", "unpaid");
    const { licenseId } = await importedLicense(3900);
    expect(await findSubscription(sub.id)).toEqual([]);
    expect((await api(world.seller.admin, "POST", path, { license: licenseId })).status).toBe(200);
    const details = await api(world.seller.read, "GET", `/v1/licenses/${licenseId}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-23T00:00:00.000Z"));
      const validation = await api(
        null,
        "POST",
        `/v1/products/${world.product.id}/licenses/validate`,
        {
          key: details.body.key,
        },
      );
      expect(validation.body).toMatchObject({ valid: false, status: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["Lemon Squeezy", "Paddle Classic"])("links a queued %s migration", async (provider) => {
    const { licenseId } = await importedLicense(3900);
    const previousId = await lsSubscription(licenseId, "active", false);
    const [old] = await rows(
      "SELECT id FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
      world.lsConnection,
      previousId,
    );
    let connectionId = world.lsConnection;
    if (provider === "Paddle Classic") {
      connectionId = "con_matchpaddle_manual";
      await env.DB.prepare(
        "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES (?, ?, ?, 'paddle_classic', 'live', '{}')",
      )
        .bind(connectionId, world.seller.sellerId, world.brand.id)
        .run();
    }
    await env.DB.prepare(
      "UPDATE subscriptions SET license_id = NULL, connection_id = ? WHERE id = ?",
    )
      .bind(connectionId, old.id)
      .run();
    const { sub, item, path } = await queueMatch(provider, previousId);
    await env.DB.prepare("UPDATE subscriptions SET license_id = ? WHERE id = ?")
      .bind(licenseId, old.id)
      .run();
    expect(await findSubscription(sub.id)).toEqual([]);

    const resolved = await api(world.seller.admin, "POST", path, { license: licenseId });
    expect(resolved.status).toBe(200);
    expect(resolved.body).toMatchObject({
      id: item,
      candidates: [],
      resolved_license_id: licenseId,
      resolved_at: expect.any(String),
    });
    expect(await findSubscription(sub.id)).toMatchObject([
      {
        license_id: licenseId,
        migrated_from_id: old.id,
        status: "active",
        amount: 4900,
        currency: "USD",
      },
    ]);
  });

  it("links a later subscription snapshot and its unassigned payment, settling the chosen license", async () => {
    const { sub, migrated, path } = await queueMatch();
    const { licenseId, customerId } = await importedLicense(3900);
    const updated = { ...sub, amount: 5900 };
    providers.subs.set(sub.id, updated);
    await deliverPolar(world.connection, event("subscription.updated", updated));
    const [snapshot] = await findSubscription(sub.id);
    expect(snapshot).toMatchObject({ license_id: null, amount: 5900 });
    await env.DB.prepare(
      "UPDATE provider_events SET body = NULL WHERE connection_id = ? AND external_event_id = ?",
    )
      .bind(world.connection, migrated.id)
      .run();
    const paymentId = `pay_match${seq}`;
    await env.DB.prepare(
      `INSERT INTO payments (id, seller_id, connection_id, external_payment_id, external_subscription_id, kind, amount, currency, paid_at)
       VALUES (?, ?, ?, ?, ?, 'renewal', 5900, 'USD', '2026-12-20T00:00:00.000Z')`,
    )
      .bind(paymentId, world.seller.sellerId, world.connection, paymentId, sub.id)
      .run();

    const resolved = await api(world.seller.admin, "POST", path, { license: licenseId });
    expect(resolved.status).toBe(200);
    expect(await findSubscription(sub.id)).toMatchObject([
      { id: snapshot.id, license_id: licenseId, amount: 5900, migrated_from_id: null },
    ]);
    expect(
      await rows("SELECT license_id, customer_id FROM payments WHERE id = ?", paymentId),
    ).toEqual([{ license_id: licenseId, customer_id: customerId }]);
    expect(
      await rows("SELECT ends_at FROM license_periods WHERE payment_id = ?", paymentId),
    ).toEqual([{ ends_at: "2027-12-20T00:00:00.000Z" }]);
  });

  async function queuePaidMatch() {
    const match = await queueMatch();
    const { licenseId } = await importedLicense(3900);
    const id = ids();
    providers.subs.set(match.sub.id, match.sub);
    await deliverPolar(
      world.connection,
      event(
        "order.paid",
        order(id.order, {
          reason: "subscription_cycle",
          subscription: match.sub,
          email: id.email,
          customerId: id.order,
          createdAt: "2026-12-20T00:00:00Z",
        }),
      ),
    );
    const paymentLicense = () =>
      rows("SELECT license_id FROM payments WHERE external_payment_id = ?", id.order);
    return { ...match, licenseId, paymentLicense };
  }

  it("moves the next Polar charge only on the first link, even if paid time later changes", async () => {
    const { sub, path, licenseId, paymentLicense } = await queuePaidMatch();
    expect(await paymentLicense()).toEqual([{ license_id: null }]);
    expect(providers.calls).toEqual([]);

    const resolved = await api(world.seller.admin, "POST", path, { license: licenseId });
    expect(resolved.status, resolved.text).toBe(200);
    expect(await paymentLicense()).toEqual([{ license_id: licenseId }]);
    const paidUntil = "2027-12-20T00:00:00.000Z";
    expect(await rows("SELECT paid_until FROM licenses WHERE id = ?", licenseId)).toEqual([
      { paid_until: paidUntil },
    ]);
    expect(providers.calls).toEqual([
      {
        method: "PATCH",
        path: `sandbox-api.polar.sh/v1/subscriptions/${sub.id}`,
        body: { current_billing_period_end: paidUntil },
      },
    ]);

    const extended = await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/periods`, {
      interval: "month",
    });
    expect(extended.status, extended.text).toBe(200);
    expect(extended.body.paid_until).toBe("2028-01-20T00:00:00.000Z");
    providers.calls.length = 0;
    const repeated = await api(world.seller.admin, "POST", path, { license: licenseId });
    expect(repeated.status, repeated.text).toBe(200);
    expect(repeated.body).toEqual(resolved.body);
    expect(providers.calls).toEqual([]);
  });

  it("returns the saved link and credits the renewal when Polar cannot move the next charge", async () => {
    const { sub, item, path, licenseId, paymentLicense } = await queuePaidMatch();
    providers.spy.mockRejectedValueOnce(new Error("Polar request failed"));

    const resolved = await api(world.seller.admin, "POST", path, { license: licenseId });
    expect(providers.spy).toHaveBeenLastCalledWith(
      `https://sandbox-api.polar.sh/v1/subscriptions/${sub.id}`,
      expect.objectContaining({ method: "PATCH" }),
    );
    expect(resolved.status, resolved.text).toBe(200);
    expect(resolved.body).toMatchObject({
      id: item,
      resolved_license_id: licenseId,
      resolved_at: expect.any(String),
    });
    expect(await paymentLicense()).toEqual([{ license_id: licenseId }]);
    expect(await rows("SELECT paid_until FROM licenses WHERE id = ?", licenseId)).toEqual([
      { paid_until: "2027-12-20T00:00:00.000Z" },
    ]);
  });

  it("rule-18: replaying a migrated event leaves its resolved item closed", async () => {
    const { sub, migrated, item, path } = await queueMatch();
    const { licenseId } = await importedLicense(3900);
    const resolved = await api(world.seller.admin, "POST", path, { license: licenseId });
    expect(resolved.status, resolved.text).toBe(200);
    const [{ id: eventId }] = await rows(
      "SELECT id FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
      world.connection,
      migrated.id,
    );
    const replay = await api(world.seller.admin, "POST", `/v1/provider-events/${eventId}/replay`);
    expect(replay.status, replay.text).toBe(200);
    expect((await consumeEvents([eventId])).retryMessages).toEqual([]);
    expect(
      await rows(
        "SELECT id, resolved_license_id, resolved_at FROM match_queue WHERE connection_id = ? AND external_subscription_id = ?",
        world.connection,
        sub.id,
      ),
    ).toEqual([
      { id: item, resolved_license_id: licenseId, resolved_at: resolved.body.resolved_at },
    ]);
  });

  it("returns the same item on repeat without writing a subscription or changing its timestamp", async () => {
    const { sub, path } = await queueMatch();
    const { licenseId } = await importedLicense(3900);
    const first = await api(world.seller.admin, "POST", path, { license: licenseId });
    expect(first.status).toBe(200);
    await env.DB.prepare(
      "UPDATE subscriptions SET updated_at = ? WHERE external_subscription_id = ? AND connection_id = ?",
    )
      .bind("2026-01-01T00:00:00.000Z", sub.id, world.connection)
      .run();
    const before = await findSubscription(sub.id);
    expect(before).toHaveLength(1);

    const repeated = await api(world.seller.admin, "POST", path, { license: licenseId });
    expect(repeated.status).toBe(200);
    expect(repeated.body).toEqual(first.body);
    expect(await findSubscription(sub.id)).toEqual(before);
  });

  it("refuses a different license after resolving the item", async () => {
    const { sub, path } = await queueMatch();
    const { licenseId } = await importedLicense(3900);
    const other = await importedLicense(3900);
    expect((await api(world.seller.admin, "POST", path, { license: licenseId })).status).toBe(200);
    const before = await findSubscription(sub.id);

    const refused = await api(world.seller.admin, "POST", path, { license: other.licenseId });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: "conflict",
      message: "This subscription is already linked to another license",
    });
    expect(await findSubscription(sub.id)).toEqual(before);
  });

  it("refuses when the existing subscription renews another license", async () => {
    const { sub, item, path } = await queueMatch();
    const { licenseId } = await importedLicense(3900);
    const other = await importedLicense(3900);
    await deliverPolar(world.connection, event("subscription.updated", sub));
    await env.DB.prepare(
      "UPDATE subscriptions SET license_id = ? WHERE external_subscription_id = ? AND connection_id = ?",
    )
      .bind(other.licenseId, sub.id, world.connection)
      .run();

    const refused = await api(world.seller.admin, "POST", path, { license: licenseId });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe("This subscription already renews another license");
    expect(await findSubscription(sub.id)).toMatchObject([{ license_id: other.licenseId }]);
    expect(await rows("SELECT resolved_at FROM match_queue WHERE id = ?", item)).toEqual([
      { resolved_at: null },
    ]);
  });

  it.each([
    {
      status: "active",
      cancel: false,
      message:
        "This license already has a subscription that will charge again. Cancel it first or pick another license",
    },
    {
      status: "past_due",
      cancel: true,
      message:
        "The provider is still retrying a payment on this license. Settle that subscription first or pick another license",
    },
    {
      status: "paused",
      cancel: true,
      message:
        "A paused subscription on this license can still resume. Cancel it first or pick another license",
    },
  ])(
    "rule-10: refuses another $status subscription with cancel_at_period_end=$cancel",
    async ({ status, cancel, message }) => {
      const { sub, item, path } = await queueMatch();
      const { licenseId } = await importedLicense(3900);
      await lsSubscription(licenseId, status, cancel);

      const refused = await api(world.seller.admin, "POST", path, { license: licenseId });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatchObject({ code: "conflict", message });
      expect(await findSubscription(sub.id)).toEqual([]);
      expect(await rows("SELECT resolved_at FROM match_queue WHERE id = ?", item)).toEqual([
        { resolved_at: null },
      ]);
    },
  );

  it("rule-10: resolves when the other subscription's connection closes before its next charge", async () => {
    const { sub, path } = await queueMatch();
    const { licenseId } = await importedLicense(3900);
    await lsSubscription(licenseId, "active", false, "2027-05-01T00:00:00.000Z");
    const statePath = `/v1/connections/${world.lsConnection}/state`;
    try {
      const legacy = await api(world.seller.admin, "PUT", statePath, {
        state: "legacy",
        closes_at: "2027-03-31T00:00:00.000Z",
      });
      expect(legacy.status, legacy.text).toBe(200);
      const resolved = await api(world.seller.admin, "POST", path, { license: licenseId });
      expect(resolved.status, resolved.text).toBe(200);
      expect(await findSubscription(sub.id)).toMatchObject([{ license_id: licenseId }]);
    } finally {
      await api(world.seller.admin, "PUT", statePath, { state: "active", closes_at: null });
    }
  });

  it("rule-10: refuses another PayPal subscription that will charge before its connection closes", async () => {
    const { sub, item, path } = await queueMatch();
    const { licenseId } = await importedLicense(3900);
    const other = await lsSubscription(licenseId, "active", false, "2027-02-01T00:00:00.000Z");
    await env.DB.prepare(
      "UPDATE subscriptions SET payment_method = 'paypal' WHERE connection_id = ? AND external_subscription_id = ?",
    )
      .bind(world.lsConnection, other)
      .run();
    const statePath = `/v1/connections/${world.lsConnection}/state`;
    try {
      const legacy = await api(world.seller.admin, "PUT", statePath, {
        state: "legacy",
        closes_at: "2027-03-31T00:00:00.000Z",
      });
      expect(legacy.status, legacy.text).toBe(200);
      const refused = await api(world.seller.admin, "POST", path, { license: licenseId });
      expect(refused.status, refused.text).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: "conflict",
        message:
          "This license already has a subscription that will charge again. Cancel it first or pick another license",
      });
      expect(await findSubscription(sub.id)).toEqual([]);
      expect(
        await rows("SELECT resolved_license_id, resolved_at FROM match_queue WHERE id = ?", item),
      ).toEqual([{ resolved_license_id: null, resolved_at: null }]);
    } finally {
      await api(world.seller.admin, "PUT", statePath, { state: "active", closes_at: null });
    }
  });

  it("rule-10: resolves only one of two simultaneous charging subscriptions for the same license", async () => {
    const matches = [await queueMatch(), await queueMatch()] as const;
    const { licenseId } = await importedLicense(3900);
    const results = await Promise.all(
      matches.map(({ path }) => api(world.seller.admin, "POST", path, { license: licenseId })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results[0]?.status === 200 ? 0 : 1;
    const loser = winner === 0 ? 1 : 0;
    expect(await findSubscription(matches[winner].sub.id)).toMatchObject([
      { license_id: licenseId },
    ]);
    expect(await findSubscription(matches[loser].sub.id)).toEqual([]);
    expect(
      await rows("SELECT resolved_at FROM match_queue WHERE id = ?", matches[loser].item),
    ).toEqual([{ resolved_at: null }]);
  });

  it("refuses a read key and hides the item from another seller", async () => {
    const { item, path } = await queueMatch();
    const { licenseId } = await importedLicense(3900);
    const other = await seedSeller();
    expect((await api(world.seller.read, "POST", path, { license: licenseId })).status).toBe(403);
    const refused = await api(other.admin, "POST", path, { license: licenseId });
    expect(refused.status).toBe(404);
    expect(refused.body.error).toMatchObject({
      code: "not_found",
      message: `No match item "${item}"`,
    });
  });

  it.each([null, "invalid JSON"])(
    "refuses when the stored subscription body is %s",
    async (body) => {
      const { sub, migrated, item, path } = await queueMatch();
      const { licenseId } = await importedLicense(3900);
      await env.DB.prepare(
        "UPDATE provider_events SET body = ? WHERE connection_id = ? AND external_event_id = ?",
      )
        .bind(body, world.connection, migrated.id)
        .run();

      const refused = await api(world.seller.admin, "POST", path, { license: licenseId });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: "conflict",
        message:
          "Ownkey has no copy of this subscription yet. It can be linked after the provider sends its next update for it",
      });
      expect(await findSubscription(sub.id)).toEqual([]);
      expect(await rows("SELECT resolved_at FROM match_queue WHERE id = ?", item)).toEqual([
        { resolved_at: null },
      ]);
    },
  );
});

describe("subscription.migrated", () => {
  const paddleConnection = "con_matchpaddle";

  beforeAll(async () => {
    await env.DB.prepare(
      "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES (?, ?, ?, 'paddle_classic', 'live', '{}')",
    )
      .bind(paddleConnection, world.seller.sellerId, world.brand.id)
      .run();
  });

  async function predecessor(licenseId: string, provider: string) {
    const previousId = await lsSubscription(licenseId, "active", false);
    const connection = provider === "Paddle Classic" ? paddleConnection : world.lsConnection;
    const [old] = await rows(
      "UPDATE subscriptions SET connection_id = ? WHERE connection_id = ? AND external_subscription_id = ? RETURNING id",
      connection,
      world.lsConnection,
      previousId,
    );
    return { id: old.id, previousId };
  }

  function migration(provider: string, previousId: string) {
    const sub = subscription(ids().sub, {});
    return {
      sub,
      message: event("subscription.migrated", sub, {
        provider,
        provider_subscription_id: previousId,
      }),
    };
  }

  const matches = (subId: string, connection = world.connection) =>
    rows(
      "SELECT id, reason, candidates, resolved_at FROM match_queue WHERE connection_id = ? AND external_subscription_id = ?",
      connection,
      subId,
    );

  const links = (subId: string, connection = world.connection) =>
    rows(
      "SELECT license_id, migrated_from_id FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
      connection,
      subId,
    );

  const eventId = async (externalId: string) =>
    (
      await rows(
        "SELECT id FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
        world.connection,
        externalId,
      )
    )[0].id;

  it.each(["Paddle Classic", "Lemon Squeezy", "lemon_squeezy"])(
    "rule-10: links an active %s predecessor when the other subscription is set to cancel",
    async (provider) => {
      const { licenseId } = await importedLicense(3900);
      const old = await predecessor(licenseId, provider);
      await lsSubscription(licenseId, "active", true);
      const { sub, message } = migration(provider, old.previousId);

      expect((await deliverPolar(world.connection, message))?.retryMessages).toEqual([]);
      expect(await links(sub.id)).toEqual([{ license_id: licenseId, migrated_from_id: old.id }]);
      expect(await matches(sub.id)).toEqual([]);
    },
  );

  it.each([true, false])(
    "renews the original Lemon entitlement after migration (link first: %s)",
    async (linkFirst) => {
      const { licenseId } = await importedLicense(3900);
      const old = await predecessor(licenseId, "Lemon Squeezy");
      const { sub, message } = migration("lemon_squeezy", old.previousId);
      const oldKeyId = String(Number(old.previousId) + 3000);
      const [license] = await rows("SELECT key, paid_until FROM licenses WHERE id = ?", licenseId);
      const url = "https://legacy.example.com/";
      const path = `/v1/products/${world.product.id}/licenses`;
      expect(
        (await api(null, "POST", `${path}/activate`, { key: license.key, site_url: url })).status,
      ).toBe(200);
      const [legacy] = await rows(
        "UPDATE activations SET instance_id = 'lemon-legacy-instance' WHERE license_id = ? RETURNING *",
        licenseId,
      );
      expect(legacy.instance_id).toBe("lemon-legacy-instance");

      async function lemon(name: string, type: string, id: string, attributes: Json) {
        expect(
          (await post(world.lsConnection, webhookBody(name, type, id, attributes))).status,
        ).toBe(200);
        expect((await drain(world.lsConnection)).retryMessages).toEqual([]);
      }
      async function link() {
        expect((await deliverPolar(world.connection, message))?.retryMessages).toEqual([]);
        expect(await links(sub.id)).toEqual([{ license_id: licenseId, migrated_from_id: old.id }]);
      }
      if (linkFirst) await link();
      await lemon(
        "subscription_cancelled",
        "subscriptions",
        old.previousId,
        lemonSubscription(old.previousId, {
          status: "cancelled",
          endsAt: license.paid_until,
          updatedAt: "2026-11-28T00:00:00Z",
        }),
      );
      const predecessorRow = () =>
        rows("SELECT status, current_period_end FROM subscriptions WHERE id = ?", old.id);
      expect(await predecessorRow()).toEqual([
        { status: "canceled", current_period_end: license.paid_until },
      ]);
      if (!linkFirst) await link();

      await lemon(
        "subscription_expired",
        "subscriptions",
        old.previousId,
        lemonSubscription(old.previousId, {
          status: "expired",
          endsAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
        }),
      );
      await lemon(
        "license_key_updated",
        "license-keys",
        oldKeyId,
        licenseKey({
          key: license.key,
          disabled: true,
          limit: 9,
        }),
      );
      expect(await predecessorRow()).toEqual([
        {
          status: "ended",
          current_period_end: "2026-12-01T00:00:00.000Z",
        },
      ]);
      expect(
        await rows(
          "SELECT paid_until, disabled_at, activation_limit FROM licenses WHERE id = ?",
          licenseId,
        ),
      ).toEqual([{ paid_until: license.paid_until, disabled_at: null, activation_limit: 1 }]);
      expect(await rows("SELECT * FROM activations WHERE license_id = ?", licenseId)).toEqual([
        legacy,
      ]);
      expect(
        await rows(
          `SELECT status FROM provider_events WHERE connection_id = ?
           AND json_extract(body, '$.data.id') IN (?, ?)`,
          world.lsConnection,
          old.previousId,
          oldKeyId,
        ),
      ).toEqual([{ status: "processed" }, { status: "processed" }, { status: "processed" }]);

      const foreignKey = "POLAR-GENERATED-KEY";
      const renewal = ids();
      const paid = order(renewal.order, {
        reason: "subscription_cycle",
        subscription: sub,
        createdAt: "2026-12-20T00:00:00Z",
        metadata: { license_key: foreignKey, instance_id: "polar-generated-instance" },
      });
      await deliverPolar(world.connection, event("order.paid", paid));
      await deliverPolar(
        world.connection,
        event("benefit_grant.created", {
          benefit_type: "license_keys",
          properties: { key: foreignKey, activation_id: "polar-generated-instance" },
        }),
      );
      expect(
        await rows(
          "SELECT license_id, kind FROM payments WHERE external_payment_id = ?",
          renewal.order,
        ),
      ).toEqual([{ license_id: licenseId, kind: "renewal" }]);
      expect(
        await rows(
          "SELECT id, key, paid_until, disabled_at FROM licenses WHERE id = ? OR key = ?",
          licenseId,
          foreignKey,
        ),
      ).toEqual([
        {
          id: licenseId,
          key: license.key,
          paid_until: "2027-12-20T00:00:00.000Z",
          disabled_at: null,
        },
      ]);
      expect(
        await rows(
          "SELECT * FROM activations WHERE license_id = ? OR instance_id = 'polar-generated-instance'",
          licenseId,
        ),
      ).toEqual([legacy]);
      expect(
        (await api(null, "POST", `${path}/activate`, { key: foreignKey, site_url: url })).status,
      ).toBe(404);

      await deliverPolar(
        world.connection,
        event("subscription.revoked", {
          ...sub,
          status: "canceled",
          modified_at: "2026-12-21T00:00:00Z",
        }),
      );
      const detail = await api(world.seller.read, "GET", `/v1/licenses/${licenseId}`);
      expect(detail.body.renewal).toEqual({ renewable: true, reason: null });
    },
  );

  it("links a newer unassigned subscription snapshot without replacing its billing data", async () => {
    const { licenseId } = await importedLicense(3900);
    const provider = "Lemon Squeezy";
    const old = await predecessor(licenseId, provider);
    const { sub, message } = migration(provider, old.previousId);
    const newer = { ...sub, amount: 5900, modified_at: "2027-01-01T00:00:00Z" };
    await deliverPolar(world.connection, event("subscription.updated", newer));
    expect(await links(sub.id)).toEqual([{ license_id: null, migrated_from_id: null }]);

    expect((await deliverPolar(world.connection, message))?.retryMessages).toEqual([]);
    expect(await links(sub.id)).toEqual([{ license_id: licenseId, migrated_from_id: old.id }]);
    expect(
      await rows(
        "SELECT amount FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
        world.connection,
        sub.id,
      ),
    ).toEqual([{ amount: 5900 }]);
  });

  it.each([
    ["Paddle Classic", "active"],
    ["Lemon Squeezy", "active"],
    ["Lemon Squeezy", "past_due"],
    ["Lemon Squeezy", "paused"],
  ])("rule-10: queues a %s migration when another subscription is %s", async (provider, status) => {
    const { licenseId } = await importedLicense(3900);
    const old = await predecessor(licenseId, provider);
    await lsSubscription(licenseId, status, false);
    const { sub, message } = migration(provider, old.previousId);

    expect((await deliverPolar(world.connection, message))?.retryMessages).toEqual([]);
    expect(await links(sub.id)).toEqual([]);
    const queued = await matches(sub.id);
    expect(queued).toEqual([
      {
        id: expect.any(String),
        reason: "subscription_conflict",
        candidates: JSON.stringify([licenseId]),
        resolved_at: null,
      },
    ]);
    expect(
      (
        await api(world.seller.admin, "POST", `/v1/match-queue/${queued[0].id}/resolve`, {
          license: licenseId,
        })
      ).status,
    ).toBe(409);
    expect(await deliverPolar(world.connection, message)).toBeNull();
    expect(await matches(sub.id)).toEqual(queued);
  });

  it.each(["subscription_conflict", "no_match"])(
    "keeps newer unassigned billing data after resolving %s",
    async (reason) => {
      const { licenseId } = await importedLicense(3900);
      const provider = "Lemon Squeezy";
      const old = await predecessor(licenseId, provider);
      await lsSubscription(licenseId, "active", false);
      const sub = subscription(ids().sub, {});
      await deliverPolar(world.connection, event("subscription.updated", sub));
      expect(await links(sub.id)).toEqual([{ license_id: null, migrated_from_id: null }]);

      const newer = {
        ...sub,
        amount: 5900,
        status: "past_due",
        modified_at: "2027-01-01T00:00:00Z",
      };
      const message = event("subscription.migrated", newer, {
        provider,
        provider_subscription_id: reason === "no_match" ? "missing" : old.previousId,
      });
      expect((await deliverPolar(world.connection, message))?.retryMessages).toEqual([]);
      expect(await links(sub.id)).toEqual([{ license_id: null, migrated_from_id: null }]);
      const [queued] = await matches(sub.id);
      expect(queued).toMatchObject({ reason, resolved_at: null });

      await env.DB.prepare(
        "UPDATE subscriptions SET cancel_at_period_end = 1 WHERE connection_id = ? AND license_id = ?",
      )
        .bind(world.lsConnection, licenseId)
        .run();
      expect(
        (
          await api(world.seller.admin, "POST", `/v1/match-queue/${queued.id}/resolve`, {
            license: licenseId,
          })
        ).status,
      ).toBe(200);
      expect(
        await rows(
          "SELECT license_id, migrated_from_id, amount, status FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
          world.connection,
          sub.id,
        ),
      ).toEqual([
        {
          license_id: licenseId,
          migrated_from_id: reason === "no_match" ? null : old.id,
          amount: 5900,
          status: "past_due",
        },
      ]);
    },
  );

  it("rule-10: retries a changed snapshot and links when the competitor still will not charge", async () => {
    const { licenseId } = await importedLicense(3900);
    const provider = "Lemon Squeezy";
    const old = await predecessor(licenseId, provider);
    const competitor = await lsSubscription(licenseId, "active", true);
    const { sub, message } = migration(provider, old.previousId);
    expect((await postPolar(world.connection, message)).status).toBe(200);
    const id = await eventId(message.id);

    const batch = env.DB.batch.bind(env.DB);
    const beforeCommit = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
      await env.DB.prepare(
        "UPDATE subscriptions SET updated_at = ? WHERE connection_id = ? AND external_subscription_id = ?",
      )
        .bind("2027-01-01T00:00:00Z", world.lsConnection, competitor)
        .run();
      return batch(statements);
    });
    try {
      expect((await consumeEvents([id])).retryMessages).toHaveLength(1);
    } finally {
      beforeCommit.mockRestore();
    }
    expect(await matches(sub.id)).toEqual([]);
    expect(await links(sub.id)).toEqual([]);
    expect((await consumeEvents([id])).retryMessages).toEqual([]);
    expect(await links(sub.id)).toEqual([{ license_id: licenseId, migrated_from_id: old.id }]);
    expect(await matches(sub.id)).toEqual([]);
  });

  it("rule-10: retries a changed snapshot and queues a competing charge", async () => {
    const { licenseId } = await importedLicense(3900);
    const provider = "Lemon Squeezy";
    const old = await predecessor(licenseId, provider);
    const first = migration(provider, old.previousId);
    const second = migration(provider, old.previousId);
    expect((await postPolar(world.connection, first.message)).status).toBe(200);
    expect((await postPolar(world.connection, second.message)).status).toBe(200);
    const firstId = await eventId(first.message.id);
    const secondId = await eventId(second.message.id);

    const batch = env.DB.batch.bind(env.DB);
    const beforeCommit = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
      expect((await consumeEvents([secondId])).retryMessages).toEqual([]);
      return batch(statements);
    });
    try {
      expect((await consumeEvents([firstId])).retryMessages).toHaveLength(1);
    } finally {
      beforeCommit.mockRestore();
    }
    expect(await links(second.sub.id)).toEqual([
      { license_id: licenseId, migrated_from_id: old.id },
    ]);
    expect(await links(first.sub.id)).toEqual([]);
    expect(await matches(first.sub.id)).toEqual([]);
    expect((await consumeEvents([firstId])).retryMessages).toEqual([]);
    expect(await links(first.sub.id)).toEqual([]);
    const queued = await matches(first.sub.id);
    expect(queued).toMatchObject([
      {
        reason: "subscription_conflict",
        candidates: JSON.stringify([licenseId]),
        resolved_at: null,
      },
    ]);

    await deliverPolar(
      world.connection,
      event("subscription.canceled", {
        ...second.sub,
        cancel_at_period_end: true,
        modified_at: "2027-01-01T00:00:00Z",
      }),
    );
    expect(
      (await api(world.seller.admin, "POST", `/v1/provider-events/${firstId}/replay`)).status,
    ).toBe(200);
    expect((await consumeEvents([firstId])).retryMessages).toEqual([]);
    expect(await matches(first.sub.id)).toEqual(queued);
    expect(await links(first.sub.id)).toEqual([]);

    expect(
      (
        await api(world.seller.admin, "POST", `/v1/match-queue/${queued[0].id}/resolve`, {
          license: licenseId,
        })
      ).status,
    ).toBe(200);
    expect(await links(first.sub.id)).toEqual([
      { license_id: licenseId, migrated_from_id: old.id },
    ]);
  });

  it("does not use a predecessor belonging to another seller", async () => {
    const { licenseId } = await importedLicense(3900);
    const provider = "Paddle Classic";
    const old = await predecessor(licenseId, provider);
    const other = await seedPolarWorld();
    const { sub, message } = migration(provider, old.previousId);

    expect((await deliverPolar(other.connection, message))?.retryMessages).toEqual([]);
    expect(await links(sub.id, other.connection)).toEqual([]);
    expect(await matches(sub.id, other.connection)).toMatchObject([
      { reason: "no_match", candidates: "[]", resolved_at: null },
    ]);
  });
});

describe("renewal checkouts", () => {
  it.each([
    { state: "lapsed without migration", end: "2026-11-18", renewedUntil: "2027-11-30" },
    { state: "canceled after migration", end: "2027-03-20", renewedUntil: "2028-03-20" },
  ])(
    "renews an unmapped Lemon tier on the same terms ($state)",
    async ({ state, end, renewedUntil }) => {
      const plan = await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name: " personal ",
        activation_limit: 5,
        interval: "year",
        renewal_amount: 3900,
        currency: "USD",
      });
      expect(plan.status, plan.text).toBe(200);
      const paidUntil = `${end}T00:00:00.000Z`;
      const { licenseId, customerId } = await importedLicense(3900, paidUntil);
      const [original] = await rows(
        "UPDATE licenses SET plan_id = ?, activation_limit = 5 WHERE id = ? RETURNING key",
        plan.body.id,
        licenseId,
      );
      const path = `/v1/licenses/${licenseId}/renewal-checkout`;
      const old = await lsSubscription(licenseId, "ended", false, paidUntil);
      if (state === "canceled after migration") {
        const migrated = subscription(ids().sub, { amount: 4900, periodEnd: paidUntil });
        await deliverPolar(
          world.connection,
          event("subscription.migrated", migrated, {
            provider: "lemon_squeezy",
            provider_subscription_id: old,
          }),
        );
        expect((await api(world.seller.admin, "POST", path)).body.error?.code).toBe(
          "not_renewable",
        );
        await deliverPolar(
          world.connection,
          event("subscription.canceled", {
            ...migrated,
            status: "canceled",
            cancel_at_period_end: true,
            modified_at: "2026-11-29T00:00:00Z",
          }),
        );
      }

      const session = await api(world.seller.admin, "POST", `/v1/customers/${customerId}/sessions`);
      const buyerPath = `/v1/account/licenses/${licenseId}/renew`;
      const attempts = await Promise.all([
        api(session.body.token, "POST", buyerPath),
        api(session.body.token, "POST", buyerPath),
      ]);
      const buyerCheckout = attempts.find((response) => response.status === 200);
      expect(buyerCheckout).toBeDefined();
      for (const response of attempts) {
        if (response.status === 200) expect(response.body.url).toBe(buyerCheckout?.body.url);
        else expect(response.body.error?.code).toBe("checkout_pending");
      }
      const result = await api(world.seller.admin, "POST", path);
      expect(result.status, result.text).toBe(200);
      expect(result.body).toMatchObject({
        license_id: licenseId,
        plan_id: plan.body.id,
        kind: "renewal",
        amount: 3900,
        currency: "USD",
      });
      expect(result.body.url).toBe(buyerCheckout?.body.url);
      await rows(
        "UPDATE checkouts SET expires_at = ? WHERE id = ?",
        new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        result.body.id,
      );
      expect((await api(session.body.token, "POST", buyerPath)).body.url).toBe(result.body.url);
      const setPrice = (amount: number) =>
        api(world.seller.admin, "PUT", `/v1/licenses/${licenseId}/locked-price`, {
          amount,
          currency: "USD",
        });
      expect((await setPrice(4200)).status).toBe(200);
      expect((await api(session.body.token, "POST", buyerPath)).body.error?.code).toBe(
        "checkout_pending",
      );
      expect((await setPrice(3900)).status).toBe(200);
      const [oldCheckout] = await rows(
        "UPDATE checkouts SET expires_at = '2026-01-01T00:00:00.000Z' WHERE id = ? RETURNING external_checkout_id",
        result.body.id,
      );
      providers.checkoutDetails.set(oldCheckout.external_checkout_id, { status: "confirmed" });
      expect((await api(session.body.token, "POST", buyerPath)).body.error?.code).toBe(
        "checkout_pending",
      );
      expect(providers.calls.filter((call) => call.path.endsWith("/v1/checkouts/"))).toMatchObject([
        {
          body: {
            products: ["prod-personal-1"],
            metadata: { ownkey_checkout_id: result.body.id },
            prices: { "prod-personal-1": [{ price_amount: 3900, price_currency: "usd" }] },
            allow_discount_codes: false,
          },
        },
      ]);
      expect(
        providers.calls.find((call) => call.path.endsWith("/v1/checkouts/"))?.body.metadata,
      ).not.toHaveProperty("ownkey_checkout_offers");

      const id = ids();
      const metadata = { ownkey_checkout_id: result.body.id };
      const sub = subscription(id.sub, { metadata, amount: 3900 });
      providers.subs.set(id.sub, sub);
      await deliverPolar(world.connection, event("subscription.updated", sub));
      const tier = await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name: "Agency renewal fixture",
        activation_limit: 20,
        interval: "year",
        renewal_amount: 5900,
        currency: "USD",
      });
      expect(tier.status, tier.text).toBe(200);
      const otherProduct = `prod-agency-${id.sub}`;
      const mappedTier = await api(
        world.seller.admin,
        "POST",
        `/v1/plans/${tier.body.id}/provider-prices`,
        {
          connection_id: world.connection,
          kind: "new",
          amount: 5900,
          currency: "USD",
          interval: "year",
          interval_count: 1,
          external_product_id: otherProduct,
          external_price_id: `price-agency-${id.sub}`,
        },
      );
      expect(mappedTier.status, mappedTier.text).toBe(200);
      const change = event("subscription.updated", {
        ...sub,
        product_id: otherProduct,
        modified_at: "2026-12-02T00:00:00Z",
      });
      expect((await deliverPolar(world.connection, change))?.retryMessages).toHaveLength(1);
      const paid = order(id.order, {
        subscription: sub,
        externalId: customerId,
        createdAt: "2026-11-30T00:00:00Z",
        net: 3900,
      });
      await deliverPolar(
        world.connection,
        event("order.paid", { ...paid, id: ids().order, product_id: "other-polar-product" }),
      );
      expect(await rows("SELECT id FROM payments WHERE checkout_id = ?", result.body.id)).toEqual(
        [],
      );
      await deliverPolar(world.connection, event("order.paid", paid));
      await deliverPolar(world.connection, event("order.paid", paid));
      await deliverPolar(
        world.connection,
        event("subscription.updated", {
          ...providers.subs.get(id.sub),
          metadata: {},
          modified_at: "2026-12-01T00:00:00Z",
        }),
      );

      expect(await licenseOfOrder(world.seller.sellerId, id.order)).toBeNull();
      expect(
        await rows(
          `SELECT key, plan_id, activation_limit, locked_renewal_amount, locked_renewal_currency,
           paid_until FROM licenses WHERE id = ?`,
          licenseId,
        ),
      ).toEqual([
        {
          key: original.key,
          plan_id: plan.body.id,
          activation_limit: 5,
          locked_renewal_amount: 3900,
          locked_renewal_currency: "USD",
          paid_until: `${renewedUntil}T00:00:00.000Z`,
        },
      ]);
      expect(
        await rows("SELECT kind, license_id FROM payments WHERE checkout_id = ?", result.body.id),
      ).toEqual([{ kind: "renewal", license_id: licenseId }]);
      expect(
        await rows(
          "SELECT license_id FROM subscriptions WHERE external_subscription_id = ?",
          id.sub,
        ),
      ).toEqual([{ license_id: licenseId }]);
      const blocked = await api(session.body.token, "POST", buyerPath);
      expect(blocked.body.error?.code).toBe("not_renewable");
      expect(providers.subs.get(id.sub)?.current_period_end).toBe(`${renewedUntil}T00:00:00.000Z`);
      expect((await deliverPolar(world.connection, change))?.retryMessages).toEqual([]);
      expect(
        await rows("SELECT plan_id, activation_limit FROM licenses WHERE id = ?", licenseId),
      ).toEqual([{ plan_id: tier.body.id, activation_limit: 20 }]);
    },
  );

  it("requires one equivalent cadence and provider-confirmed expiry to replace a renewal", async () => {
    const name = "Renewal fixture tier";
    const createPlan = async (count: number) => {
      const response = await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name,
        activation_limit: 5,
        interval: "year",
        interval_count: count,
        renewal_amount: 3900,
        currency: "USD",
      });
      expect(response.status, response.text).toBe(200);
      return response.body;
    };
    const mapPlan = async (count: number, sharedProduct?: string) => {
      const target = await createPlan(count);
      const id = ids().sub;
      const product = sharedProduct ?? `product-${id}`;
      const price = `price-${id}`;
      const response = await api(
        world.seller.admin,
        "POST",
        `/v1/plans/${target.id}/provider-prices`,
        {
          connection_id: world.connection,
          kind: "new",
          amount: 4900,
          currency: "USD",
          interval: "year",
          interval_count: count,
          external_product_id: product,
          external_price_id: price,
        },
      );
      expect(response.status, response.text).toBe(200);
      return { product, price };
    };
    const legacy = await createPlan(1);
    const { licenseId } = await importedLicense(3900);
    await rows("UPDATE licenses SET plan_id = ? WHERE id = ?", legacy.id, licenseId);
    const path = `/v1/licenses/${licenseId}/renewal-checkout`;
    const otherCadence = await mapPlan(2);
    expect((await api(world.seller.admin, "POST", path)).body.error?.code).toBe("plan_not_mapped");
    const mapped = await mapPlan(1, otherCadence.product);
    expect((await api(world.seller.admin, "POST", path)).body.error?.code).toBe(
      "ambiguous_plan_mapping",
    );
    await rows(
      "DELETE FROM provider_prices WHERE connection_id = ? AND external_price_id = ?",
      world.connection,
      otherCadence.price,
    );
    const first = await api(world.seller.admin, "POST", path);
    expect(first.status, first.text).toBe(200);
    await rows(
      "UPDATE provider_prices SET external_product_id = ? WHERE connection_id = ? AND external_price_id = ?",
      "product-remapped",
      world.connection,
      mapped.price,
    );
    expect((await api(world.seller.admin, "POST", path)).body.error?.code).toBe("checkout_pending");
    const [expired] = await rows(
      "UPDATE checkouts SET expires_at = '2026-01-01T00:00:00.000Z' WHERE id = ? RETURNING external_checkout_id",
      first.body.id,
    );
    providers.checkoutDetails.set(expired.external_checkout_id, { status: "expired" });
    const replacement = await api(world.seller.admin, "POST", path);
    expect(replacement.status, replacement.text).toBe(200);
    expect(replacement.body.url).not.toBe(first.body.url);
    await mapPlan(1);
    expect((await api(world.seller.admin, "POST", path)).body.error?.code).toBe(
      "ambiguous_plan_mapping",
    );
    expect(providers.calls.filter((call) => call.path.endsWith("/v1/checkouts/"))).toHaveLength(2);
  });

  it.each(["inclusive", "exclusive", "location", null])(
    "keeps exact checkout prices with a recorded %s tax policy",
    async (policy) => {
      const { licenseId } = await importedLicense(3911);
      await env.DB.prepare("UPDATE licenses SET locked_renewal_currency = 'KWD' WHERE id = ?")
        .bind(licenseId)
        .run();
      const storedPolicy = env.DB.prepare("UPDATE connections SET tax_behavior = ? WHERE id = ?");
      await storedPolicy.bind(policy, world.connection).run();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const renewal = await api(
          world.seller.admin,
          "POST",
          `/v1/licenses/${licenseId}/renewal-checkout`,
        );
        const purchase = await api(
          world.seller.admin,
          "POST",
          `/v1/plans/${world.plan.id}/checkouts`,
          {
            email: "price-fixture@example.com",
          },
        );
        expect(renewal.status, renewal.text).toBe(200);
        expect(purchase.status, purchase.text).toBe(200);
        expect(renewal.body).toMatchObject({ kind: "renewal", amount: 3911, currency: "KWD" });
        expect(purchase.body).toMatchObject({ kind: "new", amount: 4900, currency: "USD" });
        const [{ external_product_id: product }] = await rows(
          "SELECT external_product_id FROM provider_prices WHERE plan_id = ? AND connection_id = ? AND kind = 'new'",
          world.plan.id,
          world.connection,
        );
        expect(
          providers.calls.map(({ path, method, body }) => [path, method, body.prices]),
        ).toEqual([
          [
            "sandbox-api.polar.sh/v1/checkouts/",
            "POST",
            { [product]: [{ amount_type: "fixed", price_amount: 3911, price_currency: "kwd" }] },
          ],
          [
            "sandbox-api.polar.sh/v1/checkouts/",
            "POST",
            { [product]: [{ amount_type: "fixed", price_amount: 4900, price_currency: "usd" }] },
          ],
        ]);
        expect(providers.calls.every(({ body }) => !("tax_behavior" in body))).toBe(true);
        expect(
          await rows(
            "SELECT locked_renewal_amount, locked_renewal_currency FROM licenses WHERE id = ?",
            licenseId,
          ),
        ).toEqual([{ locked_renewal_amount: 3911, locked_renewal_currency: "KWD" }]);
        expect(warn).toHaveBeenCalledTimes(policy === "inclusive" ? 2 : 0);
        for (const [line] of warn.mock.calls) {
          expect(JSON.parse(String(line))).toMatchObject({
            level: "warn",
            msg: "Polar may deduct tax from the checkout price if inclusive tax applies",
            connectionId: world.connection,
          });
        }
      } finally {
        warn.mockRestore();
        await storedPolicy.bind(null, world.connection).run();
      }
    },
  );

  it("rule-08: a renewal checkout charges the locked price, whatever the plan's price is now", async () => {
    const { licenseId } = await importedLicense(3900);
    await api(world.seller.admin, "PATCH", `/v1/plans/${world.plan.id}`, {
      renewal_amount: 5900,
      price_amount: 5900,
    });
    const res = await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: "renewal",
      amount: 3900,
      currency: "USD",
      status: "open",
      license_id: licenseId,
    });
    const call = providers.calls.find((c) => c.path === "sandbox-api.polar.sh/v1/checkouts/");
    expect(call?.body).toMatchObject({
      products: [expect.stringMatching(/^prod-personal-/)],
      prices: {
        [call?.body.products[0]]: [
          { amount_type: "fixed", price_amount: 3900, price_currency: "usd" },
        ],
      },
      metadata: { ownkey_checkout_id: res.body.id },
      allow_discount_codes: false,
      external_customer_id: expect.stringMatching(/^cus_imported/),
    });
    expect(call?.body).not.toHaveProperty("discount_id");
    await api(world.seller.admin, "PATCH", `/v1/plans/${world.plan.id}`, {
      renewal_amount: 4900,
      price_amount: 4900,
    });
  });

  it("opens a checkout for the new plan after a plan change at the same price", async () => {
    const { licenseId } = await importedLicense(3900);
    const route = `/v1/licenses/${licenseId}/renewal-checkout`;
    const old = (await api(world.seller.admin, "POST", route)).body;
    const follow = async (checkout: Json) =>
      (
        await SELF.fetch(`${origin}${new URL(checkout.share_url).pathname}`, { redirect: "manual" })
      ).headers.get("location");
    expect(await follow(old)).toBe(old.url);

    const plan = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Monthly",
      activation_limit: 1,
      interval: "month",
      price_amount: 3900,
      renewal_amount: 3900,
      currency: "USD",
    });
    await api(world.seller.admin, "POST", `/v1/plans/${plan.body.id}/provider-prices`, {
      connection_id: world.connection,
      kind: "new",
      amount: 3900,
      currency: "USD",
      interval: "month",
      interval_count: 1,
      external_product_id: "prod-monthly",
      external_price_id: "price-monthly",
    });
    await env.DB.prepare("UPDATE licenses SET plan_id = ? WHERE id = ?")
      .bind(plan.body.id, licenseId)
      .run();
    expect(await follow(old)).toMatch(new RegExp(`/account/[^?]+\\?license=${licenseId}$`));

    // A request that started before the change saves its checkout while this one is at Polar.
    await rows("UPDATE checkouts SET status = 'expired' WHERE id = ?", old.id);
    const polar = vi.mocked(globalThis.fetch);
    const answer = polar.getMockImplementation() as typeof fetch;
    polar.mockImplementationOnce(async (...request) => {
      await rows("UPDATE checkouts SET status = 'open' WHERE id = ?", old.id);
      return answer(...request);
    });
    expect((await api(world.seller.admin, "POST", route)).body.error?.code).toBe(
      "checkout_pending",
    );
    const next = (await api(world.seller.admin, "POST", route)).body;
    expect(next).toMatchObject({ plan_id: plan.body.id, status: "open" });
    expect(await follow(next)).toBe(next.url);
    expect(providers.calls.at(-1)?.body.products).toEqual(["prod-monthly"]);
  });

  it("keeps one open checkout per license, also for two presses at once", async () => {
    const { licenseId } = await importedLicense(3900);
    const [a, b] = await Promise.all([
      api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`),
      api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`),
    ]);
    expect(a.body.id).toBe(b.body.id);
    const again = await api(
      world.seller.admin,
      "POST",
      `/v1/licenses/${licenseId}/renewal-checkout`,
    );
    expect(again.body.id).toBe(a.body.id);
    expect(
      await rows("SELECT id FROM checkouts WHERE license_id = ? AND status = 'open'", licenseId),
    ).toHaveLength(1);
  });

  it("rule-10: refuses a renewal while a subscription on the license will charge again", async () => {
    const active = await importedLicense(3900);
    await lsSubscription(active.licenseId, "active", false);
    const refused = await api(
      world.seller.admin,
      "POST",
      `/v1/licenses/${active.licenseId}/renewal-checkout`,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("not_renewable");
    const pastDue = await importedLicense(3900);
    await lsSubscription(pastDue.licenseId, "past_due", false);
    expect(
      (await api(world.seller.admin, "POST", `/v1/licenses/${pastDue.licenseId}/renewal-checkout`))
        .body.error.message,
    ).toMatch(/payment method/);
    const cancelled = await importedLicense(3900);
    await lsSubscription(cancelled.licenseId, "active", true);
    expect(
      (
        await api(
          world.seller.admin,
          "POST",
          `/v1/licenses/${cancelled.licenseId}/renewal-checkout`,
        )
      ).status,
    ).toBe(200);
  });

  it("rule-10: a subscription on a connection that closes before its next charge is renewable", async () => {
    const { licenseId } = await importedLicense(3900);
    await lsSubscription(licenseId, "active", false, "2027-05-01T00:00:00.000Z");
    await api(world.seller.admin, "PUT", `/v1/connections/${world.lsConnection}/state`, {
      state: "legacy",
      closes_at: "2027-03-31T00:00:00.000Z",
    });
    const res = await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`);
    expect(res.status).toBe(200);
    await api(world.seller.admin, "PUT", `/v1/connections/${world.lsConnection}/state`, {
      state: "active",
      closes_at: null,
    });
  });

  it("sends a purchase to the email it was paid with after another buyer renewed with that email", async () => {
    const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
    const checkout = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    const renewal = ids();
    const metadata = { ownkey_checkout_id: checkout.id };
    const sub = subscription(renewal.sub, { amount: 3900, metadata });
    providers.subs.set(renewal.sub, sub);
    // Polar gives the customer it creates here the typed email and the external ID of the checkout.
    const customer = {
      customerId: `pcus_shared_${renewal.sub}`,
      email: "typed@example.com",
      externalId: checkout.customer_id,
    };
    await deliverPolar(
      world.connection,
      event("order.paid", order(renewal.order, { ...customer, subscription: sub, metadata })),
    );
    const linked = () =>
      rows(
        "SELECT customer_id FROM customer_accounts WHERE connection_id = ? AND external_customer_id = ?",
        world.connection,
        customer.customerId,
      );
    const payer = (orderId: string) =>
      rows(
        "SELECT customer_id, license_id FROM payments WHERE connection_id = ? AND external_payment_id = ?",
        world.connection,
        orderId,
      );
    const renewed = [{ customer_id: checkout.customer_id, license_id: licenseId }];
    expect(await payer(renewal.order)).toEqual(renewed);
    expect(await linked()).toEqual([{ customer_id: checkout.customer_id }]);

    const bought = ids();
    await deliverPolar(
      world.connection,
      event("order.paid", order(bought.order, { ...customer, subscription: null })),
    );
    const license = await licenseOfOrder(world.seller.sellerId, bought.order);
    expect(await rows("SELECT id, email FROM customers WHERE id = ?", license.customer_id)).toEqual(
      [{ id: expect.any(String), email: customer.email }],
    );
    expect(await rows('SELECT "to" FROM emails WHERE license_id = ?', license.id)).toEqual([
      { to: customer.email },
    ]);
    expect(await payer(bought.order)).toEqual([
      { customer_id: license.customer_id, license_id: license.id },
    ]);
    expect(await linked()).toEqual([{ customer_id: license.customer_id }]);

    const cycle = ids();
    await deliverPolar(
      world.connection,
      event(
        "order.paid",
        order(cycle.order, {
          ...customer,
          subscription: sub,
          metadata,
          reason: "subscription_cycle",
          createdAt: "2028-03-20T00:00:00Z",
        }),
      ),
    );
    expect(await payer(cycle.order)).toEqual(renewed);
    expect(await linked()).toEqual([{ customer_id: license.customer_id }]);

    const unnamed = ids();
    const withoutEmail = order(unnamed.order, { ...customer, subscription: null });
    withoutEmail.customer.email = null;
    await deliverPolar(world.connection, event("order.paid", withoutEmail));
    expect(await payer(unnamed.order)).toMatchObject([{ customer_id: license.customer_id }]);
    const moved = ids();
    const changed = { ...customer, email: `changed-${moved.email}`, subscription: null };
    for (const paid of [
      order(moved.order, changed),
      order(bought.order, { ...customer, subscription: null }),
    ]) {
      await deliverPolar(world.connection, event("order.paid", paid));
    }
    const [buyer] = await payer(moved.order);
    expect(await rows("SELECT email FROM customers WHERE id = ?", buyer?.customer_id)).toEqual([
      { email: changed.email },
    ]);
    expect(await linked()).toEqual([{ customer_id: license.customer_id }]);
  });

  it.each([true, false])(
    "gives a renewal with another email to its license when the next charge arrives first (metadata: %s)",
    async (tagged) => {
      const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
      const checkout = (
        await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
      ).body;
      const first = ids();
      const next = ids();
      const metadata = { ownkey_checkout_id: checkout.id };
      const sub = subscription(first.sub, { amount: 3900, metadata });
      providers.subs.set(first.sub, sub);
      const customer = {
        customerId: `pcus_late_${first.sub}`,
        email: first.email,
        externalId: checkout.customer_id,
      };
      const cycle = order(next.order, {
        ...customer,
        subscription: tagged ? sub : subscription(first.sub, { amount: 3900 }),
        metadata: tagged ? metadata : {},
        reason: "subscription_cycle",
        createdAt: "2028-03-20T00:00:00Z",
      });
      await deliverPolar(world.connection, event("order.paid", cycle));
      await deliverPolar(
        world.connection,
        event("order.paid", order(first.order, { ...customer, subscription: sub, metadata })),
      );
      expect(
        await rows(
          "SELECT DISTINCT customer_id, license_id FROM payments WHERE external_payment_id IN (?, ?)",
          first.order,
          next.order,
        ),
      ).toEqual([{ customer_id: checkout.customer_id, license_id: licenseId }]);
    },
  );

  it("links a Polar customer only to the buyer with its email or external ID", async () => {
    const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
    const checkout = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    const id = ids();
    const metadata = { ownkey_checkout_id: checkout.id };
    const sub = subscription(id.sub, { amount: 3900, metadata });
    providers.subs.set(id.sub, sub);
    const customerId = `pcus_before_${id.sub}`;
    await deliverPolar(
      world.connection,
      event(
        "order.paid",
        order(id.order, { subscription: sub, metadata, email: id.email, customerId }),
      ),
    );
    expect(
      await rows(
        "SELECT customer_id, license_id FROM payments WHERE connection_id = ? AND external_payment_id = ?",
        world.connection,
        id.order,
      ),
    ).toEqual([{ customer_id: checkout.customer_id, license_id: licenseId }]);
    expect(
      await rows(
        "SELECT customer_id FROM customer_accounts WHERE external_customer_id = ?",
        customerId,
      ),
    ).toEqual([]);
  });

  it("renews the same key from paid_until, moves the next charge there, and cancels the other subscription (rule-10)", async () => {
    const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
    const lsSub = await lsSubscription(licenseId, "active", false, "2027-05-01T00:00:00.000Z");
    await api(world.seller.admin, "PUT", `/v1/connections/${world.lsConnection}/state`, {
      state: "legacy",
      closes_at: "2027-03-31T00:00:00.000Z",
    });
    const checkout = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    const id = ids();
    const sub = subscription(id.sub, {
      amount: 3900,
      metadata: { ownkey_checkout_id: checkout.id },
    });
    providers.subs.set(id.sub, sub);
    providers.calls.length = 0;
    await deliverPolar(
      world.connection,
      event(
        "order.paid",
        order(id.order, {
          subscription: sub,
          metadata: { ownkey_checkout_id: checkout.id },
          externalId: checkout.customer_id,
          net: 3277,
        }),
      ),
    );
    const [license] = await rows("SELECT key, paid_until FROM licenses WHERE id = ?", licenseId);
    expect(license).toEqual({
      key: expect.stringMatching(/^IMPORTED-/),
      paid_until: "2028-03-20T00:00:00.000Z",
    });
    const [payment] = await rows(
      "SELECT kind, license_id, checkout_id FROM payments WHERE external_payment_id = ?",
      id.order,
    );
    expect(payment).toEqual({ kind: "renewal", license_id: licenseId, checkout_id: checkout.id });
    expect((await rows("SELECT status FROM checkouts WHERE id = ?", checkout.id))[0].status).toBe(
      "paid",
    );
    expect(providers.calls).toContainEqual({
      method: "PATCH",
      path: `sandbox-api.polar.sh/v1/subscriptions/${id.sub}`,
      body: { current_billing_period_end: "2028-03-20T00:00:00.000Z" },
    });
    expect(providers.calls).toContainEqual({
      method: "DELETE",
      path: `api.lemonsqueezy.com/v1/subscriptions/${lsSub}`,
      body: null,
    });
    const [ls] = await rows(
      "SELECT cancel_at_period_end FROM subscriptions WHERE external_subscription_id = ?",
      lsSub,
    );
    expect(ls.cancel_at_period_end).toBe(1);
    const [polar] = await rows(
      "SELECT current_period_end, license_id FROM subscriptions WHERE external_subscription_id = ?",
      id.sub,
    );
    expect(polar).toEqual({
      current_period_end: "2028-03-20T00:00:00.000Z",
      license_id: licenseId,
    });
    expect(await rows("SELECT id FROM emails WHERE license_id = ?", licenseId)).toHaveLength(0);
    await api(world.seller.admin, "PUT", `/v1/connections/${world.lsConnection}/state`, {
      state: "active",
      closes_at: null,
    });
  });

  it("rule-07: a renewal checkout paid after a plan change adds the period it was opened for", async () => {
    const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
    const checkout = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    const monthly = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Monthly after checkout",
      activation_limit: 1,
      interval: "month",
      price_amount: 900,
      renewal_amount: 900,
      currency: "USD",
    });
    await env.DB.prepare("UPDATE licenses SET plan_id = ? WHERE id = ?")
      .bind(monthly.body.id, licenseId)
      .run();
    const id = ids();
    const metadata = { ownkey_checkout_id: checkout.id };
    const sub = subscription(id.sub, { amount: 3900, metadata });
    providers.subs.set(id.sub, sub);
    await deliverPolar(
      world.connection,
      event(
        "order.paid",
        order(id.order, { subscription: sub, metadata, externalId: checkout.customer_id }),
      ),
    );
    const [license] = await rows("SELECT paid_until FROM licenses WHERE id = ?", licenseId);
    expect(license.paid_until).toBe("2028-03-20T00:00:00.000Z");
  });

  it("refuses a renewal of a lifetime or disabled license", async () => {
    const { licenseId } = await importedLicense(3900);
    await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/disable`, {
      reason: "manual",
    });
    const res = await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/disabled/);
  });
});

describe("Polar connections", () => {
  it("takes an organization id as store_id and never returns the token or secret", async () => {
    const bad = await api(world.seller.admin, "POST", "/v1/connections", {
      brand: world.brand.id,
      provider: "polar",
      mode: "sandbox",
      api_key: "polar_oat_test_0123456789abcdefghij",
      store_id: "11111",
    });
    expect(bad.status).toBe(400);
    const list = await api(world.seller.admin, "GET", "/v1/connections");
    expect(list.text).not.toContain("polar_oat_test");
    expect(list.text).not.toContain(polarSecret);
    const test = await api(world.seller.admin, "POST", `/v1/connections/${world.connection}/test`);
    expect(test.body).toMatchObject({ ok: true, store: { name: "Lazy Blocks" } });
  });
});

describe("review round 1", () => {
  it("sends the locked price as an ad-hoc price even when it equals the mapped catalog price", async () => {
    const { licenseId } = await importedLicense(4900);
    providers.calls.length = 0;
    expect(
      (await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)).status,
    ).toBe(200);
    const call = providers.calls.find((c) => c.path === "sandbox-api.polar.sh/v1/checkouts/");
    expect(Object.values(call?.body.prices ?? {})).toEqual([
      [{ amount_type: "fixed", price_amount: 4900, price_currency: "usd" }],
    ]);
  });

  it("refuses a plan checkout whose first price differs from its renewal price", async () => {
    await api(world.seller.admin, "PATCH", `/v1/plans/${world.plan.id}`, { price_amount: 2900 });
    const refused = await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`, {
      email: "first@example.com",
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("price_differs");
    await api(world.seller.admin, "PATCH", `/v1/plans/${world.plan.id}`, { price_amount: 4900 });
    providers.calls.length = 0;
    const ok = await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`, {
      email: "first@example.com",
    });
    expect(ok.body).toMatchObject({ kind: "new", amount: 4900 });
    const call = providers.calls.find((c) => c.path === "sandbox-api.polar.sh/v1/checkouts/");
    expect(Object.values(call?.body.prices ?? {})).toEqual([
      [{ amount_type: "fixed", price_amount: 4900, price_currency: "usd" }],
    ]);
  });

  it("marks an event type Ownkey does not use as processed", async () => {
    const e = event("checkout.updated", { id: "pchk_x" });
    await deliverPolar(world.connection, e);
    const [row] = await rows(
      "SELECT status, error FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
      world.connection,
      e.id,
    );
    expect(row).toEqual({ status: "processed", error: null });
  });

  it("retries an email while another delivery holds a fresh claim, and sends it once", async () => {
    const p = await purchase();
    const [email] = await rows("SELECT id FROM emails WHERE license_id = ?", p.license.id);
    await env.DB.prepare(
      "UPDATE emails SET status = 'sending', attempts = 1, updated_at = ? WHERE id = ?",
    )
      .bind(new Date().toISOString(), email.id)
      .run();
    const send = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "m3" });
    expect((await consumeEmails([email.id])).retryMessages).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    await env.DB.prepare("UPDATE emails SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(email.id)
      .run();
    await consumeEmails([email.id]);
    expect(send).toHaveBeenCalledTimes(1);
    send.mockRestore();
  });

  it("links a subscription the order names only by id", async () => {
    const id = ids();
    await deliverPolar(world.connection, event("subscription.active", subscription(id.sub, {})));
    await deliverPolar(
      world.connection,
      event("order.paid", {
        ...order(id.order, {
          email: id.email,
          customerId: `pcus_${id.sub}`,
          reason: "subscription_create",
        }),
        subscription_id: id.sub,
      }),
    );
    const license = await licenseOfOrder(world.seller.sellerId, id.order);
    expect(
      (
        await rows(
          "SELECT license_id FROM subscriptions WHERE external_subscription_id = ?",
          id.sub,
        )
      )[0].license_id,
    ).toBe(license.id);
  });

  it("matches a renewal order by its provider checkout id when the metadata is missing", async () => {
    const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
    const checkout = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    const [row] = await rows(
      "SELECT external_checkout_id FROM checkouts WHERE id = ?",
      checkout.id,
    );
    const id = ids();
    const sub = subscription(id.sub, { amount: 3900 });
    await deliverPolar(
      world.connection,
      event("order.paid", {
        ...order(id.order, { subscription: sub, net: 3277, customerId: `pcus_${id.sub}` }),
        checkout_id: row.external_checkout_id,
      }),
    );
    expect(await licenseOfOrder(world.seller.sellerId, id.order)).toBeNull();
    expect(
      (await rows("SELECT paid_until FROM licenses WHERE id = ?", licenseId))[0].paid_until,
    ).toBe("2028-03-20T00:00:00.000Z");
  });

  it("rule-10: replaying an older subscription's order never cancels its successor", async () => {
    const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
    const first = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    const a = ids();
    const subA = subscription(a.sub, { amount: 3900, metadata: { ownkey_checkout_id: first.id } });
    const orderA = order(a.order, {
      subscription: subA,
      metadata: { ownkey_checkout_id: first.id },
      net: 3277,
      customerId: `pcus_${a.sub}`,
    });
    await deliverPolar(world.connection, event("order.paid", orderA));
    await deliverPolar(
      world.connection,
      event("subscription.canceled", {
        ...subA,
        status: "canceled",
        modified_at: "2027-04-01T00:00:00Z",
      }),
    );
    const second = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    const b = ids();
    const subB = subscription(b.sub, {
      amount: 3900,
      metadata: { ownkey_checkout_id: second.id },
      modifiedAt: "2027-04-02T00:00:00Z",
    });
    await deliverPolar(
      world.connection,
      event(
        "order.paid",
        order(b.order, {
          subscription: subB,
          metadata: { ownkey_checkout_id: second.id },
          net: 3277,
          customerId: `pcus_${b.sub}`,
          createdAt: "2027-04-02T00:00:00Z",
        }),
      ),
    );
    providers.calls.length = 0;
    await deliverPolar(world.connection, event("order.paid", orderA));
    expect(providers.calls.filter((c) => c.method === "PATCH" && c.path.endsWith(b.sub))).toEqual(
      [],
    );
    expect(
      (
        await rows(
          "SELECT cancel_at_period_end FROM subscriptions WHERE external_subscription_id = ?",
          b.sub,
        )
      )[0].cancel_at_period_end,
    ).toBe(0);
  });
});

describe("review round 2", () => {
  for (const [what, snapshot] of [
    ["already set to cancel", { cancel: true }],
    ["past due", { status: "past_due" }],
  ] as const) {
    it(`rule-10: a renewal's new subscription ${what} still cancels the old charging one`, async () => {
      const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
      const lsSub = await lsSubscription(licenseId, "active", false, "2027-05-01T00:00:00.000Z");
      await api(world.seller.admin, "PUT", `/v1/connections/${world.lsConnection}/state`, {
        state: "legacy",
        closes_at: "2027-03-31T00:00:00.000Z",
      });
      const checkout = (
        await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
      ).body;
      const id = ids();
      const sub = subscription(id.sub, {
        amount: 3900,
        metadata: { ownkey_checkout_id: checkout.id },
        ...snapshot,
      });
      providers.calls.length = 0;
      await deliverPolar(
        world.connection,
        event(
          "order.paid",
          order(id.order, {
            subscription: sub,
            metadata: { ownkey_checkout_id: checkout.id },
            net: 3277,
            customerId: `pcus_${id.sub}`,
          }),
        ),
      );
      expect(providers.calls).toContainEqual({
        method: "DELETE",
        path: `api.lemonsqueezy.com/v1/subscriptions/${lsSub}`,
        body: null,
      });
      await api(world.seller.admin, "PUT", `/v1/connections/${world.lsConnection}/state`, {
        state: "active",
        closes_at: null,
      });
    });
  }

  it("charges and locks the plan's renewal price, and refuses a recurring plan without one", async () => {
    await api(world.seller.admin, "PATCH", `/v1/plans/${world.plan.id}`, {
      renewal_amount: null,
      price_amount: 4500,
    });
    const refused = await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`, {
      email: "locked@example.com",
    });
    expect(refused.body.error?.code).toBe("no_price");
    await api(world.seller.admin, "PATCH", `/v1/plans/${world.plan.id}`, {
      renewal_amount: 4900,
      price_amount: 4900,
    });
    const checkout = (
      await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`, {
        email: "locked@example.com",
      })
    ).body;
    const id = ids();
    const sub = subscription(id.sub, {
      amount: 4900,
      metadata: { ownkey_checkout_id: checkout.id },
    });
    await deliverPolar(
      world.connection,
      event(
        "order.paid",
        order(id.order, {
          subscription: sub,
          metadata: { ownkey_checkout_id: checkout.id },
          customerId: `pcus_${id.sub}`,
          email: "locked@example.com",
        }),
      ),
    );
    expect(await licenseOfOrder(world.seller.sellerId, id.order)).toMatchObject({
      locked_renewal_amount: 4900,
      locked_renewal_currency: "USD",
    });
  });

  it("rule-10: an older subscription's order arriving after its successor's cancels nothing", async () => {
    const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
    const first = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    const a = ids();
    const subA = subscription(a.sub, { amount: 3900, metadata: { ownkey_checkout_id: first.id } });
    const orderA = order(a.order, {
      subscription: subA,
      metadata: { ownkey_checkout_id: first.id },
      net: 3277,
      customerId: `pcus_${a.sub}`,
      createdAt: "2026-11-18T10:00:00Z",
    });
    const b = ids();
    const subB = subscription(b.sub, { amount: 3900, modifiedAt: "2027-04-02T00:00:00Z" });
    await deliverPolar(
      world.connection,
      event("order.paid", {
        ...order(b.order, {
          subscription: subB,
          net: 3277,
          customerId: `pcus_${b.sub}`,
          createdAt: "2027-04-02T00:00:00Z",
          reason: "subscription_create",
        }),
        checkout_id: null,
      }),
    );
    await env.DB.prepare(
      "UPDATE subscriptions SET license_id = ? WHERE external_subscription_id = ?",
    )
      .bind(licenseId, b.sub)
      .run();
    await env.DB.prepare("UPDATE payments SET license_id = ? WHERE external_payment_id = ?")
      .bind(licenseId, b.order)
      .run();
    providers.calls.length = 0;
    await deliverPolar(world.connection, event("order.paid", orderA));
    expect(providers.calls.filter((c) => c.method === "PATCH" && c.path.endsWith(b.sub))).toEqual(
      [],
    );
    expect(
      (
        await rows(
          "SELECT cancel_at_period_end FROM subscriptions WHERE external_subscription_id = ?",
          b.sub,
        )
      )[0].cancel_at_period_end,
    ).toBe(0);
  });

  it("rule-10: replaying the order of an ended subscription cancels nothing", async () => {
    const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
    const lsSub = await lsSubscription(licenseId, "active", true);
    const checkout = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    const a = ids();
    const subA = subscription(a.sub, {
      amount: 3900,
      metadata: { ownkey_checkout_id: checkout.id },
    });
    const orderA = order(a.order, {
      subscription: subA,
      metadata: { ownkey_checkout_id: checkout.id },
      net: 3277,
      customerId: `pcus_${a.sub}`,
    });
    await deliverPolar(world.connection, event("order.paid", orderA));
    await deliverPolar(
      world.connection,
      event("subscription.revoked", {
        ...subA,
        status: "canceled",
        modified_at: "2027-01-01T00:00:00Z",
      }),
    );
    await env.DB.prepare(
      "UPDATE subscriptions SET cancel_at_period_end = 0 WHERE external_subscription_id = ?",
    )
      .bind(lsSub)
      .run();
    providers.calls.length = 0;
    await deliverPolar(
      world.connection,
      event("order.paid", {
        ...orderA,
        subscription: { ...subA, status: "canceled", modified_at: "2027-01-01T00:00:00Z" },
      }),
    );
    expect(providers.calls.filter((c) => c.path.endsWith(`/subscriptions/${lsSub}`))).toEqual([]);
  });
});

describe("provider plan changes", () => {
  it.each([
    [
      "keeps a migrated license's terms through a snapshot and renewal on the repointed product",
      "Personal",
      true,
      false,
      null,
    ],
    [
      "keeps a Polar license's terms when its subscription moves to the repointed product",
      "Personal",
      false,
      false,
      null,
    ],
    [
      "applies a real tier change on a migrated subscription for the same product",
      "Agency",
      true,
      false,
      null,
    ],
    ["compares the migrated plan at write time", "Personal", true, true, null],
    [
      "processes earlier-product subscription updates after correcting the current mapping",
      "Personal",
      false,
      false,
      "patch",
    ],
    [
      "processes earlier-product subscription updates after upserting the current mapping",
      "Personal",
      false,
      false,
      "upsert",
    ],
  ] as const)("%s", async (_label, tier, migrated, changeDuringWrite, repointMethod) => {
    const staysOnEarlierProduct = repointMethod !== null;
    const id = ids();
    const oldProduct = `prod-original-${id.sub}`;
    const importedProduct = `prod-imported-${id.sub}`;
    const target = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: migrated && tier === "Personal" ? " personal " : tier,
      activation_limit: 10,
      interval: "year",
      price_amount: 9900,
      renewal_amount: staysOnEarlierProduct ? 9900 : 8900,
      currency: "EUR",
    });
    expect(target.status, target.text).toBe(200);
    const mappings = `/v1/plans/${target.body.id}/provider-prices`;
    const price = {
      connection_id: world.connection,
      kind: "new",
      amount: 9900,
      currency: "EUR",
      interval: "year",
      interval_count: 1,
      external_product_id: oldProduct,
      external_price_id: `price-${id.sub}`,
    };
    const mapped = await api(world.seller.admin, "POST", mappings, price);
    expect(mapped.status, mapped.text).toBe(200);
    const [mapping] = mapped.body.provider_prices;
    const sub = subscription(id.sub, { product: migrated ? importedProduct : oldProduct });
    let licenseId: string;
    if (migrated) {
      ({ licenseId } = await importedLicense(3911));
      const previousId = await lsSubscription(licenseId, "active", false);
      await deliverPolar(
        world.connection,
        event("subscription.migrated", sub, {
          provider: "lemon_squeezy",
          provider_subscription_id: previousId,
        }),
      );
    } else {
      await deliverPolar(
        world.connection,
        event(
          "order.paid",
          order(id.order, { product: oldProduct, subscription: sub, email: id.email }),
        ),
      );
      licenseId = (await licenseOfOrder(world.seller.sellerId, id.order)).id;
      await env.DB.prepare(
        "UPDATE licenses SET activation_limit = 3, locked_renewal_amount = 3911 WHERE id = ?",
      )
        .bind(licenseId)
        .run();
    }

    const repoint =
      repointMethod === "upsert"
        ? await api(world.seller.admin, "POST", mappings, {
            ...price,
            external_product_id: importedProduct,
          })
        : await api(world.seller.admin, "PATCH", `${mappings}/${mapping.id}`, {
            revision: mapping.revision,
            external_product_id: importedProduct,
          });
    expect(repoint.status, repoint.text).toBe(200);
    if (staysOnEarlierProduct) {
      expect(
        await api(world.seller.admin, "POST", `/v1/plans/${target.body.id}/checkouts`),
      ).toMatchObject({ status: 200 });
      expect(
        providers.calls.find((call) => call.path.endsWith("/v1/checkouts/"))?.body.products,
      ).toEqual([importedProduct]);
    }
    let anotherPlanId: string | undefined;
    if (repointMethod === "patch") {
      const anotherPlan = await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name: "Separate Polar plan",
        activation_limit: 20,
        interval: "year",
        renewal_amount: 12900,
        currency: "EUR",
      });
      expect(anotherPlan.status, anotherPlan.text).toBe(200);
      anotherPlanId = anotherPlan.body.id;
      expect(
        await api(world.seller.admin, "POST", `/v1/plans/${anotherPlan.body.id}/provider-prices`, {
          ...price,
          external_price_id: `shared-price-${id.sub}`,
        }),
      ).toMatchObject({ status: 200 });
    }
    const snapshot = {
      ...sub,
      product_id: staysOnEarlierProduct ? oldProduct : importedProduct,
      status: staysOnEarlierProduct ? "past_due" : sub.status,
      modified_at: "2026-12-01T00:00:00Z",
    };
    const update = event("subscription.updated", snapshot);
    if (changeDuringWrite) {
      const interim = await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name: "Agency",
        activation_limit: 5,
        interval: "year",
        price_amount: 5900,
        renewal_amount: 5900,
        currency: "USD",
      });
      expect(interim.status, interim.text).toBe(200);
      expect((await postPolar(world.connection, update)).status).toBe(200);
      const [{ id: eventId }] = await rows(
        "SELECT id FROM provider_events WHERE external_event_id = ?",
        update.id,
      );
      const batch = env.DB.batch.bind(env.DB);
      const beforeCommit = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
        await env.DB.prepare(
          "UPDATE licenses SET plan_id = ?, activation_limit = 5, locked_renewal_amount = 5900 WHERE id = ?",
        )
          .bind(interim.body.id, licenseId)
          .run();
        return batch(statements);
      });
      try {
        expect((await consumeEvents([eventId])).retryMessages).toEqual([]);
      } finally {
        beforeCommit.mockRestore();
      }
    } else await deliverPolar(world.connection, update);
    expect(
      await rows("SELECT status FROM provider_events WHERE external_event_id = ?", update.id),
    ).toEqual([{ status: "processed" }]);
    if (staysOnEarlierProduct) {
      expect(
        await rows(
          "SELECT license_id, status FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
          world.connection,
          sub.id,
        ),
      ).toEqual([{ license_id: licenseId, status: "past_due" }]);
    }
    const sameTier = tier === "Personal" && !changeDuringWrite;
    if (migrated && sameTier) {
      const renewal = ids().order;
      await deliverPolar(
        world.connection,
        event(
          "order.paid",
          order(renewal, {
            reason: "subscription_cycle",
            product: importedProduct,
            subscription: { ...snapshot, modified_at: "2026-12-02T00:00:00Z" },
            createdAt: "2026-12-02T00:00:00Z",
          }),
        ),
      );
      expect(
        await rows("SELECT kind, license_id FROM payments WHERE external_payment_id = ?", renewal),
      ).toEqual([{ kind: "renewal", license_id: licenseId }]);
    }
    expect(
      await rows(
        "SELECT product_id, plan_id, activation_limit, locked_renewal_amount, locked_renewal_currency FROM licenses WHERE id = ?",
        licenseId,
      ),
    ).toEqual([
      {
        product_id: world.product.id,
        plan_id: migrated && sameTier ? world.plan.id : target.body.id,
        activation_limit: migrated ? (sameTier ? 1 : 10) : 3,
        locked_renewal_amount: sameTier ? 3911 : 8900,
        locked_renewal_currency: migrated && sameTier ? "USD" : "EUR",
      },
    ]);
    if (anotherPlanId) {
      const owner = `usr_${id.sub}`;
      await env.DB.batch([
        env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(
          owner,
          `${owner}@example.test`,
        ),
        env.DB.prepare(
          "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
        ).bind(`sus_${id.sub}`, world.seller.sellerId, owner),
      ]);
      await deliverPolar(
        world.connection,
        event("subscription.active", {
          ...snapshot,
          status: "active",
          modified_at: "2026-12-02T00:00:00Z",
        }),
      );
      const later = event("subscription.updated", {
        ...snapshot,
        modified_at: "2026-12-03T00:00:00Z",
      });
      expect((await postPolar(world.connection, later)).status).toBe(200);
      const [{ id: eventId }] = await rows(
        "SELECT id FROM provider_events WHERE external_event_id = ?",
        later.id,
      );
      const batch = env.DB.batch.bind(env.DB);
      const beforeCommit = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
        await env.DB.prepare(
          "UPDATE licenses SET plan_id = ?, activation_limit = 5, locked_renewal_amount = 5900 WHERE id = ?",
        )
          .bind(world.plan.id, licenseId)
          .run();
        return batch(statements);
      });
      try {
        expect((await consumeEvents([eventId])).retryMessages).toHaveLength(1);
      } finally {
        beforeCommit.mockRestore();
      }
      expect(await licenseOfOrder(world.seller.sellerId, id.order)).toMatchObject({
        plan_id: world.plan.id,
        activation_limit: 5,
        locked_renewal_amount: 5900,
      });
      const notices = () => rows("SELECT kind FROM notifications WHERE user_id = ?", owner);
      expect(await notices()).toEqual([]);
      expect((await consumeEvents([eventId])).retryMessages).toEqual([]);
      expect(await licenseOfOrder(world.seller.sellerId, id.order)).toMatchObject({
        plan_id: anotherPlanId,
        activation_limit: 20,
        locked_renewal_amount: 12900,
      });
      expect(await notices()).toEqual([{ kind: "renewal_failed" }]);
    }
  });

  it.each([
    ["keeps the current plan when a Polar product has another new mapping", "new", "processed"],
    [
      "keeps the current plan when only another plan's earlier Polar product matches",
      "renewal",
      "failed",
    ],
  ] as const)("%s", async (_label, kind, eventStatus) => {
    const { order: orderId, sub, license: before } = await purchase();
    const otherPlan = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Shared Polar product",
      activation_limit: 10,
      interval: "month",
      price_amount: 1000,
      renewal_amount: 900,
      currency: "USD",
    });
    expect(otherPlan.status).toBe(200);
    const externalProduct = kind === "new" ? sub.product_id : `earlier-shared-product-${sub.id}`;
    expect(
      await api(world.seller.admin, "POST", `/v1/plans/${otherPlan.body.id}/provider-prices`, {
        connection_id: world.connection,
        kind,
        amount: 1000,
        currency: "USD",
        interval: "month",
        interval_count: 1,
        external_product_id: externalProduct,
        external_price_id: "00-shared-price",
      }),
    ).toMatchObject({ status: 200 });
    const update = event("subscription.updated", {
      ...sub,
      product_id: externalProduct,
      status: "past_due",
      modified_at: "2026-11-19T00:00:00Z",
    });
    await deliverPolar(world.connection, update);
    expect(
      await rows("SELECT status FROM provider_events WHERE external_event_id = ?", update.id),
    ).toEqual([{ status: eventStatus }]);
    expect(await licenseOfOrder(world.seller.sellerId, orderId)).toEqual(before);
    expect(
      await rows(
        "SELECT status FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
        world.connection,
        sub.id,
      ),
    ).toEqual([{ status: "past_due" }]);
  });

  it("keeps billing status current for a migrated subscription with an unmapped product", async () => {
    const { licenseId } = await importedLicense(3900);
    const previousId = await lsSubscription(licenseId, "active", false);
    const sub = subscription(ids().sub, { product: "unmapped-migrated-product" });
    await deliverPolar(
      world.connection,
      event("subscription.migrated", sub, {
        provider: "Lemon Squeezy",
        provider_subscription_id: previousId,
      }),
    );
    const snapshot = {
      ...sub,
      status: "past_due",
      modified_at: "2026-12-01T00:00:00Z",
    };
    const assertProcessed = async (message: ReturnType<typeof event>) => {
      await deliverPolar(world.connection, message);
      expect(
        await rows(
          "SELECT status, error FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
          world.connection,
          message.id,
        ),
      ).toEqual([{ status: "processed", error: null }]);
    };
    for (const [type, status, storedStatus, modifiedAt] of [
      ["subscription.updated", "active", "active", "2026-11-29T00:00:00Z"],
      ["subscription.canceled", "canceled", "ended", "2026-11-30T00:00:00Z"],
      ["subscription.past_due", "past_due", "past_due", snapshot.modified_at],
    ]) {
      await assertProcessed(
        event(type, { ...snapshot, status, modified_at: modifiedAt, amount: 5300 }),
      );
      expect(
        await rows(
          "SELECT status, license_id, amount FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
          world.connection,
          sub.id,
        ),
      ).toEqual([{ status: storedStatus, license_id: licenseId, amount: 5300 }]);
    }
    const renewal = ids();
    await assertProcessed(
      event(
        "order.paid",
        order(renewal.order, {
          reason: "subscription_cycle",
          subscription: snapshot,
          product: snapshot.product_id,
          createdAt: "2026-12-01T00:00:00Z",
        }),
      ),
    );
    expect(
      await rows(
        "SELECT kind, license_id FROM payments WHERE external_payment_id = ?",
        renewal.order,
      ),
    ).toEqual([{ kind: "renewal", license_id: licenseId }]);
    const [license] = await rows(
      "SELECT plan_id, paid_until FROM licenses WHERE id = ?",
      licenseId,
    );
    expect(license).toEqual({
      plan_id: world.plan.id,
      paid_until: "2027-12-20T00:00:00.000Z",
    });
  });

  it.each(["payment", "plan change", "cancellation"])(
    "changes the plan on the same license without adding time (first event: %s)",
    async (firstEvent) => {
      const { order: orderId, sub, license: before } = await purchase();
      const product = await api(world.seller.admin, "POST", "/v1/products", {
        brand: world.brand.id,
        slug: `agency-${seq}`,
        name: "Agency",
      });
      expect(product.status).toBe(200);
      const plan = await api(world.seller.admin, "POST", "/v1/plans", {
        product: product.body.id,
        name: "Agency",
        activation_limit: 10,
        interval: "month",
        price_amount: 9900,
        renewal_amount: 8900,
        currency: "EUR",
      });
      expect(plan.status).toBe(200);
      expect(
        await api(world.seller.admin, "POST", `/v1/plans/${plan.body.id}/provider-prices`, {
          connection_id: world.connection,
          kind: "new",
          amount: 9900,
          currency: "EUR",
          interval: "month",
          interval_count: 1,
          external_product_id: "prod-agency-audit",
          external_price_id: "price-agency-audit",
        }),
      ).toMatchObject({ status: 200 });
      const snapshot = {
        ...sub,
        currency: "eur",
        product_id: "prod-agency-audit",
        modified_at: "2026-12-01T00:00:00Z",
      };
      const update = event("subscription.updated", snapshot);
      const payment = event(
        "order.paid",
        order(`ord_upgrade_mapped_${seq}`, {
          reason: "subscription_update",
          subscription: snapshot,
          createdAt: snapshot.modified_at,
        }),
      );
      const sameTime = event("subscription.updated", { ...sub, modified_at: snapshot.modified_at });
      const stale = event("subscription.updated", {
        ...sub,
        product_id: "unmapped-stale-product",
        modified_at: "2026-11-30T00:00:00Z",
      });
      const events = firstEvent === "payment" ? [payment, update] : [update, payment];
      if (firstEvent === "cancellation") {
        const canceled = event("subscription.canceled", { ...snapshot, status: "canceled" });
        events.unshift(canceled);
      }
      for (const delivery of [...events, stale, sameTime, ...events]) {
        await deliverPolar(world.connection, delivery);
      }
      expect(
        await rows(
          "SELECT status, error FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
          world.connection,
          stale.id,
        ),
      ).toEqual([{ status: "processed", error: null }]);
      expect(
        await rows("SELECT ends_at FROM license_periods WHERE license_id = ?", before.id),
      ).toEqual([{ ends_at: before.paid_until }]);
      expect(
        await rows(
          "SELECT status FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
          world.connection,
          sub.id,
        ),
      ).toEqual([{ status: firstEvent === "cancellation" ? "ended" : "active" }]);
      expect(await licenseOfOrder(world.seller.sellerId, orderId)).toMatchObject({
        id: before.id,
        key: before.key,
        paid_until: before.paid_until,
        product_id: product.body.id,
        plan_id: plan.body.id,
        activation_limit: 10,
        locked_renewal_amount: 8900,
        locked_renewal_currency: "EUR",
      });
    },
  );

  it("applies the newest Polar plan when an older update commits during its processing", async () => {
    const { order: orderId, sub, license: before } = await purchase();
    const agencyProduct = "prod-agency-overlap";
    const agency = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Agency",
      activation_limit: 10,
      interval: "year",
      price_amount: 9900,
      renewal_amount: 8900,
      currency: "USD",
    });
    expect(agency.status, agency.text).toBe(200);
    expect(
      await api(world.seller.admin, "POST", `/v1/plans/${agency.body.id}/provider-prices`, {
        connection_id: world.connection,
        kind: "new",
        amount: 9900,
        currency: "USD",
        interval: "year",
        interval_count: 1,
        external_product_id: agencyProduct,
        external_price_id: "price-agency-overlap",
      }),
    ).toMatchObject({ status: 200 });
    const older = event("subscription.updated", {
      ...sub,
      product_id: agencyProduct,
      modified_at: "2026-12-01T00:00:00Z",
    });
    const newer = event("subscription.updated", { ...sub, modified_at: "2026-12-02T00:00:00Z" });
    expect((await postPolar(world.connection, newer)).status).toBe(200);
    const [{ id: eventId }] = await rows(
      "SELECT id FROM provider_events WHERE external_event_id = ?",
      newer.id,
    );
    const batch = env.DB.batch.bind(env.DB);
    const beforeCommit = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
      await deliverPolar(world.connection, older);
      expect(await licenseOfOrder(world.seller.sellerId, orderId)).toMatchObject({
        plan_id: agency.body.id,
        activation_limit: 10,
        locked_renewal_amount: 8900,
      });
      return batch(statements);
    });
    try {
      expect((await consumeEvents([eventId])).retryMessages).toEqual([]);
    } finally {
      beforeCommit.mockRestore();
    }
    expect(await licenseOfOrder(world.seller.sellerId, orderId)).toMatchObject({
      plan_id: before.plan_id,
      activation_limit: before.activation_limit,
      locked_renewal_amount: before.locked_renewal_amount,
    });
  });

  it("fails an unmapped Polar product change", async () => {
    const { order: orderId, sub, license: before } = await purchase();
    await deliverPolar(
      world.connection,
      event("subscription.canceled", {
        ...sub,
        status: "canceled",
        modified_at: "2026-12-01T00:00:00Z",
      }),
    );
    await deliverPolar(
      world.connection,
      event("subscription.updated", {
        ...sub,
        product_id: "prod-unmapped-audit",
        modified_at: "2026-11-30T00:00:00Z",
      }),
    );
    const change = event("subscription.updated", {
      ...sub,
      product_id: "prod-unmapped-audit",
      modified_at: "2026-12-01T00:00:00Z",
    });
    await deliverPolar(world.connection, change);
    expect(await licenseOfOrder(world.seller.sellerId, orderId)).toEqual(before);
    const [stored] = await rows(
      "SELECT id, status, error FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
      world.connection,
      change.id,
    );
    expect(stored).toMatchObject({
      status: "failed",
      error: expect.stringContaining("prod-unmapped-audit"),
    });
    const plan = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Mapped after the event",
      activation_limit: 8,
      interval: "year",
      price_amount: 9900,
      renewal_amount: 8900,
      currency: "USD",
    });
    expect(plan.status).toBe(200);
    expect(
      await api(world.seller.admin, "POST", `/v1/plans/${plan.body.id}/provider-prices`, {
        connection_id: world.connection,
        kind: "new",
        amount: 9900,
        currency: "USD",
        interval: "year",
        interval_count: 1,
        external_product_id: "prod-unmapped-audit",
        external_price_id: "price-mapped-later",
      }),
    ).toMatchObject({ status: 200 });
    expect(
      await api(world.seller.admin, "POST", `/v1/provider-events/${stored.id}/replay`),
    ).toMatchObject({ status: 200 });
    await consumeEvents([stored.id]);
    expect(await licenseOfOrder(world.seller.sellerId, orderId)).toMatchObject({
      plan_id: plan.body.id,
      key: before.key,
      paid_until: before.paid_until,
    });
  });

  it("records an identified Polar upgrade payment without adding a period", async () => {
    // The next charge moves only while paid_until is still ahead of the clock.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { order: orderId, sub, license: before } = await purchase();
    const previous = await lsSubscription(before.id, "active", false);
    const reported = {
      ...sub,
      current_period_end: "2027-11-18T11:00:00Z",
      modified_at: "2026-12-01T00:00:00Z",
    };
    providers.subs.set(sub.id, reported);
    const paid = order("ord_upgrade_audit", {
      reason: "subscription_update",
      subscription: reported,
      createdAt: "2026-12-01T00:00:00Z",
    });
    await deliverPolar(world.connection, event("order.paid", paid));
    expect(
      await rows(
        "SELECT kind, license_id FROM payments WHERE connection_id = ? AND external_payment_id = ?",
        world.connection,
        paid.id,
      ),
    ).toEqual([{ kind: "upgrade", license_id: before.id }]);
    expect(await licenseOfOrder(world.seller.sellerId, orderId)).toEqual(before);
    expect(
      await rows("SELECT ends_at FROM license_periods WHERE license_id = ?", before.id),
    ).toEqual([{ ends_at: before.paid_until }]);
    expect(providers.calls).toContainEqual({
      method: "PATCH",
      path: `sandbox-api.polar.sh/v1/subscriptions/${sub.id}`,
      body: { current_billing_period_end: before.paid_until },
    });
    expect(
      await rows(
        "SELECT status, cancel_at_period_end FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
        world.lsConnection,
        previous,
      ),
    ).toEqual([{ status: "canceled", cancel_at_period_end: 1 }]);
  });
});

describe("Paddle Classic cancellation", () => {
  let classicConnection: string;

  beforeAll(async () => {
    const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" };
    const keys = await crypto.subtle.generateKey(
      { ...rsa, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
      true,
      ["sign", "verify"],
    );
    if (!("publicKey" in keys)) throw new Error("Expected an RSA key pair");
    const der = await crypto.subtle.exportKey("spki", keys.publicKey);
    if (!(der instanceof ArrayBuffer)) throw new Error("Expected a DER public key");
    const base64 = btoa(String.fromCharCode(...new Uint8Array(der)));
    const created = await api(world.seller.admin, "POST", "/v1/connections", {
      brand: world.brand.id,
      provider: "paddle_classic",
      mode: "live",
      api_key: "synthetic-vendor-auth-code",
      store_id: "789",
      public_key: `-----BEGIN PUBLIC KEY-----\n${base64}\n-----END PUBLIC KEY-----`,
    });
    expect(created.status, created.text).toBe(200);
    classicConnection = created.body.id;
  });

  afterAll(() => {
    providers.classic["/api/2.0/subscription/users_cancel"] = () =>
      Response.json({ success: true });
    providers.classic["/api/2.0/subscription/users"] = () =>
      Response.json({ success: true, response: [] });
  });

  async function renewalWithPausedClassic() {
    const { licenseId } = await importedLicense(3900, "2027-03-20T00:00:00.000Z");
    const checkout = (
      await api(world.seller.admin, "POST", `/v1/licenses/${licenseId}/renewal-checkout`)
    ).body;
    seq += 1;
    const classicSub = String(800 + seq);
    await env.DB.prepare(
      "INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status, cancel_at_period_end, current_period_end) VALUES (?, ?, ?, ?, ?, 'paused', 0, NULL)",
    )
      .bind(`sub_classic${seq}`, world.seller.sellerId, licenseId, classicConnection, classicSub)
      .run();
    const id = ids();
    const sub = subscription(id.sub, {
      amount: 3900,
      metadata: { ownkey_checkout_id: checkout.id },
    });
    providers.subs.set(id.sub, sub);
    const paid = event(
      "order.paid",
      order(id.order, {
        subscription: sub,
        metadata: { ownkey_checkout_id: checkout.id },
        externalId: checkout.customer_id,
        net: 3277,
      }),
    );
    const classic = () =>
      rows(
        "SELECT status, cancel_at_period_end FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
        classicConnection,
        classicSub,
      );
    const cancelCalls = () =>
      providers.calls.filter(
        (call) => call.path === "vendors.paddle.com/api/2.0/subscription/users_cancel",
      );
    return { licenseId, classicSub, paid, classic, cancelCalls };
  }

  it("rule-10: a Polar renewal cancels a paused Paddle Classic subscription once", async () => {
    const { classicSub, paid, classic, cancelCalls } = await renewalWithPausedClassic();
    await deliverPolar(world.connection, paid);
    expect(cancelCalls()).toEqual([
      {
        method: "POST",
        path: "vendors.paddle.com/api/2.0/subscription/users_cancel",
        body: {
          vendor_id: "789",
          vendor_auth_code: "synthetic-vendor-auth-code",
          subscription_id: classicSub,
        },
      },
    ]);
    expect(await classic()).toEqual([{ status: "canceled", cancel_at_period_end: 1 }]);

    const [stored] = await rows(
      "SELECT id FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
      world.connection,
      paid.id,
    );
    await env.DB.prepare("UPDATE provider_events SET status = 'pending' WHERE id = ?")
      .bind(stored.id)
      .run();
    await consumeEvents([stored.id]);
    expect(cancelCalls()).toHaveLength(1);
  });

  it("renews staging sandbox subscriptions independently of later live payments", async () => {
    const { licenseId, classicSub, paid, classic, cancelCalls } = await renewalWithPausedClassic();
    const older = ids().sub;
    providers.subs.set(older, subscription(older, {}));
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status) VALUES (?, ?, ?, ?, ?, 'active')",
      ).bind(`sub_${older}`, world.seller.sellerId, licenseId, world.connection, older),
      ...[
        [world.connection, older, "2024-01-01T00:00:00.000Z"],
        [classicConnection, classicSub, "2099-01-01T00:00:00.000Z"],
      ].map(([connection, external, paidAt]) =>
        env.DB.prepare(
          "INSERT INTO payments (id, seller_id, license_id, connection_id, external_payment_id, external_subscription_id, kind, amount, currency, paid_at) VALUES (?, ?, ?, ?, ?, ?, 'renewal', 3900, 'USD', ?)",
        ).bind(
          `pay_fixture_${external}`,
          world.seller.sellerId,
          licenseId,
          connection,
          external,
          external,
          paidAt,
        ),
      ),
    ]);
    expect((await postPolar(world.connection, paid)).status).toBe(200);
    const [stored] = await rows(
      "SELECT id FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
      world.connection,
      paid.id,
    );
    const result = await consumeEvents([stored.id], {
      ...env,
      PROVIDER_CONNECTION_MODE: "sandbox",
    });
    expect(result.retryMessages).toEqual([]);
    expect(await rows("SELECT status FROM provider_events WHERE id = ?", stored.id)).toEqual([
      { status: "processed" },
    ]);
    expect(cancelCalls()).toEqual([]);
    expect(await classic()).toEqual([{ status: "paused", cancel_at_period_end: 0 }]);
    expect(
      await rows("SELECT cancel_at_period_end FROM subscriptions WHERE id = ?", `sub_${older}`),
    ).toEqual([{ cancel_at_period_end: 1 }]);
  });

  it("rule-10: retries a failed Classic cancellation and accepts one Paddle already applied", async () => {
    const { classicSub, paid, classic, cancelCalls } = await renewalWithPausedClassic();
    providers.classic["/api/2.0/subscription/users_cancel"] = () =>
      new Response("unavailable", { status: 503 });
    const first = await deliverPolar(world.connection, paid);
    expect(first?.retryMessages).toHaveLength(1);
    expect(await classic()).toEqual([{ status: "paused", cancel_at_period_end: 0 }]);
    const [stored] = await rows(
      "SELECT id FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
      world.connection,
      paid.id,
    );

    providers.classic["/api/2.0/subscription/users_cancel"] = () =>
      Response.json({ success: false, error: { code: 100, message: "Temporary failure" } });
    providers.classic["/api/2.0/subscription/users"] = () =>
      Response.json({
        success: true,
        response: [{ subscription_id: Number(classicSub), state: "paused" }],
      });
    expect((await consumeEvents([stored.id])).retryMessages).toHaveLength(1);
    expect(await classic()).toEqual([{ status: "paused", cancel_at_period_end: 0 }]);

    providers.classic["/api/2.0/subscription/users_cancel"] = () =>
      Response.json({
        success: false,
        error: { code: 119, message: "Unable to find subscription" },
      });
    providers.classic["/api/2.0/subscription/users"] = (fields) =>
      Response.json({
        success: true,
        response:
          fields.state === "deleted" && fields.subscription_id === classicSub
            ? [{ subscription_id: Number(classicSub), state: "deleted" }]
            : [],
      });
    const third = await consumeEvents([stored.id]);
    expect(third.retryMessages).toHaveLength(0);
    expect(cancelCalls()).toHaveLength(3);
    expect(await classic()).toEqual([{ status: "canceled", cancel_at_period_end: 1 }]);
  });
});
