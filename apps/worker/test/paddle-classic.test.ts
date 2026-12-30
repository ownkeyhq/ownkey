import { env } from "cloudflare:test";
import { applyPaddleClassicAlert, authenticatePaddleClassic } from "@ownkey/core";
import {
  activations,
  brands,
  checkouts,
  connections,
  customers,
  externalRefs,
  historicalPaddleAdjustments,
  licensePeriods,
  licenses,
  payments,
  providerPrices,
  refunds,
  subscriptions,
} from "@ownkey/core/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, it, vi } from "vitest";
import { statement } from "../../../packages/core/src/licenses/ledger";
import { writeEddHistoricalSale } from "../../../packages/core/src/providers/edd/write-history";
import { backgroundContext } from "../src/background";
import { api, seedCatalog, seedSeller } from "./helpers";
import { consumeEvents } from "./polar";

const db = drizzle(env.DB);
const fixtureKey = "ABCDABCD012345678901234567890123";
const expiry = "2026-06-01T00:00:00.000Z";
const imported = "2025-06-01T00:00:00.000Z";
const firstPayment = "2024-06-01T00:00:00.000Z";
const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" };
const bytes = new TextEncoder();
const keys = await crypto.subtle.generateKey(
  { ...rsa, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
  true,
  ["sign", "verify"],
);
const base64 = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));
if (!("privateKey" in keys)) throw new Error("Expected an RSA key pair");
const der = await crypto.subtle.exportKey("spki", keys.publicKey);
if (!(der instanceof ArrayBuffer)) throw new Error("Expected a DER public key");
const publicKey = `-----BEGIN PUBLIC KEY-----\n${base64(der)}\n-----END PUBLIC KEY-----`;
const privateKey = keys.privateKey;
let sequence = 0;

async function signed(fields: Record<string, string>, payload?: string) {
  const pairs = Object.entries(fields);
  const encode = (s: string) => `s:${bytes.encode(s).length}:"${s}";`;
  const canonical = [...pairs]
    .sort()
    .flatMap((pair) => pair.map(encode))
    .join("");
  const signature = await crypto.subtle.sign(
    rsa,
    privateKey,
    bytes.encode(payload ?? `a:${pairs.length}:{${canonical}}`),
  );
  return new URLSearchParams([...pairs, ["p_signature", base64(signature)]]).toString();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function fixture({ secondBrand = false, importPurchase = false } = {}) {
  const seller = await seedSeller();
  const { brand, product, plan } = await seedCatalog(seller);
  const connectionBrand = secondBrand ? (await seedCatalog(seller, "-classic")).brand : brand;
  const n = ++sequence;
  const ids = {
    customer: `cus_paddle${n}`,
    license: `lic_paddle${n}`,
    source: `con_eddpaddle${n}`,
    payment: `pay_eddpaddle${n}`,
    subscription: String(100 + n),
    order: `9000-${n}`,
  };
  const sellerId = seller.sellerId;
  await db.batch([
    db.insert(customers).values({ id: ids.customer, sellerId, email: "paddle@example.test" }),
    db.insert(connections).values({
      id: ids.source,
      sellerId,
      brandId: brand.id,
      provider: "edd",
      mode: "live",
      state: "legacy",
      credentials: "",
      externalStoreId: "wordpress",
    }),
    db.insert(licenses).values({
      id: ids.license,
      sellerId,
      key: fixtureKey,
      keyNormalized: fixtureKey,
      source: "edd",
      externalLicenseId: "10",
      productId: product.id,
      planId: plan.id,
      customerId: ids.customer,
      activationLimit: 3,
      paidUntil: expiry,
      createdAt: imported,
    }),
    db.insert(externalRefs).values({
      id: `xrf_paddle${n}`,
      sellerId,
      connectionId: ids.source,
      kind: "edd-license",
      externalId: "10",
      targetId: ids.license,
    }),
    db.insert(licensePeriods).values({
      id: `per_paddle${n}`,
      sellerId,
      licenseId: ids.license,
      startsAt: imported,
      endsAt: expiry,
      createdAt: imported,
    }),
    db.insert(activations).values({
      id: `act_paddle${n}`,
      sellerId,
      licenseId: ids.license,
      productId: product.id,
      instanceId: "edd-instance",
      siteUrl: "https://example.test",
      siteUrlNormalized: "https://example.test",
      kind: "production",
      firstSeenAt: imported,
      lastSeenAt: imported,
    }),
  ]);
  async function writeHistory(
    sourceId: string,
    kind: "new" | "renewal",
    paidAt: string,
    at = imported,
  ) {
    expect(
      await writeEddHistoricalSale(
        { db, d1: env.DB, auth: { sellerId, scope: "admin", apiKeyId: "fixture" } },
        { connectionId: ids.source, brandId: brand.id, storeSlug: "wordpress" },
        {
          sourceId,
          customerId: ids.customer,
          sourceLicenseIds: ["10"],
          kind,
          amount: 1700,
          currency: "USD",
          paidAt,
        },
        [
          {
            sourceId: "10",
            licenseId: ids.license,
            keyNormalized: fixtureKey,
            productId: product.id,
            planId: plan.id,
          },
        ],
        at,
      ),
    ).toEqual({ outcome: "imported" });
    const [payment] = await db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.connectionId, ids.source), eq(payments.externalOrderId, sourceId)));
    if (!payment) throw new Error("Missing historical payment");
    return payment.id;
  }
  if (importPurchase) {
    ids.payment = await writeHistory("20", "new", firstPayment);
  } else {
    await db.insert(payments).values({
      id: ids.payment,
      sellerId,
      customerId: ids.customer,
      licenseId: ids.license,
      connectionId: ids.source,
      externalPaymentId: "edd-order:20",
      externalOrderId: "20",
      kind: "new",
      amount: 1700,
      currency: "USD",
      paidAt: firstPayment,
      importedAt: imported,
    });
  }
  const input = {
    brand: connectionBrand.id,
    provider: "paddle_classic",
    mode: "live",
    api_key: "synthetic-vendor-auth-code",
    store_id: "789",
    public_key: publicKey,
  };
  const created = await api(seller.admin, "POST", "/v1/connections", input);
  expect(created.status).toBe(200);
  expect(created.text).not.toContain(input.api_key);
  expect(created.text).not.toContain("BEGIN PUBLIC KEY");
  const connection = created.body.id as string;
  const path = `/v1/connections/${connection}/paddle-classic/subscriptions`;
  const identity = {
    license: ids.license,
    imported_payment: ids.payment,
    subscription_id: ids.subscription,
    order_id: ids.order,
    status: "active",
    observed_at: "2026-01-01T00:00:00Z",
    current_period_end: expiry,
  };
  const binding = { ...identity, recurring_amount: 3900, currency: "USD" };

  function fields(alertId: string, overrides: Record<string, string> = {}) {
    return {
      alert_id: alertId,
      alert_name: "subscription_payment_succeeded",
      subscription_id: ids.subscription,
      subscription_payment_id: "302",
      order_id: "9100-1",
      event_time: "2026-05-15 00:00:00",
      status: "active",
      initial_payment: "0",
      currency: "USD",
      sale_gross: "64.80",
      payment_tax: "10.80",
      next_bill_date: "2027-05-15",
      receipt_url: "https://example.test/private-receipt",
      ...overrides,
    };
  }
  const post = (raw: string) =>
    api(null, "POST", `/webhooks/paddle-classic/${connection}`, raw, {
      "Content-Type": "application/x-www-form-urlencoded",
    });
  const event = (id: string) =>
    env.DB.prepare(
      "SELECT id, status, body FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
    )
      .bind(connection, id)
      .first<{ id: string; status: string; body: string }>();
  async function deliver(alert: Record<string, string> & { alert_id: string }) {
    expect((await post(await signed(alert))).status).toBe(200);
    const row = await event(alert.alert_id);
    if (!row) throw new Error("Missing event");
    return consumeEvents([row.id]);
  }
  return {
    seller,
    brand,
    connection,
    ids,
    input,
    product,
    plan,
    identity,
    binding,
    path,
    fields,
    post,
    event,
    deliver,
    writeHistory,
  };
}

const oneOffOrder = "900001";
const manualRenewalOrder = "900002";

function oneOffBinding({ ids, connection, seller }: Awaited<ReturnType<typeof fixture>>) {
  const path = `/v1/connections/${connection}/paddle-classic/one-off-orders`;
  const input = { order_id: oneOffOrder, imported_payment: ids.payment, license: ids.license };
  const bind = (overrides: Record<string, string> = {}) =>
    api(seller.admin, "POST", path, { ...input, ...overrides });
  return { path, input, bind };
}

it("lists an archived full purchase refund without changing access during import or a later renewal", async () => {
  const world = await fixture({ secondBrand: true, importPurchase: true });
  const { seller, connection, ids } = world;
  expect((await api(seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  const [licenseBefore, periodsBefore, activationsBefore, subscriptionsBefore] = await Promise.all([
    db.select().from(licenses).where(eq(licenses.id, ids.license)),
    db.select().from(licensePeriods).where(eq(licensePeriods.licenseId, ids.license)),
    db.select().from(activations).where(eq(activations.licenseId, ids.license)),
    db.select().from(subscriptions).where(eq(subscriptions.licenseId, ids.license)),
  ]);
  const path = `/v1/connections/${connection}/paddle-classic/historical-adjustments`;
  const input = {
    payment: ids.payment,
    edd_order_id: "20",
    order_id: ids.order,
    adjustment_id: "701",
    kind: "refund",
    amount: 1700,
    tax_amount: 340,
    currency: "USD",
    refunded_at: "2024-06-03T00:00:00Z",
  };
  const oldAlert = {
    alert_id: "704",
    alert_name: "payment_refunded",
    order_id: ids.order,
    event_time: "2024-06-03 00:00:00",
    currency: "USD",
    refund_type: "full",
    gross_refund: "20.40",
    tax_refund: "3.40",
  } as const;
  const [classic] = await db.select().from(connections).where(eq(connections.id, connection));
  if (!classic) throw new Error("Missing Classic connection");
  const inFlight = await applyPaddleClassicAlert(
    backgroundContext(env, seller.sellerId, () => {}),
    classic,
    oldAlert,
  );
  expect((await api(seller.admin, "POST", path, { ...input, order_id: "9000-9999" })).status).toBe(
    409,
  );
  const [created, retry] = await Promise.all([
    api(seller.admin, "POST", path, input),
    api(seller.admin, "POST", path, input),
  ]);
  expect(created.status).toBe(200);
  expect(retry.body).toEqual(created.body);
  const results = await env.DB.batch([
    ...inFlight.statements,
    statement(env.DB, sql`SELECT ${inFlight.adjustmentAllowed} AS allowed`),
  ]);
  expect(results.at(-1)?.results).toEqual([{ allowed: 0 }]);
  expect((await api(seller.admin, "POST", path, { ...input, amount: 400 })).status).toBe(409);
  expect((await api(seller.admin, "POST", path, { ...input, adjustment_id: "702" })).status).toBe(
    409,
  );
  expect((await api(seller.read, "POST", path, input)).status).toBe(403);

  const ownRefund = {
    id: created.body.adjustment,
    connection_id: connection,
    external_refund_id: "701",
    kind: "refund",
    amount: 1700,
    refunded_at: "2024-06-03T00:00:00.000Z",
  };
  const [payment, listed, customer, ledger] = await Promise.all([
    api(seller.read, "GET", `/v1/payments/${ids.payment}`),
    api(seller.read, "GET", `/v1/payments/${ids.payment}/refunds`),
    api(seller.read, "GET", `/v1/customers/${ids.customer}/payments`),
    api(seller.read, "GET", "/v1/payments"),
  ]);
  expect(payment.body.refunds).toMatchObject([ownRefund]);
  expect(listed.body.refunds).toEqual(payment.body.refunds);
  expect(customer.body.payments[0].refunds).toEqual(payment.body.refunds);
  expect(ledger.body.payments[0].refunds).toEqual(payment.body.refunds);
  expect(await db.select().from(refunds).where(eq(refunds.paymentId, ids.payment))).toHaveLength(0);
  expect(
    await db
      .select()
      .from(historicalPaddleAdjustments)
      .where(eq(historicalPaddleAdjustments.paymentId, ids.payment)),
  ).toMatchObject([{ taxAmount: 340 }]);
  expect(await db.select().from(licenses).where(eq(licenses.id, ids.license))).toEqual(
    licenseBefore,
  );
  expect(
    await db.select().from(licensePeriods).where(eq(licensePeriods.licenseId, ids.license)),
  ).toEqual(periodsBefore);
  expect(await db.select().from(activations).where(eq(activations.licenseId, ids.license))).toEqual(
    activationsBefore,
  );
  expect(
    await db.select().from(subscriptions).where(eq(subscriptions.licenseId, ids.license)),
  ).toEqual(subscriptionsBefore);

  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  await world.deliver(oldAlert);
  expect(await world.event("704")).toMatchObject({ status: "failed" });
  expect(await db.select().from(refunds).where(eq(refunds.paymentId, ids.payment))).toHaveLength(0);
  expect(await db.select().from(licenses).where(eq(licenses.id, ids.license))).toEqual(
    licenseBefore,
  );

  await world.deliver(world.fields("703"));
  expect(await db.select().from(licenses).where(eq(licenses.id, ids.license))).toMatchObject([
    { disabledAt: null, paidUntil: "2027-06-01T00:00:00.000Z" },
  ]);
  expect(await db.select().from(activations).where(eq(activations.licenseId, ids.license))).toEqual(
    activationsBefore,
  );
});

it("rejects historical adjustment evidence belonging to another order, time, currency or seller", async () => {
  const { seller, connection, ids } = await fixture();
  const another = await seedSeller("Another seller");
  const path = `/v1/connections/${connection}/paddle-classic/historical-adjustments`;
  const input = {
    payment: ids.payment,
    edd_order_id: "20",
    order_id: ids.order,
    adjustment_id: "801",
    kind: "chargeback",
    amount: 1700,
    currency: "USD",
    refunded_at: "2024-06-03T00:00:00Z",
  };
  for (const wrong of [
    { edd_order_id: "21" },
    { currency: "EUR" },
    { refunded_at: "2024-05-01T00:00:00Z" },
    { refunded_at: "2025-07-01T00:00:00Z" },
    { amount: 1701 },
  ]) {
    expect((await api(seller.admin, "POST", path, { ...input, ...wrong })).status).toBe(409);
  }
  expect((await api(another.admin, "POST", path, input)).status).toBe(404);
  expect(
    await db
      .select()
      .from(historicalPaddleAdjustments)
      .where(eq(historicalPaddleAdjustments.paymentId, ids.payment)),
  ).toHaveLength(0);
  await db.update(payments).set({ licenseId: null }).where(eq(payments.id, ids.payment));
  const created = await api(seller.admin, "POST", path, input);
  expect(created.status).toBe(200);
  await db.update(connections).set({ state: "closed" }).where(eq(connections.id, connection));
  expect((await api(seller.admin, "POST", path, input)).body).toEqual(created.body);
  expect(
    (await api(seller.read, "GET", `/v1/payments/${ids.payment}/refunds`)).body.refunds,
  ).toMatchObject([{ kind: "chargeback", amount: 1700 }]);
  expect(await db.select().from(licenses).where(eq(licenses.id, ids.license))).toMatchObject([
    { disabledAt: null, paidUntil: expiry },
  ]);
});

it("shows only the remaining amount of a live full refund after an archived partial refund", async () => {
  const world = await fixture({ importPurchase: true });
  const { seller, connection, ids, brand } = world;
  expect((await api(seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  const path = `/v1/connections/${connection}/paddle-classic/historical-adjustments`;
  const input = {
    payment: ids.payment,
    edd_order_id: "20",
    order_id: ids.order,
    adjustment_id: "901",
    kind: "refund",
    amount: 400,
    currency: "USD",
    refunded_at: "2024-06-03T00:00:00Z",
  };
  expect((await api(seller.admin, "POST", path, input)).status).toBe(200);
  const session = await api(seller.admin, "POST", `/v1/customers/${ids.customer}/sessions`);
  expect(session.status).toBe(200);
  const account = () => api(session.body.token, "GET", `/v1/account?brand=${brand.id}`);
  expect((await account()).body.licenses[0].payments).toEqual([
    expect.objectContaining({ id: ids.payment, provider: "paddle_classic", refunded_amount: 400 }),
  ]);
  expect((await api(seller.admin, "POST", path, { ...input, kind: "chargeback" })).status).toBe(
    409,
  );
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  await world.deliver({
    alert_id: "902",
    alert_name: "payment_refunded",
    order_id: ids.order,
    event_time: "2026-05-15 00:00:00",
    currency: "USD",
    refund_type: "full",
    gross_refund: "13.00",
    tax_refund: "0.00",
  });
  const refundList = await api(seller.read, "GET", `/v1/payments/${ids.payment}/refunds`);
  expect(refundList.body.refunds).toMatchObject([{ amount: 400 }, { amount: 1300 }]);
  expect((await account()).body.licenses[0].payments).toEqual([
    expect.objectContaining({ id: ids.payment, refunded_amount: 1700 }),
  ]);
  expect(await db.select().from(licenses).where(eq(licenses.id, ids.license))).toMatchObject([
    { disabledReason: "refund" },
  ]);
});

it("rejects binding an archived standalone order to a different EDD payment", async () => {
  const world = await fixture({ importPurchase: true });
  const { seller, connection, ids } = world;
  const another = await world.writeHistory("21", "new", firstPayment);
  const archived = await api(
    seller.admin,
    "POST",
    `/v1/connections/${connection}/paddle-classic/historical-adjustments`,
    {
      payment: ids.payment,
      edd_order_id: "20",
      order_id: oneOffOrder,
      adjustment_id: "1001",
      kind: "refund",
      amount: 1700,
      currency: "USD",
      refunded_at: "2024-06-03T00:00:00Z",
    },
  );
  expect(archived.status).toBe(200);
  const { bind } = oneOffBinding(world);
  expect((await bind({ imported_payment: another })).status).toBe(409);
  expect((await bind()).body).toEqual({ payment: ids.payment });
});

it("settles signed standalone adjustments against two exact EDD payments on one license", async () => {
  const world = await fixture({ secondBrand: true, importPurchase: true });
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const { ids, connection } = world;
  const renewal = await world.writeHistory(
    "21",
    "renewal",
    "2025-06-15T00:00:00.000Z",
    "2025-06-16T00:00:00.000Z",
  );
  const { bind } = oneOffBinding(world);
  const periodRows = () =>
    db.select().from(licensePeriods).where(eq(licensePeriods.licenseId, ids.license));
  const paymentRows = () => db.select().from(payments).where(eq(payments.licenseId, ids.license));
  const periodsBefore = await periodRows();
  const paymentsBefore = await paymentRows();
  const refund = {
    alert_id: "81",
    alert_name: "payment_refunded",
    order_id: oneOffOrder,
    event_time: "2026-05-15 00:00:00",
    currency: "USD",
    refund_type: "partial",
    gross_refund: "12.00",
    tax_refund: "2.00",
  };
  const dispute = {
    alert_id: "82",
    alert_name: "payment_dispute_created",
    order_id: manualRenewalOrder,
    event_time: refund.event_time,
    currency: refund.currency,
  };
  await world.deliver(refund);
  await world.deliver(dispute);
  expect(await world.event("81")).toMatchObject({ status: "pending" });
  expect(await world.event("82")).toMatchObject({ status: "pending" });
  expect(await db.select().from(refunds).where(eq(refunds.connectionId, connection))).toEqual([]);

  for (const result of await Promise.all([bind(), bind()])) {
    expect(result).toMatchObject({ status: 200, body: { payment: ids.payment } });
  }
  for (const order_id of [oneOffOrder, ids.order]) {
    expect(
      (await api(world.seller.admin, "POST", world.path, { ...world.identity, order_id })).status,
    ).toBe(409);
  }
  expect((await bind({ order_id: manualRenewalOrder, imported_payment: renewal })).status).toBe(
    409,
  );
  expect(
    await bind({
      order_id: manualRenewalOrder,
      imported_payment: renewal,
      order_mode: "manual_renewal",
    }),
  ).toMatchObject({ status: 200, body: { payment: renewal } });
  for (const alert of [refund, dispute, refund, dispute]) await world.deliver(alert);
  const wrongRefund = {
    ...refund,
    alert_id: "83",
    alert_name: "subscription_payment_refunded",
    subscription_id: ids.subscription,
    subscription_payment_id: "901",
    initial_payment: "1",
  };
  await world.deliver(wrongRefund);
  expect(await world.event("83")).toMatchObject({ status: "pending" });
  expect(await world.event("81")).toMatchObject({ status: "processed" });
  expect(await world.event("82")).toMatchObject({ status: "processed" });
  expect(
    await db
      .select({ payment: refunds.paymentId, kind: refunds.kind, amount: refunds.amount })
      .from(refunds)
      .where(eq(refunds.connectionId, connection))
      .orderBy(refunds.externalRefundId),
  ).toEqual([
    { payment: ids.payment, kind: "refund", amount: 1000 },
    { payment: renewal, kind: "chargeback", amount: 1700 },
  ]);
  expect(
    await db.select().from(subscriptions).where(eq(subscriptions.connectionId, connection)),
  ).toEqual([]);
  expect(await periodRows()).toEqual(periodsBefore);
  expect(await paymentRows()).toEqual(paymentsBefore);
  const receipt = {
    ...refund,
    alert_id: "84",
    alert_name: "payment_succeeded",
    receipt_url: "https://example.test/standalone-receipt",
  };
  for (const alert of [receipt, { ...receipt, receipt_url: "https://example.test/duplicate" }]) {
    expect((await world.post(await signed(alert))).status).toBe(200);
  }
  expect(await world.event("84")).toBeNull();
  expect((await paymentRows()).map(({ id, receiptUrl }) => ({ id, receiptUrl }))).toEqual(
    paymentsBefore.map(({ id }) => ({
      id,
      receiptUrl: id === ids.payment ? receipt.receipt_url : null,
    })),
  );
  expect(
    await env.DB.prepare("SELECT disabled_reason, paid_until FROM licenses WHERE id = ?")
      .bind(ids.license)
      .first(),
  ).toEqual({ disabled_reason: "chargeback", paid_until: expiry });
});

it.each(["USD", "EUR"])(
  "binds a deferred standalone receipt only for the payment currency (%s)",
  async (currency) => {
    const world = await fixture({ importPurchase: true });
    const { bind } = oneOffBinding(world);
    const receipt = {
      alert_id: "84",
      alert_name: "payment_succeeded",
      order_id: oneOffOrder,
      event_time: "2026-05-15 00:00:00",
      currency,
      receipt_url: "https://example.test/deferred-receipt",
    };
    const session = await api(
      world.seller.admin,
      "POST",
      `/v1/customers/${world.ids.customer}/sessions`,
    );
    const buyerReceipt = () =>
      api(session.body.token, "POST", `/v1/account/payments/${world.ids.payment}/receipt-link`);
    expect((await world.post(await signed(receipt))).status).toBe(200);
    expect((await buyerReceipt()).status).toBe(404);
    expect((await bind({ license: "lic_wrong" })).status).toBe(409);
    expect((await bind()).body).toEqual({ payment: world.ids.payment });
    expect((await bind()).body).toEqual({ payment: world.ids.payment });
    if (currency === "USD") {
      expect(await buyerReceipt()).toMatchObject({
        status: 200,
        body: { url: receipt.receipt_url },
      });
    } else {
      expect((await buyerReceipt()).status).toBe(404);
    }
  },
);

it("counts a new standalone receipt toward a trial seller's events, and refuses it over the limit", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const world = await fixture();
  const { sellerId } = world.seller;
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE sellers SET trial_ends_at = '2099-01-01T00:00:00.000Z' WHERE id = ?",
    ).bind(sellerId),
    env.DB.prepare("INSERT INTO seller_event_usage (id, seller_id, bytes) VALUES (?, ?, ?)").bind(
      `seu_${sellerId}`,
      sellerId,
      99_990_000,
    ),
    env.DB.prepare("UPDATE seller_event_usage SET updated_at = ? WHERE seller_id = ?").bind(
      new Date().toISOString(),
      sellerId,
    ),
  ]);
  const send = async (order_id: string) =>
    world.post(
      await signed({
        alert_id: "84",
        alert_name: "payment_succeeded",
        order_id,
        event_time: "2026-05-15 00:00:00",
        currency: "USD",
        receipt_url: "https://example.test/receipt",
      }),
    );
  const statuses = [];
  for (const order of ["900001", "900001", "900002", "900003", "900001", "900002"]) {
    statuses.push((await send(order)).status);
  }
  expect(statuses).toEqual([200, 200, 200, 429, 200, 200]);
  expect(
    await env.DB.prepare("SELECT bytes FROM seller_event_usage WHERE seller_id = ?")
      .bind(sellerId)
      .first("bytes"),
  ).toBe(99_998_000);
  const stored = await db
    .select()
    .from(externalRefs)
    .where(eq(externalRefs.connectionId, world.connection));
  expect(stored.map((ref) => ref.externalId).sort()).toEqual(["900001", "900002"]);
});

it("does not store standalone receipts on sandbox connections", async () => {
  const world = await fixture();
  const { sellerId } = world.seller;
  await env.DB.prepare("UPDATE sellers SET trial_ends_at = '2099-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(sellerId)
    .run();
  await db.update(connections).set({ mode: "sandbox" }).where(eq(connections.id, world.connection));
  const raw = await signed({
    alert_id: "84",
    alert_name: "payment_succeeded",
    order_id: oneOffOrder,
    event_time: "2026-05-15 00:00:00",
    currency: "USD",
    receipt_url: "https://example.test/receipt",
  });
  expect((await world.post(raw)).status).toBe(200);
  expect(
    await db.select().from(externalRefs).where(eq(externalRefs.connectionId, world.connection)),
  ).toEqual([]);
  expect(
    await env.DB.prepare("SELECT bytes FROM seller_event_usage WHERE seller_id = ?")
      .bind(sellerId)
      .first("bytes"),
  ).toBeNull();
});

it("fills country from signed standalone success only for an exactly bound payment", async () => {
  const world = await fixture({ importPurchase: true });
  const { bind } = oneOffBinding(world);
  const country = () =>
    env.DB.prepare("SELECT country FROM customers WHERE id = ?")
      .bind(world.ids.customer)
      .first("country");
  const success = {
    alert_id: "84",
    alert_name: "payment_succeeded",
    order_id: oneOffOrder,
    event_time: "2026-05-15 00:00:00",
    currency: "USD",
    country: " ca ",
  };
  await world.post(await signed(success));
  expect(await country()).toBeNull();
  expect((await bind()).status).toBe(200);
  for (const fields of [
    { ...success, order_id: manualRenewalOrder },
    { ...success, currency: "EUR" },
    { ...success, country: "ZZ" },
  ]) {
    expect((await world.post(await signed(fields))).status).toBe(200);
    expect(await country()).toBeNull();
  }
  expect((await world.post(await signed(success))).status).toBe(200);
  expect((await world.post(await signed({ ...success, country: "JP" }))).status).toBe(200);
  expect(await country()).toBe("CA");
});

it("requires admin access, a live open connection and a uniquely imported EDD order", async () => {
  const world = await fixture();
  const { ids, seller, connection } = world;
  const { bind, path, input } = oneOffBinding(world);
  expect((await api(seller.read, "POST", path, input)).status).toBe(403);
  const foreign = await seedSeller();
  expect((await api(foreign.admin, "POST", path, input)).status).toBe(404);
  expect((await bind({ order_id: "9000-1" })).status).toBe(400);
  expect((await bind({ order_id: "0001" })).status).toBe(400);
  expect((await bind()).status).toBe(409);

  const verified = await world.writeHistory("21", "new", firstPayment);
  const evidence = { imported_payment: verified };
  const orderRef = and(
    eq(externalRefs.connectionId, ids.source),
    eq(externalRefs.externalId, "21:10"),
  );
  await db.update(externalRefs).set({ externalId: "21:010" }).where(orderRef);
  expect((await bind(evidence)).status).toBe(409);
  await db
    .update(externalRefs)
    .set({ externalId: "21:10" })
    .where(and(eq(externalRefs.connectionId, ids.source), eq(externalRefs.externalId, "21:010")));
  await db.insert(externalRefs).values({
    id: "xrf_ambiguous_order",
    sellerId: seller.sellerId,
    connectionId: ids.source,
    kind: "edd-order-license",
    externalId: "21:11",
    targetId: ids.license,
  });
  expect((await bind(evidence)).status).toBe(409);
  await db.delete(externalRefs).where(eq(externalRefs.id, "xrf_ambiguous_order"));
  await db.update(externalRefs).set({ sellerId: foreign.sellerId }).where(orderRef);
  expect((await bind(evidence)).status).toBe(409);
  await db.update(externalRefs).set({ sellerId: seller.sellerId }).where(orderRef);

  const importedPayment = eq(payments.id, verified);
  await db.update(payments).set({ externalSubscriptionId: "121" }).where(importedPayment);
  expect((await bind(evidence)).status).toBe(409);
  await db.update(payments).set({ externalSubscriptionId: null }).where(importedPayment);
  await db.update(payments).set({ kind: "upgrade" }).where(importedPayment);
  expect((await bind({ ...evidence, order_mode: "manual_renewal" })).status).toBe(409);
  await db.update(payments).set({ kind: "new" }).where(importedPayment);

  const otherBrand = (await seedCatalog(seller, "-other-source")).brand;
  const source = eq(connections.id, ids.source);
  await db.update(connections).set({ brandId: otherBrand.id }).where(source);
  expect((await bind(evidence)).status).toBe(409);
  await db.update(connections).set({ brandId: world.input.brand }).where(source);
  const classic = eq(connections.id, connection);
  await db.update(connections).set({ mode: "sandbox" }).where(classic);
  expect((await bind(evidence)).status).toBe(400);
  await db.update(connections).set({ mode: "live", state: "closed" }).where(classic);
  expect((await bind(evidence)).status).toBe(400);
  expect(
    await db.select().from(externalRefs).where(eq(externalRefs.connectionId, connection)),
  ).toEqual([]);
});

it("keeps standalone, subscription and native Classic order identities exclusive", async () => {
  const world = await fixture({ importPurchase: true });
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const { ids, connection, seller, path, identity } = world;
  const { bind } = oneOffBinding(world);
  expect(
    (await api(seller.admin, "POST", path, { ...identity, order_id: oneOffOrder })).status,
  ).toBe(200);
  expect((await bind()).status).toBe(409);
  expect((await bind({ order_id: "900003" })).status).toBe(409);

  const renewal = await world.writeHistory("21", "renewal", "2025-05-15T00:00:00.000Z");
  const evidence = { imported_payment: renewal, order_mode: "manual_renewal" };
  expect((await bind(evidence)).status).toBe(409);
  expect((await bind({ ...evidence, order_id: manualRenewalOrder })).status).toBe(200);
  expect((await bind({ ...evidence, order_id: "900003" })).status).toBe(409);
  const paymentPath = `/v1/connections/${connection}/paddle-classic/payments`;
  const bindRenewal = (order_id: string, imported_payment: string) =>
    api(seller.admin, "POST", paymentPath, {
      subscription_id: ids.subscription,
      subscription_payment_id: "901",
      imported_payment,
      order_id,
    });
  const otherRenewal = await world.writeHistory("22", "renewal", "2025-05-16T00:00:00.000Z");
  expect((await bindRenewal(manualRenewalOrder, otherRenewal)).status).toBe(409);
  expect((await bindRenewal("9100-2", renewal)).status).toBe(409);

  const native = world.fields("84", { order_id: "900003" });
  await world.deliver(native);
  expect(await world.event("84")).toMatchObject({ status: "processed" });
  expect(
    (await bind({ ...evidence, imported_payment: otherRenewal, order_id: native.order_id })).status,
  ).toBe(409);
  expect((await bindRenewal("900004", otherRenewal)).status).toBe(200);
  expect(
    (await bind({ ...evidence, imported_payment: otherRenewal, order_id: "900005" })).status,
  ).toBe(409);
  await world.deliver(
    world.fields("85", { order_id: manualRenewalOrder, subscription_payment_id: "902" }),
  );
  expect(await world.event("85")).toMatchObject({ status: "failed" });
  await world.deliver({
    ...native,
    alert_id: "86",
    alert_name: "subscription_payment_refunded",
    order_id: manualRenewalOrder,
    refund_type: "full",
    gross_refund: "64.80",
    tax_refund: "10.80",
  });
  expect(await world.event("86")).toMatchObject({ status: "pending" });
  expect(await db.select().from(refunds).where(eq(refunds.connectionId, connection))).toEqual([]);
  expect(
    await db
      .select({ order: payments.externalOrderId })
      .from(payments)
      .where(eq(payments.connectionId, connection)),
  ).toEqual([{ order: native.order_id }]);
});

it("keeps a covered signed Classic renewal on its historical EDD payment without a price lock", async () => {
  const world = await fixture();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const { ids, seller } = world;
  expect((await api(seller.admin, "POST", world.path, world.identity)).status).toBe(200);
  const licensePath = `/v1/licenses/${ids.license}`;
  const { body: before } = await api(seller.admin, "GET", licensePath);
  const caughtUpExpiry = "2027-06-01T00:00:00.000Z";
  const coverage = "2026-05-15T00:00:00.000Z";
  const historicalRenewal = `${ids.payment}_catchup`;
  await db.insert(payments).values({
    id: historicalRenewal,
    sellerId: seller.sellerId,
    customerId: ids.customer,
    licenseId: ids.license,
    connectionId: ids.source,
    externalPaymentId: "edd-order:21",
    externalOrderId: "21",
    kind: "renewal",
    amount: 5400,
    currency: "USD",
    paidAt: coverage,
    importedAt: "2026-05-17T00:00:00.000Z",
  });
  const catchUp = await api(
    seller.admin,
    "POST",
    `/v1/imports/edd/licenses/${ids.license}/catch-up`,
    {
      source: ids.source,
      brand: world.input.brand,
      store_slug: "wordpress",
      source_license: "10",
      key: fixtureKey,
      customer: ids.customer,
      product: before.product_id,
      plan: before.plan_id,
      expected: {
        paid_until: expiry,
        activation_limit: 3,
        license_updated_at: before.updated_at,
        period_created_at: imported,
        period_updated_at: before.periods[0].updated_at,
        observed_at: null,
        payment_covered_through: null,
      },
      observed: {
        paid_until: caughtUpExpiry,
        status: "active",
        at: "2026-05-17T00:00:00.000Z",
        payment_covered_through: coverage,
      },
    },
  );
  expect(catchUp).toMatchObject({ status: 200, body: { outcome: "applied" } });

  const covered = world.fields("70", { country: " ca " });
  const country = () =>
    env.DB.prepare("SELECT country FROM customers WHERE id = ?")
      .bind(ids.customer)
      .first("country");
  await world.deliver(covered);
  const pending = await world.event("70");
  expect(pending).toMatchObject({ status: "pending" });
  expect(JSON.parse(pending?.body ?? "null")).toMatchObject({ country: "CA" });
  expect(await country()).toBeNull();
  const paymentPath = `/v1/connections/${world.connection}/paddle-classic/payments`;
  expect(
    await api(seller.admin, "POST", paymentPath, {
      subscription_id: ids.subscription,
      imported_payment: historicalRenewal,
      order_id: covered.order_id,
      subscription_payment_id: covered.subscription_payment_id,
    }),
  ).toMatchObject({ status: 200, body: { payment: historicalRenewal } });
  await world.deliver({ ...covered, alert_id: "73", order_id: "9100-99", country: "FR" });
  expect(await country()).toBeNull();
  await world.deliver(covered);
  expect(await world.event("70")).toMatchObject({ status: "processed" });
  expect(await country()).toBe("CA");
  expect(await api(seller.admin, "GET", licensePath)).toMatchObject({
    status: 200,
    body: {
      paid_until: caughtUpExpiry,
      periods: [{ created_at: imported, ends_at: caughtUpExpiry }],
    },
  });

  const later = world.fields("71", {
    order_id: "9100-2",
    subscription_payment_id: "303",
    event_time: "2026-05-16 00:00:00",
    country: "JP",
  });
  await world.deliver(later);
  await world.deliver({ ...later, alert_id: "72" });
  expect(await world.event("71")).toMatchObject({ status: "processed" });
  expect(await world.event("72")).toMatchObject({ status: "processed" });
  expect(await country()).toBe("CA");
  expect(await api(seller.admin, "GET", licensePath)).toMatchObject({
    status: 200,
    body: {
      paid_until: "2028-06-01T00:00:00.000Z",
      periods: [
        { created_at: imported, ends_at: caughtUpExpiry },
        { starts_at: caughtUpExpiry, ends_at: "2028-06-01T00:00:00.000Z" },
      ],
    },
  });
  expect(
    await db
      .select({ id: payments.externalPaymentId })
      .from(payments)
      .where(eq(payments.connectionId, world.connection)),
  ).toEqual([{ id: "303" }]);
});

it("verifies the output of PHP ksort and serialize with blank and UTF-8 form values", async () => {
  const fields = { passthrough: 'café + "☕"', blank: "", alert_id: "42" };
  const canonical =
    'a:3:{s:8:"alert_id";s:2:"42";s:5:"blank";s:0:"";s:11:"passthrough";s:13:"café + "☕"";}';
  const raw = await signed(fields, canonical);
  expect(await authenticatePaddleClassic(raw, publicKey)).toEqual(fields);
  expect(await authenticatePaddleClassic(`${raw}&alert_id=42`, publicKey)).toBeNull();
});

it("keeps a Classic renewal pending if EDD coverage changes before the batch commits", async () => {
  const world = await fixture();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const binding = { ...world.binding, status: "paused", current_period_end: null };
  expect((await api(world.seller.admin, "POST", world.path, binding)).status).toBe(200);
  const renewal = world.fields("75");
  expect((await world.post(await signed(renewal))).status).toBe(200);
  const queued = await world.event("75");
  if (!queued) throw new Error("Missing event");

  const batch = env.DB.batch.bind(env.DB);
  vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
    await env.DB.prepare(
      "UPDATE license_periods SET edd_payment_covered_through = ? WHERE license_id = ?",
    )
      .bind("2026-05-15T00:00:00.000Z", world.ids.license)
      .run();
    return batch(statements);
  });
  await consumeEvents([queued.id]);

  expect(await world.event("75")).toMatchObject({ status: "pending" });
  expect(
    await db.select().from(subscriptions).where(eq(subscriptions.connectionId, world.connection)),
  ).toMatchObject([{ status: "paused", currentPeriodEnd: null }]);
  expect(
    await db
      .select({ id: payments.id })
      .from(payments)
      .where(eq(payments.connectionId, world.connection)),
  ).toEqual([]);
});

it("reads the original Classic cutoff and settles renewals before the EDD coverage migration", async () => {
  const world = await fixture();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  await env.DB.prepare(
    "ALTER TABLE license_periods RENAME COLUMN edd_payment_covered_through TO future_coverage",
  ).run();
  try {
    expect((await api(world.seller.admin, "POST", world.path, world.binding)).status).toBe(200);
    await world.deliver(world.fields("73", { event_time: "2025-06-01 00:00:00" }));
    expect(await world.event("73")).toMatchObject({ status: "pending" });
    await world.deliver(world.fields("74"));
    expect(await world.event("74")).toMatchObject({ status: "processed" });
    expect(await api(world.seller.admin, "GET", `/v1/licenses/${world.ids.license}`)).toMatchObject(
      {
        status: 200,
        body: { paid_until: "2027-06-01T00:00:00.000Z" },
      },
    );
  } finally {
    await env.DB.prepare(
      "ALTER TABLE license_periods RENAME COLUMN future_coverage TO edd_payment_covered_through",
    ).run();
  }
});

it("rejects a tampered alert before recording or enqueueing it", async () => {
  const world = await fixture();
  const send = vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const raw = (await signed(world.fields("20"))).replace("64.80", "65.80");
  expect((await world.post(raw)).status).toBe(401);
  expect(await world.event("20")).toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect(
    await env.DB.prepare("SELECT id FROM payments WHERE connection_id = ?")
      .bind(world.connection)
      .first(),
  ).toBeNull();
});

it("refuses an alert that is not a form body, is over 1 MB, or names no open connection", async () => {
  const world = await fixture();
  const raw = await signed(world.fields("21"));
  const path = `/webhooks/paddle-classic/${world.connection}`;
  expect((await api(null, "POST", path, raw, { "Content-Type": "application/json" })).status).toBe(
    400,
  );
  expect((await world.post(`${raw}&pad=${"x".repeat(1_000_001)}`)).status).toBe(413);
  const form = { "Content-Type": "application/x-www-form-urlencoded" };
  expect(
    (await api(null, "POST", "/webhooks/paddle-classic/not-a-connection", raw, form)).status,
  ).toBe(404);
  expect(
    (await api(null, "POST", "/webhooks/paddle-classic/con_unknown0000000000", raw, form)).status,
  ).toBe(404);
  expect(await world.event("21")).toBeNull();
});

it("acknowledges unrelated signed Classic alerts without storing them", async () => {
  const world = await fixture();
  const send = vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const alert = {
    alert_id: "20",
    alert_name: "order_processing_completed",
    event_time: "2026-11-20 00:00:00",
  };
  const received = await world.post(await signed(alert));
  expect(received.status).toBe(200);
  expect(received.body).toEqual({ ok: true });
  expect(await world.event(alert.alert_id)).toBeNull();
  expect(send).not.toHaveBeenCalled();

  const invalidRenewal = { ...alert, alert_name: "subscription_payment_succeeded" };
  expect((await world.post(await signed(invalidRenewal))).status).toBe(400);
  expect(await world.event(alert.alert_id)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("fills the buyer country of the bound initial Classic payment", async () => {
  const world = await fixture();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  expect((await api(world.seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  const initial = world.fields("21", {
    initial_payment: "1",
    order_id: world.ids.order,
    subscription_payment_id: "301",
    event_time: "2024-06-01 00:00:00",
    country: "JP",
  });
  const country = () =>
    env.DB.prepare("SELECT country FROM customers WHERE id = ?")
      .bind(world.ids.customer)
      .first("country");
  await world.deliver({ ...initial, alert_id: "20", order_id: "9000-99" });
  expect(await country()).toBeNull();
  await world.deliver(initial);
  expect(await world.event("21")).toMatchObject({ status: "processed" });
  expect(await country()).toBe("JP");
});

it("retries a missing binding, dedupes an imported first payment and renews the same license once", async () => {
  const world = await fixture();
  const send = vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  send.mockRejectedValueOnce(new Error("synthetic queue outage"));
  const renewal = world.fields("20", { payment_method: "wire-transfer", country: "AU" });
  const country = () =>
    env.DB.prepare("SELECT country FROM customers WHERE id = ?")
      .bind(world.ids.customer)
      .first("country");
  expect((await world.post(await signed(renewal))).status).toBe(500);
  expect(await world.event("20")).toMatchObject({ status: "pending" });
  await world.deliver(renewal);
  expect(await world.event("20")).toMatchObject({ status: "pending" });
  expect(await country()).toBeNull();

  const foreign = await seedSeller();
  expect((await api(foreign.admin, "POST", world.path, world.binding)).status).toBe(404);
  expect((await api(world.seller.read, "POST", world.path, world.binding)).status).toBe(403);
  expect(
    (
      await api(world.seller.admin, "POST", world.path, {
        ...world.binding,
        imported_payment: "pay_unknown",
      })
    ).status,
  ).toBe(409);
  const bound = await api(world.seller.admin, "POST", world.path, world.binding);
  expect(bound.status, bound.text).toBe(200);
  expect(await api(world.seller.admin, "POST", world.path, world.binding)).toMatchObject({
    status: 200,
    body: bound.body,
  });

  await world.deliver(
    world.fields("21", {
      initial_payment: "1",
      order_id: world.ids.order,
      subscription_payment_id: "301",
      event_time: "2024-06-01 00:00:00",
    }),
  );
  expect(await world.event("21")).toMatchObject({ status: "processed" });
  expect(
    await env.DB.prepare("SELECT count(*) FROM payments WHERE license_id = ?")
      .bind(world.ids.license)
      .first("count(*)"),
  ).toBe(1);

  await world.deliver(renewal);
  await world.deliver(world.fields("22", { payment_method: "wire-transfer" }));
  expect(await country()).toBe("AU");
  expect((await world.post(await signed(renewal))).body).toEqual({
    received: true,
    duplicate: true,
  });
  expect(await world.event("20")).toMatchObject({ status: "processed" });
  expect(JSON.parse((await world.event("20"))?.body ?? "{}")).toMatchObject({
    receipt_url: "https://example.test/private-receipt",
  });
  expect(
    await env.DB.prepare(
      "SELECT key, paid_until, activation_limit, locked_renewal_amount FROM licenses WHERE id = ?",
    )
      .bind(world.ids.license)
      .first(),
  ).toEqual({
    key: fixtureKey,
    paid_until: "2027-06-01T00:00:00.000Z",
    activation_limit: 3,
    locked_renewal_amount: 3900,
  });
  expect(
    await env.DB.prepare("SELECT instance_id FROM activations WHERE license_id = ?")
      .bind(world.ids.license)
      .first("instance_id"),
  ).toBe("edd-instance");
  expect(
    (
      await env.DB.prepare(
        "SELECT external_payment_id, amount, tax_amount, receipt_url FROM payments WHERE connection_id = ?",
      )
        .bind(world.connection)
        .all()
    ).results,
  ).toEqual([
    {
      external_payment_id: "302",
      amount: 5400,
      tax_amount: 1080,
      receipt_url: "https://example.test/private-receipt",
    },
  ]);

  const payment = await db
    .select({
      id: payments.id,
      customer: payments.customerId,
    })
    .from(payments)
    .where(eq(payments.connectionId, world.connection))
    .get();
  if (!payment?.customer) throw new Error("Expected a buyer's renewal");
  await db.update(payments).set({ receiptUrl: null }).where(eq(payments.id, payment.id));
  const session = await api(
    world.seller.admin,
    "POST",
    `/v1/customers/${payment.customer}/sessions`,
  );
  const oldReceipt = "https://example.test/paddle/receipt";
  const firstPage = Array.from({ length: 500 }, (_, i) => ({
    id: 303 + i,
    subscription_id: world.ids.subscription,
    is_paid: 1,
    receipt_url: "https://example.test/other",
  }));
  const offsets: (string | null)[] = [];
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(input).toBe("https://vendors.paddle.com/api/2.0/subscription/payments");
    expect(init?.method).toBe("POST");
    if (!(init?.body instanceof URLSearchParams)) throw new Error("Expected Paddle Classic form");
    expect(init.body.get("subscription_id")).toBe(world.ids.subscription);
    expect(init.body.get("is_paid")).toBe("1");
    const offset = init.body.get("offset");
    offsets.push(offset);
    return Response.json({
      success: true,
      total: 501,
      count: offset === "500" ? 1 : 500,
      response:
        offset === "500"
          ? [
              {
                id: 302,
                subscription_id: world.ids.subscription,
                is_paid: 1,
                receipt_url: oldReceipt,
              },
            ]
          : firstPage,
    });
  });
  const receipt = await api(
    session.body.token,
    "POST",
    `/v1/account/payments/${payment.id}/receipt-link`,
  );
  expect(receipt).toMatchObject({ status: 200, body: { url: oldReceipt } });
  expect(offsets).toEqual([null, "500"]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("binds a paused profile without a price, reports each Classic state over the EDD hold and settles a signed resumption once", async () => {
  const world = await fixture();
  const { seller, ids } = world;
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const lock = { lockedRenewalAmount: 2500, lockedRenewalCurrency: "EUR" };
  await db.update(licenses).set(lock).where(eq(licenses.id, ids.license));
  const identity = { ...world.identity, status: "paused", current_period_end: null };
  const bind = (input: object) => api(seller.admin, "POST", world.path, input);
  const bound = await bind(identity);
  expect(bound.status, bound.text).toBe(200);
  expect(await bind(identity)).toMatchObject({ status: 200, body: bound.body });
  const storedSubscription = () =>
    db.select().from(subscriptions).where(eq(subscriptions.connectionId, world.connection));
  expect(await storedSubscription()).toMatchObject([
    {
      id: bound.body.subscription,
      licenseId: ids.license,
      amount: null,
      currency: null,
      status: "paused",
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    },
  ]);

  const session = await api(seller.admin, "POST", `/v1/customers/${ids.customer}/sessions`);
  expect(session.status).toBe(200);
  const token = String(session.body.token);
  expect(await api(token, "GET", `/v1/account?brand=${world.input.brand}`)).toMatchObject({
    status: 200,
    body: {
      licenses: [
        {
          id: ids.license,
          key: fixtureKey,
          paid_until: expiry,
          renewable: false,
          renew_blocked_by: "subscription_paused",
          subscription: {
            status: "paused",
            current_period_end: null,
            cancel_at_period_end: false,
            manageable: true,
            manage_pages: ["update_payment", "cancel"],
          },
        },
      ],
    },
  });
  const licensePath = `/v1/licenses/${ids.license}`;
  expect(await api(seller.admin, "GET", licensePath)).toMatchObject({
    status: 200,
    body: { subscriptions: [{ status: "paused", current_period_end: null }] },
  });
  const refusesRenewal = async (message: string) => {
    for (const [key, path] of [
      [seller.admin, `/v1/licenses/${ids.license}/renewal-checkout`],
      [token, `/v1/account/licenses/${ids.license}/renew`],
    ] as const) {
      expect(await api(key, "POST", path)).toMatchObject({
        status: 409,
        body: { error: { code: "not_renewable", message: expect.stringContaining(message) } },
      });
    }
  };
  await refusesRenewal("paused subscription");

  const alert = world.fields("60");
  await world.deliver(alert);
  await world.deliver(alert);
  await world.deliver({ ...alert, alert_id: "61" });
  expect(await world.event("60")).toMatchObject({ status: "processed" });
  expect(await world.event("61")).toMatchObject({ status: "processed" });
  expect(await api(token, "GET", `/v1/account?brand=${world.input.brand}`)).toMatchObject({
    status: 200,
    body: {
      licenses: [
        {
          id: ids.license,
          key: fixtureKey,
          paid_until: "2027-06-01T00:00:00.000Z",
          renewable: false,
          renew_blocked_by: "subscription_active",
          subscription: { status: "active", current_period_end: "2027-05-15T00:00:00.000Z" },
        },
      ],
    },
  });
  await refusesRenewal("renews by itself");
  expect(
    await db.select().from(payments).where(eq(payments.connectionId, world.connection)),
  ).toMatchObject([
    {
      externalPaymentId: "302",
      licenseId: ids.license,
      amount: 5400,
      taxAmount: 1080,
      currency: "USD",
    },
  ]);
  expect(
    await db
      .select()
      .from(licensePeriods)
      .where(eq(licensePeriods.licenseId, ids.license))
      .orderBy(licensePeriods.startsAt),
  ).toMatchObject([{ endsAt: expiry }, { startsAt: expiry, endsAt: "2027-06-01T00:00:00.000Z" }]);
  expect(await db.select().from(licenses).where(eq(licenses.id, ids.license))).toMatchObject([
    { ...lock, key: fixtureKey, activationLimit: 3, paidUntil: "2027-06-01T00:00:00.000Z" },
  ]);
  expect(
    await db.select().from(activations).where(eq(activations.licenseId, ids.license)),
  ).toMatchObject([
    { instanceId: "edd-instance", siteUrl: "https://example.test", lastSeenAt: imported },
  ]);
  expect(await storedSubscription()).toMatchObject([
    { status: "active", amount: null, currency: null },
  ]);
  const accountState = async () => {
    const account = await api(token, "GET", `/v1/account?brand=${world.input.brand}`);
    const [license] = account.body.licenses;
    return { renewable: license.renewable, renew_blocked_by: license.renew_blocked_by };
  };
  const setStatus = (status: "past_due" | "canceled") =>
    db
      .update(subscriptions)
      .set({ status })
      .where(eq(subscriptions.connectionId, world.connection));
  await setStatus("past_due");
  expect(await accountState()).toEqual({ renewable: false, renew_blocked_by: "past_due" });
  await refusesRenewal("retrying");
  await setStatus("canceled");
  expect(await accountState()).toEqual({ renewable: false, renew_blocked_by: null });
  await refusesRenewal("EDD");
});

it("opens the Classic update-payment and cancel pages read from Paddle at click time and never logs them", async () => {
  const world = await fixture();
  const { seller, ids } = world;
  expect((await api(seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  const session = await api(seller.admin, "POST", `/v1/customers/${ids.customer}/sessions`);
  const token = String(session.body.token);
  const accountPath = `/v1/account?brand=${world.input.brand}`;
  const managePath = `/v1/account/licenses/${ids.license}/manage`;
  const hash = "eyJpdiI6IlU0Nk5-signed";
  const page = (kind: string) =>
    `https://subscription-management.paddle.com/subscription/${ids.subscription}/hash/${hash}/${kind}`;
  const user = (overrides: Record<string, unknown> = {}) => ({
    subscription_id: Number(ids.subscription),
    state: "active",
    update_url: page("update"),
    cancel_url: page("cancel"),
    ...overrides,
  });
  const vendor = vi.spyOn(globalThis, "fetch");
  const answer = (body: unknown) => vendor.mockImplementationOnce(async () => Response.json(body));
  const setStatus = (status: "active" | "past_due" | "paused" | "canceled") =>
    db
      .update(subscriptions)
      .set({ status })
      .where(eq(subscriptions.connectionId, world.connection));
  const subscriptionOf = async () =>
    (await api(token, "GET", accountPath)).body.licenses[0].subscription;

  expect(await subscriptionOf()).toMatchObject({
    status: "active",
    manageable: true,
    manage_pages: ["update_payment", "cancel"],
  });
  expect(vendor).not.toHaveBeenCalled();

  const log = vi.spyOn(console, "log");
  const errorLog = vi.spyOn(console, "error");
  answer({ success: true, response: [user()] });
  expect(await api(token, "POST", managePath, { page: "cancel" })).toMatchObject({
    status: 200,
    body: { url: page("cancel") },
  });
  const [url, request] = vendor.mock.calls[0] ?? [];
  expect(url).toBe("https://vendors.paddle.com/api/2.0/subscription/users");
  expect(Object.fromEntries(new URLSearchParams(String(request?.body)))).toEqual({
    vendor_id: "789",
    vendor_auth_code: world.input.api_key,
    subscription_id: ids.subscription,
  });
  answer({ success: true, response: [user()] });
  expect(await api(token, "POST", managePath)).toMatchObject({
    status: 200,
    body: { url: page("update") },
  });

  for (const [body, status, code] of [
    [{ success: false, error: { code: 107, message: world.input.api_key } }, 502, "provider_error"],
    [
      { success: true, response: [user({ cancel_url: "https://evil.example/cancel" })] },
      502,
      "provider_error",
    ],
    [
      { success: true, response: [user({ cancel_url: page("cancel").replace("https", "http") })] },
      502,
      "provider_error",
    ],
    [{ success: true, response: [] }, 404, "not_found"],
  ] as const) {
    answer(body);
    const failed = await api(token, "POST", managePath, { page: "cancel" });
    expect(failed).toMatchObject({ status, body: { error: { code } } });
    expect(failed.text).not.toContain(hash);
    expect(failed.text).not.toContain(world.input.api_key);
  }
  vendor.mockImplementationOnce(
    async () => new Response(`down ${page("update")}`, { status: 500 }),
  );
  expect(await api(token, "POST", managePath)).toMatchObject({ status: 502 });
  expect(JSON.stringify([log.mock.calls, errorLog.mock.calls])).not.toContain(hash);
  expect(JSON.stringify([log.mock.calls, errorLog.mock.calls])).not.toContain(world.input.api_key);

  await setStatus("past_due");
  expect(await subscriptionOf()).toMatchObject({
    manageable: true,
    manage_pages: ["update_payment"],
  });
  const calls = vendor.mock.calls.length;
  expect(await api(token, "POST", managePath, { page: "cancel" })).toMatchObject({
    status: 404,
    body: { error: { code: "not_found" } },
  });
  expect(await api(token, "POST", managePath, { page: "portal" })).toMatchObject({ status: 404 });
  expect(vendor.mock.calls).toHaveLength(calls);
  answer({ success: true, response: [user({ state: "past_due" })] });
  expect(await api(token, "POST", managePath)).toMatchObject({ body: { url: page("update") } });

  await setStatus("paused");
  expect(await subscriptionOf()).toMatchObject({ manage_pages: ["update_payment", "cancel"] });
  await setStatus("canceled");
  expect(await subscriptionOf()).toMatchObject({ manageable: false, manage_pages: [] });
  expect(await api(token, "POST", managePath)).toMatchObject({ status: 404 });
  expect(vendor.mock.calls).toHaveLength(calls + 1);
});

it("rule-12: a Classic invoice cannot hide an older authoritative pause", async () => {
  const world = await fixture();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  expect((await api(world.seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  const grace = () =>
    env.DB.prepare(
      "SELECT status, grace_snapshot_at, grace_blocked FROM subscriptions WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first();
  await world.deliver(
    world.fields("59", {
      alert_name: "subscription_updated",
      event_time: "2026-01-01 00:00:00",
      status: "paused",
    }),
  );
  expect(await grace()).toEqual({ status: "active", grace_snapshot_at: null, grace_blocked: 0 });
  await world.deliver(world.fields("60"));
  await world.deliver(
    world.fields("61", {
      alert_name: "subscription_updated",
      event_time: "2026-04-15 00:00:00",
      status: "paused",
    }),
  );
  expect(await grace()).toEqual({
    status: "active",
    grace_snapshot_at: "2026-04-15T00:00:00.000Z",
    grace_blocked: 1,
  });
  await world.deliver(
    world.fields("68", {
      subscription_payment_id: "303",
      order_id: "9100-2",
      event_time: "2026-06-15 00:00:00",
    }),
  );
  await world.deliver(
    world.fields("69", {
      alert_name: "subscription_updated",
      event_time: "2026-05-01 00:00:00",
      status: "paused",
    }),
  );
  await world.deliver(
    world.fields("70", {
      subscription_payment_id: "304",
      order_id: "9100-3",
      event_time: "2026-07-15 00:00:00",
    }),
  );
  await world.deliver(
    world.fields("71", {
      alert_name: "subscription_updated",
      event_time: "2026-07-01 00:00:00",
      status: "paused",
    }),
  );
  expect(await grace()).toEqual({
    status: "active",
    grace_snapshot_at: "2026-04-15T00:00:00.000Z",
    grace_blocked: 0,
  });
});

it("clears a Classic billing date on pause and applies only a strictly newer status snapshot", async () => {
  const world = await fixture();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  expect((await api(world.seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  const sub = () =>
    db.select().from(subscriptions).where(eq(subscriptions.connectionId, world.connection));
  const update = (id: string, time: string, status: string, date: string) =>
    world.fields(id, {
      alert_name: "subscription_updated",
      event_time: time,
      status,
      next_bill_date: date,
    });
  const pausedAt = "2026-05-15 00:00:00";
  const pause = update("62", pausedAt, "paused", "");
  await world.deliver(pause);
  expect(await world.event("62")).toMatchObject({ status: "processed" });
  await world.deliver(update("63", "2026-05-14 00:00:00", "past_due", "2026-06-01"));
  await world.deliver(update("64", pausedAt, "active", "2026-06-01"));
  expect(await sub()).toMatchObject([
    { status: "paused", currentPeriodEnd: null, providerUpdatedAt: "2026-05-15T00:00:00.000Z" },
  ]);

  await world.deliver(update("65", "2026-05-16 00:00:00", "active", "2027-05-16"));
  await world.deliver({ ...pause, alert_id: "66" });
  expect(await sub()).toMatchObject([
    {
      status: "active",
      currentPeriodEnd: "2027-05-16T00:00:00.000Z",
      providerUpdatedAt: "2026-05-16T00:00:00.000Z",
    },
  ]);
  const grace = () =>
    env.DB.prepare(
      "SELECT grace_snapshot_at, grace_blocked FROM subscriptions WHERE connection_id = ?",
    )
      .bind(world.connection)
      .first();
  const resumed = { grace_snapshot_at: "2026-05-16T00:00:00.000Z", grace_blocked: 0 };
  expect(await grace()).toEqual(resumed);
  await world.deliver(
    world.fields("67", {
      alert_name: "subscription_payment_failed",
      event_time: "2026-05-17 00:00:00",
      status: "past_due",
    }),
  );
  expect(await grace()).toEqual(resumed);
  expect(await db.select().from(licenses).where(eq(licenses.id, world.ids.license))).toMatchObject([
    { key: fixtureKey, paidUntil: expiry, lockedRenewalAmount: 3900, lockedRenewalCurrency: "USD" },
  ]);
});

it.each([
  { name: "revoked", disabledAt: imported, disabledReason: "manual", paidUntil: expiry },
  { name: "lifetime", disabledAt: null, disabledReason: null, paidUntil: null },
] as const)("preserves a $name key's access after a paused profile resumes", async (state) => {
  const world = await fixture();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const { disabledAt, disabledReason, paidUntil } = state;
  await db.batch([
    db
      .update(licenses)
      .set({ disabledAt, disabledReason, paidUntil })
      .where(eq(licenses.id, world.ids.license)),
    db
      .update(licensePeriods)
      .set({ endsAt: paidUntil })
      .where(eq(licensePeriods.licenseId, world.ids.license)),
  ]);
  const binding = { ...world.identity, status: "paused", current_period_end: null };
  expect((await api(world.seller.admin, "POST", world.path, binding)).status).toBe(200);
  await world.deliver(world.fields("67"));
  expect(await world.event("67")).toMatchObject({ status: "processed" });
  expect(await db.select().from(licenses).where(eq(licenses.id, world.ids.license))).toMatchObject([
    {
      key: fixtureKey,
      disabledAt,
      disabledReason,
      paidUntil: paidUntil === null ? null : "2027-06-01T00:00:00.000Z",
    },
  ]);
});

const replacementModes = [
  { mode: "replacement_renewal", kind: "renewal", otherMode: "replacement_upgrade" },
  { mode: "replacement_upgrade", kind: "upgrade", otherMode: "replacement_renewal" },
] as const;

const replacementPrices = [
  {
    evidence: "without a verified price",
    price: null,
    expectedLock: { lockedRenewalAmount: 2500, lockedRenewalCurrency: "EUR" },
  },
  {
    evidence: "with a verified price",
    price: { recurring_amount: 3900, currency: "USD" },
    expectedLock: { lockedRenewalAmount: 3900, lockedRenewalCurrency: "USD" },
  },
];

it.each(
  replacementModes.flatMap((mode) => replacementPrices.map((price) => ({ ...mode, ...price }))),
)("anchors a $mode profile $evidence", async ({ mode, kind, otherMode, price, expectedLock }) => {
  const world = await fixture();
  const { seller, ids, connection, path } = world;
  const sellerId = seller.sellerId;
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  await db
    .update(licenses)
    .set({ lockedRenewalAmount: 2500, lockedRenewalCurrency: "EUR" })
    .where(eq(licenses.id, ids.license));
  const paidAt = "2025-05-15T00:00:00.000Z";
  const source = { connectionId: ids.source, brandId: world.input.brand, storeSlug: "wordpress" };
  const sale = {
    sourceId: "21",
    customerId: ids.customer,
    sourceLicenseIds: ["10"],
    kind,
    amount: 2600,
    currency: "USD",
    paidAt,
  };
  const entitlements = [
    {
      sourceId: "10",
      licenseId: ids.license,
      keyNormalized: fixtureKey,
      productId: world.product.id,
      planId: world.plan.id,
    },
  ];
  expect(
    await writeEddHistoricalSale(
      { db, d1: env.DB, auth: { sellerId, scope: "admin", apiKeyId: "fixture" } },
      source,
      sale,
      entitlements,
      imported,
    ),
  ).toEqual({ outcome: "imported" });
  const [payment] = await db
    .select()
    .from(payments)
    .where(and(eq(payments.connectionId, ids.source), eq(payments.externalOrderId, sale.sourceId)));
  if (!payment) throw new Error("Missing imported replacement payment");
  const periods = () =>
    db
      .select()
      .from(licensePeriods)
      .where(eq(licensePeriods.licenseId, ids.license))
      .orderBy(licensePeriods.startsAt);
  const storedActivations = () =>
    db.select().from(activations).where(eq(activations.licenseId, ids.license));
  const before = await periods();
  const originalActivations = await storedActivations();

  const bind = (input: object) => api(seller.admin, "POST", path, input);
  const input = {
    ...world.identity,
    imported_payment: payment.id,
    current_period_end: "2026-05-15T00:00:00.000Z",
  };
  const replacement = { ...input, ...price, anchor_mode: mode };
  expect((await bind(input)).status).toBe(409);
  expect((await bind({ ...input, anchor_mode: "initial_purchase" })).status).toBe(409);
  expect((await bind({ ...input, anchor_mode: otherMode })).status).toBe(409);
  expect((await bind({ ...world.binding, anchor_mode: replacement.anchor_mode })).status).toBe(409);
  for (const partialPrice of [{ recurring_amount: 3900 }, { currency: "USD" }]) {
    expect(
      await bind({ ...input, ...partialPrice, anchor_mode: replacement.anchor_mode }),
    ).toMatchObject({ status: 400, body: { error: { code: "invalid_input" } } });
  }
  expect((await api(seller.read, "POST", path, replacement)).status).toBe(403);

  const initial = world.fields("80", {
    initial_payment: "1",
    order_id: ids.order,
    subscription_payment_id: "301",
    event_time: "2025-05-15 00:00:00",
  });
  await world.deliver(initial);
  expect(await world.event("80")).toMatchObject({ status: "pending" });
  const [bound, repeated] = await Promise.all([bind(replacement), bind(replacement)]);
  expect(bound.status, bound.text).toBe(200);
  expect(repeated).toMatchObject({ status: 200, body: bound.body });
  expect((await bind(input)).status).toBe(409);
  expect((await bind({ ...replacement, subscription_id: "999", order_id: "9999-1" })).status).toBe(
    409,
  );
  expect(
    await db.select().from(externalRefs).where(eq(externalRefs.connectionId, connection)),
  ).toMatchObject([{ externalId: ids.order, targetId: payment.id, note: mode }]);
  const storedSubscription = () =>
    db.select().from(subscriptions).where(eq(subscriptions.connectionId, connection));
  const expectedPrice = {
    amount: price?.recurring_amount ?? null,
    currency: price?.currency ?? null,
  };
  expect(await storedSubscription()).toMatchObject([
    { id: bound.body.subscription, licenseId: ids.license, ...expectedPrice },
  ]);
  const storedLicense = () => db.select().from(licenses).where(eq(licenses.id, ids.license));
  const licenseIdentity = { key: fixtureKey, customerId: ids.customer, planId: world.plan.id };
  expect(await storedLicense()).toMatchObject([
    { ...licenseIdentity, paidUntil: expiry, ...expectedLock },
  ]);
  expect(
    (
      await api(seller.admin, "POST", `/v1/connections/${connection}/paddle-classic/payments`, {
        imported_payment: payment.id,
        subscription_id: ids.subscription,
        order_id: "9100-9",
        subscription_payment_id: "399",
      })
    ).status,
  ).toBe(409);

  await world.deliver({ ...initial, alert_id: "84", order_id: "9999-1" });
  expect(await world.event("84")).toMatchObject({ status: "failed" });
  await world.deliver(initial);
  await world.deliver({ ...initial, alert_id: "81" });
  expect(await world.event("80")).toMatchObject({ status: "processed" });
  expect(await world.event("81")).toMatchObject({ status: "processed" });
  expect(await periods()).toEqual(before);
  expect(await storedLicense()).toMatchObject([
    { ...licenseIdentity, paidUntil: expiry, ...expectedLock },
  ]);
  const classicPayments = () =>
    db.select().from(payments).where(eq(payments.connectionId, connection));
  expect(await classicPayments()).toEqual([]);
  expect(await db.select().from(payments).where(eq(payments.id, payment.id))).toEqual([payment]);

  expect(
    (await api(seller.admin, "POST", `/v1/licenses/${ids.license}/renewal-checkout`)).body.error
      .code,
  ).toBe("not_renewable");
  const later = world.fields("82");
  await world.deliver(later);
  await world.deliver({ ...later, alert_id: "83" });
  expect(await world.event("82")).toMatchObject({ status: "processed" });
  expect(await world.event("83")).toMatchObject({ status: "processed" });
  expect(await classicPayments()).toMatchObject([
    {
      externalPaymentId: "302",
      licenseId: ids.license,
      amount: 5400,
      taxAmount: 1080,
      currency: "USD",
    },
  ]);
  expect(await periods()).toMatchObject([
    { paymentId: null, endsAt: expiry },
    { startsAt: expiry, endsAt: "2027-06-01T00:00:00.000Z" },
  ]);
  expect(await storedSubscription()).toMatchObject([expectedPrice]);
  expect(await storedLicense()).toMatchObject([
    { ...licenseIdentity, paidUntil: "2027-06-01T00:00:00.000Z", ...expectedLock },
  ]);
  expect(await storedActivations()).toEqual(originalActivations);
});

it.each(replacementModes)("holds $mode with conflicting evidence", async ({ mode, kind }) => {
  const { seller, ids, path, connection, identity, input } = await fixture();
  const bind = () => api(seller.admin, "POST", path, { ...identity, anchor_mode: mode });
  const updatePayment = (changes: Partial<typeof payments.$inferInsert>) =>
    db.update(payments).set(changes).where(eq(payments.id, ids.payment));
  await updatePayment({ kind });
  expect((await bind()).status).toBe(409);

  const sourceRef = {
    sellerId: seller.sellerId,
    connectionId: ids.source,
    kind: "edd-order-license",
    targetId: ids.license,
  };
  await db.insert(externalRefs).values({ ...sourceRef, externalId: "20:11" });
  expect((await bind()).status).toBe(409);
  await db.insert(externalRefs).values({ ...sourceRef, externalId: "20:10" });
  expect((await bind()).status).toBe(409);
  await env.DB.prepare(
    "DELETE FROM external_refs WHERE connection_id = ? AND external_id = '20:11'",
  )
    .bind(ids.source)
    .run();

  const [otherSource] = await db
    .insert(connections)
    .values({
      sellerId: seller.sellerId,
      brandId: input.brand,
      provider: "edd",
      mode: "live",
      state: "legacy",
      credentials: "",
      externalStoreId: "another-edd-store",
    })
    .returning({ id: connections.id });
  if (!otherSource) throw new Error("Missing alternate EDD source");
  await updatePayment({ connectionId: otherSource.id });
  await db.insert(externalRefs).values({
    ...sourceRef,
    connectionId: otherSource.id,
    externalId: "20:10",
  });
  expect((await bind()).status).toBe(409);
  await updatePayment({ connectionId: ids.source, licenseId: null });
  expect((await bind()).status).toBe(409);
  const [otherCustomer] = await db
    .insert(customers)
    .values({
      sellerId: seller.sellerId,
      email: "other@example.test",
    })
    .returning({ id: customers.id });
  if (!otherCustomer) throw new Error("Missing alternate customer");
  await updatePayment({ licenseId: ids.license, customerId: otherCustomer.id });
  expect((await bind()).status).toBe(409);
  await updatePayment({ customerId: ids.customer });
  const conflictingRef = {
    ...sourceRef,
    id: `xrf_conflict${ids.subscription}`,
    connectionId: connection,
    kind: "paddle-classic-renewal-order",
    externalId: identity.order_id,
    targetId: ids.payment,
  };
  await db.insert(externalRefs).values(conflictingRef);
  expect((await bind()).status).toBe(409);
  await db.delete(externalRefs).where(eq(externalRefs.id, conflictingRef.id));
  await db.insert(payments).values({
    sellerId: seller.sellerId,
    connectionId: connection,
    externalPaymentId: identity.order_id,
    externalOrderId: identity.order_id,
    kind: "new",
    amount: 2600,
    currency: "USD",
    paidAt: firstPayment,
  });
  expect((await bind()).status).toBe(409);
  expect(
    await db.select().from(subscriptions).where(eq(subscriptions.connectionId, connection)),
  ).toEqual([]);
  expect(
    await db.select().from(externalRefs).where(eq(externalRefs.connectionId, connection)),
  ).toEqual([]);
});

it("rejects incomplete price pairs and mismatched EDD purchase evidence", async () => {
  const { seller, ids, path, identity, connection } = await fixture();
  const bind = (input: object) => api(seller.admin, "POST", path, input);
  for (const price of [
    { recurring_amount: 0 },
    { currency: "USD" },
    { recurring_amount: null, currency: null },
  ]) {
    expect(await bind({ ...identity, ...price })).toMatchObject({
      status: 400,
      body: { error: { code: "invalid_input" } },
    });
  }
  await db.update(payments).set({ licenseId: null }).where(eq(payments.id, ids.payment));
  expect((await bind(identity)).status).toBe(409);
  expect(
    await db.select().from(subscriptions).where(eq(subscriptions.connectionId, connection)),
  ).toEqual([]);
  await db.update(payments).set({ licenseId: ids.license }).where(eq(payments.id, ids.payment));
  expect((await bind(identity)).status).toBe(200);
  expect((await bind({ ...identity, subscription_id: "999" })).status).toBe(409);
  expect((await bind({ ...identity, order_id: "9999-1" })).status).toBe(409);
  expect((await bind({ ...identity, imported_payment: "pay_unknown" })).status).toBe(409);
  expect(
    await db.select().from(externalRefs).where(eq(externalRefs.connectionId, connection)),
  ).toMatchObject([{ externalId: ids.order, targetId: ids.payment }]);
});

it("binds and renews a second brand's EDD license through the same Classic connection", async () => {
  const world = await fixture({ secondBrand: true });
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const sellerId = world.seller.sellerId;
  const wrongSource = "con_wrong_edd_brand";
  await db.insert(connections).values({
    id: wrongSource,
    sellerId,
    brandId: world.input.brand,
    provider: "edd",
    mode: "live",
    state: "legacy",
    credentials: "",
    externalStoreId: "other-wordpress",
  });
  await db
    .update(payments)
    .set({ connectionId: wrongSource })
    .where(eq(payments.id, world.ids.payment));
  expect((await api(world.seller.admin, "POST", world.path, world.binding)).status).toBe(409);
  await db
    .update(payments)
    .set({ connectionId: world.ids.source })
    .where(eq(payments.id, world.ids.payment));
  const bound = await api(world.seller.admin, "POST", world.path, world.binding);
  expect(bound.status, bound.text).toBe(200);

  const historyId = `${world.ids.payment}_renewal`;
  await db.insert(payments).values({
    id: historyId,
    sellerId,
    customerId: world.ids.customer,
    licenseId: world.ids.license,
    connectionId: wrongSource,
    externalPaymentId: "edd-order:21",
    externalOrderId: "21",
    kind: "renewal",
    amount: 5400,
    currency: "USD",
    paidAt: "2025-05-15T00:00:00.000Z",
    importedAt: imported,
  });
  const history = world.fields("40", { event_time: "2025-05-15 00:00:00" });
  const path = `/v1/connections/${world.connection}/paddle-classic/payments`;
  const evidence = {
    subscription_id: world.ids.subscription,
    imported_payment: historyId,
    order_id: history.order_id,
    subscription_payment_id: history.subscription_payment_id,
  };
  const foreign = await seedSeller();
  expect((await api(foreign.admin, "POST", path, evidence)).status).toBe(404);
  expect((await api(world.seller.admin, "POST", path, evidence)).status).toBe(409);
  await db
    .update(payments)
    .set({ connectionId: world.ids.source })
    .where(eq(payments.id, historyId));
  expect(await api(world.seller.admin, "POST", path, evidence)).toMatchObject({
    status: 200,
    body: { payment: historyId },
  });
  await world.deliver(history);
  expect(await world.event("40")).toMatchObject({ status: "processed" });

  const renewal = world.fields("41", { order_id: "9100-2", subscription_payment_id: "303" });
  await world.deliver(renewal);
  expect(await world.event("41")).toMatchObject({ status: "processed" });
  expect(
    (
      await env.DB.prepare(
        "SELECT license_id, external_payment_id FROM payments WHERE connection_id = ?",
      )
        .bind(world.connection)
        .all()
    ).results,
  ).toEqual([{ license_id: world.ids.license, external_payment_id: "303" }]);
  const session = await api(
    world.seller.admin,
    "POST",
    `/v1/customers/${world.ids.customer}/sessions`,
  );
  const account = await api(session.body.token, "GET", `/v1/account?brand=${world.brand.id}`);
  expect(account.body.licenses[0].payments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        provider: "paddle_classic",
        receipt: "stored",
        receipt_url: renewal.receipt_url,
      }),
    ]),
  );
  expect(
    await env.DB.prepare("SELECT key, paid_until FROM licenses WHERE id = ?")
      .bind(world.ids.license)
      .first(),
  ).toEqual({ key: fixtureKey, paid_until: "2027-06-01T00:00:00.000Z" });
});

it("applies late payment facts without replacing a newer cancellation and retries an early refund", async () => {
  const world = await fixture();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  expect((await api(world.seller.admin, "POST", world.path, world.identity)).status).toBe(200);
  await world.deliver(
    world.fields("30", {
      alert_name: "subscription_payment_failed",
      event_time: "2026-05-16 00:00:00",
    }),
  );
  const status = () =>
    env.DB.prepare("SELECT status, current_period_end FROM subscriptions WHERE connection_id = ?")
      .bind(world.connection)
      .first();
  expect(await status()).toMatchObject({ status: "past_due" });
  await world.deliver(
    world.fields("31", {
      alert_name: "subscription_cancelled",
      status: "deleted",
      event_time: "2026-05-18 00:00:00",
      cancellation_effective_date: "2027-06-01",
    }),
  );
  const refund = world.fields("32", {
    alert_name: "subscription_payment_refunded",
    refund_type: "full",
    event_time: "2026-05-20 00:00:00",
    gross_refund: "64.80",
    tax_refund: "10.80",
  });
  await world.deliver(refund);
  expect(await world.event("32")).toMatchObject({ status: "pending" });
  await world.deliver(world.fields("33"));
  expect(await status()).toEqual({
    status: "canceled",
    current_period_end: "2027-06-01T00:00:00.000Z",
  });
  await world.deliver(refund);
  expect(await world.event("32")).toMatchObject({ status: "processed" });
  expect(
    await env.DB.prepare("SELECT paid_until, disabled_at FROM licenses WHERE id = ?")
      .bind(world.ids.license)
      .first(),
  ).toEqual({ paid_until: expiry, disabled_at: null });
});

it("tests a vendor connection with a bounded read and handles a rejected vendor credential", async () => {
  const world = await fixture();
  const fetchStub = vi.spyOn(globalThis, "fetch");
  fetchStub.mockImplementationOnce(async (input, init) => {
    const request = new Request(input, init);
    const body = new URLSearchParams(await request.text());
    return Response.json({
      success: body.get("vendor_auth_code") === world.input.api_key,
      response: [],
    });
  });
  fetchStub.mockImplementationOnce(async () =>
    Response.json({ success: false, error: { message: world.input.api_key } }),
  );
  fetchStub.mockImplementationOnce(async (input, init) => {
    const request = new Request(input, init);
    return request.redirect === "manual"
      ? Response.redirect("https://example.test/redirect", 307)
      : Response.json({ success: true, response: [] });
  });
  const path = `/v1/connections/${world.connection}/test`;
  expect(await api(world.seller.admin, "POST", path)).toMatchObject({
    status: 200,
    body: { ok: true, store: { id: "789", name: "Paddle Classic" } },
  });
  const [url, request] = fetchStub.mock.calls[0] ?? [];
  expect(url).toBe("https://vendors.paddle.com/api/2.0/subscription/users");
  expect(request?.method).toBe("POST");
  expect(Object.fromEntries(new URLSearchParams(String(request?.body)))).toEqual({
    vendor_id: "789",
    vendor_auth_code: world.input.api_key,
    results_per_page: "1",
    page: "1",
  });
  expect(await api(world.seller.admin, "POST", path)).toMatchObject({
    status: 200,
    body: { ok: false, store: null, error: "Could not verify the Paddle Classic vendor" },
  });
  expect(await api(world.seller.admin, "POST", path)).toMatchObject({
    status: 200,
    body: { ok: false, store: null, error: "Could not verify the Paddle Classic vendor" },
  });
});

it("matches a dispute on the initial Paddle order to the historic EDD payment", async () => {
  const world = await fixture();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  expect((await api(world.seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  const dispute = world.fields("40", {
    alert_name: "payment_dispute_created",
    order_id: world.ids.order,
  });
  await world.deliver(dispute);
  await world.deliver(dispute);
  expect(
    (
      await env.DB.prepare("SELECT payment_id, amount, kind FROM refunds WHERE connection_id = ?")
        .bind(world.connection)
        .all()
    ).results,
  ).toEqual([{ payment_id: world.ids.payment, amount: 1700, kind: "chargeback" }]);
  expect(
    await env.DB.prepare("SELECT disabled_reason FROM licenses WHERE id = ?")
      .bind(world.ids.license)
      .first("disabled_reason"),
  ).toBe("chargeback");
});

it.each([
  {
    when: "before the first import",
    paidAt: "2025-05-15T00:00:00.000Z",
    paidUntil: expiry,
    createsPeriod: false,
  },
  {
    when: "after the first import",
    paidAt: "2026-05-15T00:00:00.000Z",
    paidUntil: "2027-06-01T00:00:00.000Z",
    createsPeriod: true,
  },
])(
  "replays an EDD renewal paid $when against the original payment",
  async ({ paidAt, paidUntil, createsPeriod }) => {
    const world = await fixture();
    vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
    expect((await api(world.seller.admin, "POST", world.path, world.binding)).status).toBe(200);
    const historyId = `${world.ids.payment}_renewal`;
    await db.insert(payments).values({
      id: historyId,
      sellerId: world.seller.sellerId,
      customerId: world.ids.customer,
      licenseId: world.ids.license,
      connectionId: world.ids.source,
      externalPaymentId: "edd-order:21",
      externalOrderId: "21",
      kind: "renewal",
      amount: 5400,
      currency: "USD",
      paidAt,
      importedAt: "2026-05-16T00:00:00.000Z",
    });
    const eventTime = paidAt.slice(0, 19).replace("T", " ");
    const renewal = world.fields("50", { event_time: eventTime });
    const refund = world.fields("51", {
      alert_name: "subscription_payment_refunded",
      refund_type: "partial",
      event_time: "2026-05-20 00:00:00",
      gross_refund: "12.00",
      tax_refund: "2.00",
    });
    if (!createsPeriod) {
      await world.deliver(renewal);
      expect(await world.event("50")).toMatchObject({ status: "pending" });
    }
    await world.deliver(refund);
    expect(await world.event("51")).toMatchObject({ status: "pending" });
    const path = `/v1/connections/${world.connection}/paddle-classic/payments`;
    const evidence = {
      subscription_id: world.ids.subscription,
      imported_payment: historyId,
      order_id: renewal.order_id,
      subscription_payment_id: renewal.subscription_payment_id,
    };
    expect(
      (
        await api(world.seller.admin, "POST", path, {
          ...evidence,
          imported_payment: world.ids.payment,
        })
      ).status,
    ).toBe(409);
    for (const _ of [1, 2]) {
      expect(await api(world.seller.admin, "POST", path, evidence)).toMatchObject({
        status: 200,
        body: { payment: historyId },
      });
    }
    expect(
      (await api(world.seller.admin, "POST", path, { ...evidence, order_id: "9100-9" })).status,
    ).toBe(409);
    await world.deliver(renewal);
    await world.deliver(refund);
    await world.deliver(world.fields("52", { event_time: eventTime }));
    expect(await world.event("50")).toMatchObject({ status: "processed" });
    expect(await world.event("51")).toMatchObject({ status: "processed" });
    expect(
      await env.DB.prepare("SELECT id FROM payments WHERE connection_id = ?")
        .bind(world.connection)
        .first(),
    ).toBeNull();
    expect(
      (
        await env.DB.prepare("SELECT payment_id, amount, kind FROM refunds WHERE connection_id = ?")
          .bind(world.connection)
          .all()
      ).results,
    ).toEqual([{ payment_id: historyId, amount: 1000, kind: "refund" }]);
    expect(
      await env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?")
        .bind(world.ids.license)
        .first("paid_until"),
    ).toBe(paidUntil);
    expect(
      (
        await env.DB.prepare("SELECT ends_at FROM license_periods WHERE payment_id = ?")
          .bind(historyId)
          .all()
      ).results,
    ).toEqual(createsPeriod ? [{ ends_at: paidUntil }] : []);
    if (createsPeriod) {
      expect(
        await env.DB.prepare(
          "SELECT provider_updated_at FROM subscriptions WHERE connection_id = ?",
        )
          .bind(world.connection)
          .first("provider_updated_at"),
      ).toBe(paidAt);
    }
  },
);

it.each([
  { mapped: true, paymentFirst: false },
  { mapped: false, paymentFirst: false },
  { mapped: true, paymentFirst: true },
])(
  "applies the Classic plan change or reports a failure (mapped: $mapped, same-second payment first: $paymentFirst)",
  async ({ mapped, paymentFirst }) => {
    const world = await fixture();
    vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
    expect((await api(world.seller.admin, "POST", world.path, world.binding)).status).toBe(200);
    const plan = await api(world.seller.admin, "POST", "/v1/plans", {
      product: world.product.id,
      name: "Agency",
      activation_limit: 10,
      interval: "year",
      price_amount: 9900,
      renewal_amount: 8900,
      currency: "USD",
    });
    expect(plan.status).toBe(200);
    if (mapped) {
      expect(
        await api(world.seller.admin, "POST", `/v1/plans/${plan.body.id}/provider-prices`, {
          connection_id: world.connection,
          kind: "new",
          amount: 9900,
          currency: "USD",
          interval: "year",
          interval_count: 1,
          external_price_id: "202",
        }),
      ).toMatchObject({ status: 200 });
    }
    if (paymentFirst) {
      await world.deliver(world.fields("501", { subscription_plan_id: "202" }));
      expect(
        await db
          .select({ kind: payments.kind })
          .from(payments)
          .where(
            and(eq(payments.connectionId, world.connection), eq(payments.externalPaymentId, "302")),
          ),
      ).toEqual([{ kind: "renewal" }]);
    }
    await world.deliver(
      world.fields("500", {
        alert_name: "subscription_updated",
        old_subscription_plan_id: "201",
        subscription_plan_id: "202",
      }),
    );
    if (paymentFirst) {
      await world.deliver(
        world.fields("502", {
          alert_name: "subscription_updated",
          event_time: "2026-05-15T00:00:00Z",
          old_subscription_plan_id: "202",
          subscription_plan_id: "201",
        }),
      );
      expect(await world.event("502")).toMatchObject({ status: "processed" });
    }
    const license = await db.select().from(licenses).where(eq(licenses.id, world.ids.license));
    expect(license).toMatchObject([
      {
        key: fixtureKey,
        paidUntil: paymentFirst ? "2027-06-01T00:00:00.000Z" : expiry,
        planId: mapped ? plan.body.id : world.plan.id,
        lockedRenewalAmount: mapped ? 8900 : 3900,
        activationLimit: mapped ? 10 : 3,
      },
    ]);
    const row = await world.event("500");
    expect(
      (await api(world.seller.admin, "GET", `/v1/provider-events/${row?.id}`)).body,
    ).toMatchObject({
      status: mapped ? "processed" : "failed",
      error: mapped ? null : "Paddle Classic plan 202 has no plan in Ownkey",
    });
  },
);

const classicPlan = "590001";

async function classicRenewalWorld(status: "canceled" | "paused" = "canceled") {
  const world = await fixture({ secondBrand: true });
  const { seller, ids } = world;
  const bound = await api(seller.admin, "POST", world.path, {
    ...world.identity,
    status,
    current_period_end: status === "paused" ? null : expiry,
  });
  expect(bound.status).toBe(200);
  expect(
    await api(seller.admin, "POST", `/v1/plans/${world.plan.id}/provider-prices`, {
      connection_id: world.connection,
      kind: "new",
      amount: 4900,
      currency: "USD",
      interval: "year",
      interval_count: 1,
      external_price_id: classicPlan,
    }),
  ).toMatchObject({ status: 200 });
  const session = await api(seller.admin, "POST", `/v1/customers/${ids.customer}/sessions`);
  const token = String(session.body.token);
  const account = async () =>
    (await api(token, "GET", `/v1/account?brand=${world.brand.id}`)).body.licenses[0];
  const renew = () => api(token, "POST", `/v1/account/licenses/${ids.license}/renew`);
  return { ...world, token, account, renew };
}

function fakeVendor(nextPayout: string | null) {
  const calls: { path: string; body: Record<string, string> }[] = [];
  const answers: Record<string, () => unknown> = {
    "/api/2.0/product/generate_pay_link": () => ({
      success: true,
      response: { url: "https://checkout.paddle.com/checkout/custom/synthetic-link" },
    }),
    "/api/2.0/subscription/payments": () => ({
      success: true,
      response:
        nextPayout === null
          ? []
          : [{ id: 7001, subscription_id: 555, is_paid: 0, payout_date: nextPayout }],
    }),
    "/api/2.0/subscription/users_cancel": () => ({ success: true }),
    "/api/2.0/subscription/payments_reschedule": () => ({ success: true }),
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.host).toBe("vendors.paddle.com");
    calls.push({
      path: url.pathname,
      body: Object.fromEntries(new URLSearchParams(String(init?.body))),
    });
    const answer = answers[url.pathname];
    return answer ? Response.json(answer()) : new Response("{}", { status: 404 });
  });
  return calls;
}

function checkoutAlerts(world: Awaited<ReturnType<typeof classicRenewalWorld>>, checkout: string) {
  const passthrough = JSON.stringify({ ownkey_checkout_id: checkout });
  const created = {
    alert_id: "801",
    alert_name: "subscription_created",
    subscription_id: "555",
    subscription_plan_id: classicPlan,
    status: "active",
    event_time: "2026-11-20 10:00:00",
    next_bill_date: "2027-11-20",
    passthrough,
  };
  const paid = world.fields("802", {
    subscription_id: "555",
    order_id: "9200-1",
    subscription_payment_id: "9301",
    initial_payment: "1",
    event_time: "2026-11-20 10:00:00",
    next_bill_date: "2027-11-20",
    sale_gross: "17.00",
    payment_tax: "2.83",
    passthrough,
  });
  return { created, paid };
}

async function renewalRecords(world: Awaited<ReturnType<typeof classicRenewalWorld>>) {
  const { ids } = world;
  return {
    payments: await db
      .select({
        kind: payments.kind,
        amount: payments.amount,
        currency: payments.currency,
        externalPaymentId: payments.externalPaymentId,
        checkoutId: payments.checkoutId,
      })
      .from(payments)
      .where(and(eq(payments.licenseId, ids.license), eq(payments.connectionId, world.connection))),
    periods: (
      await db.select().from(licensePeriods).where(eq(licensePeriods.licenseId, ids.license))
    ).length,
    license: (
      await db
        .select({
          key: licenses.key,
          paidUntil: licenses.paidUntil,
          amount: licenses.lockedRenewalAmount,
          currency: licenses.lockedRenewalCurrency,
        })
        .from(licenses)
        .where(eq(licenses.id, ids.license))
    )[0],
    checkouts: await db
      .select({ status: checkouts.status })
      .from(checkouts)
      .where(eq(checkouts.licenseId, ids.license)),
    subscriptions: await db
      .select({
        external: subscriptions.externalSubscriptionId,
        status: subscriptions.status,
        amount: subscriptions.amount,
        order: subscriptions.externalOrderId,
        end: subscriptions.currentPeriodEnd,
      })
      .from(subscriptions)
      .where(eq(subscriptions.licenseId, ids.license))
      .orderBy(subscriptions.externalSubscriptionId),
  };
}

it("adds the paid year and keeps the new price when a Classic link for the old plan is paid", async () => {
  const world = await classicRenewalWorld();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  fakeVendor("2027-11-20");
  expect((await world.renew()).status).toBe(200);
  const [link] = await db
    .select()
    .from(checkouts)
    .where(eq(checkouts.licenseId, world.ids.license));
  const plan = await api(world.seller.admin, "POST", "/v1/plans", {
    product: world.product.id,
    name: "Agency",
    activation_limit: 10,
    interval: "month",
    price_amount: 9900,
    renewal_amount: 8900,
    currency: "USD",
  });
  await db
    .update(licenses)
    .set({ planId: plan.body.id, lockedRenewalAmount: 8900, lockedRenewalCurrency: "USD" })
    .where(eq(licenses.id, world.ids.license));
  await world.deliver(checkoutAlerts(world, link?.id ?? "").paid);
  const { license, payments: paid } = await renewalRecords(world);
  expect(paid).toMatchObject([{ kind: "renewal", amount: 1417 }]);
  expect(license).toMatchObject({
    paidUntil: "2027-11-20T10:00:00.000Z",
    amount: 8900,
    currency: "USD",
  });
});

it("renews nothing when a Classic checkout for another plan names the checkout", async () => {
  const world = await classicRenewalWorld();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  fakeVendor("2027-11-20");
  expect((await world.renew()).status).toBe(200);
  const [link] = await db
    .select()
    .from(checkouts)
    .where(eq(checkouts.licenseId, world.ids.license));
  const before = await renewalRecords(world);
  const { created, paid } = checkoutAlerts(world, link?.id ?? "");
  const other = { subscription_plan_id: "590002", sale_gross: "1.00", payment_tax: "0.17" };
  await world.deliver({ ...created, subscription_plan_id: other.subscription_plan_id });
  await world.deliver({ ...paid, ...other });
  expect(await renewalRecords(world)).toEqual(before);
  for (const alert of ["801", "802"]) {
    const row = await world.event(alert);
    expect(
      (await api(world.seller.admin, "GET", `/v1/provider-events/${row?.id}`)).body,
    ).toMatchObject({
      status: "failed",
      error: "Paddle Classic plan 590002 is not the plan of its checkout",
    });
  }

  const payment = { ...paid, subscription_plan_id: classicPlan };
  await db
    .update(providerPrices)
    .set({ externalPriceId: "580001" })
    .where(eq(providerPrices.externalPriceId, classicPlan));
  await world.deliver({ ...payment, alert_id: "803" });
  expect(await renewalRecords(world)).toEqual(before);
  const restored = await api(
    world.seller.admin,
    "POST",
    `/v1/plans/${world.plan.id}/provider-prices`,
    {
      connection_id: world.connection,
      kind: "new",
      amount: 4900,
      currency: "USD",
      interval: "year",
      interval_count: 1,
      external_price_id: classicPlan,
    },
  );
  expect(restored.status, restored.text).toBe(200);
  await world.deliver({ ...payment, alert_id: "804" });
  expect(await renewalRecords(world)).toMatchObject({
    payments: [{ kind: "renewal", amount: 1417, checkoutId: link?.id }],
    checkouts: [{ status: "paid" }],
  });
});

it("renews an EDD license once through a Classic pay link at the agreed price, whatever the alert order", async () => {
  for (const order of [
    ["created", "paid"],
    ["paid", "created"],
  ] as const) {
    const world = await classicRenewalWorld();
    expect(await world.account()).toMatchObject({
      renewable: true,
      renew_blocked_by: null,
      renewal_price: { amount: 1700, currency: "USD" },
    });
    // `deliver` consumes each alert itself; the real queue would apply it a second time.
    vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
    const calls = fakeVendor("2027-11-20");
    const logged = ["log", "warn", "error"].map((level) =>
      vi.spyOn(console, level as "log" | "warn" | "error"),
    );
    const opened = await world.renew();
    expect(opened).toMatchObject({
      status: 200,
      body: { url: "https://checkout.paddle.com/checkout/custom/synthetic-link" },
    });
    expect(await world.renew()).toMatchObject({ status: 200, body: opened.body });
    const [link] = await db
      .select()
      .from(checkouts)
      .where(eq(checkouts.licenseId, world.ids.license));
    if (!link) throw new Error("Missing checkout");
    expect(link).toMatchObject({
      connectionId: world.connection,
      brandId: world.brand.id,
      kind: "renewal",
      amount: 1700,
      currency: "USD",
      externalCheckoutId: null,
      status: "open",
    });
    expect(calls.map((call) => call.path)).toEqual(["/api/2.0/product/generate_pay_link"]);
    expect(calls[0]?.body).toMatchObject({
      vendor_id: "789",
      product_id: classicPlan,
      "prices[0]": "USD:17.00",
      "recurring_prices[0]": "USD:17.00",
      trial_days: "0",
      quantity_variable: "0",
      customer_email: "paddle@example.test",
      passthrough: JSON.stringify({ ownkey_checkout_id: link.id }),
      expires: link.expiresAt?.slice(0, 10),
    });
    expect(calls[0]?.body.return_url).toMatch(
      new RegExp(
        `^https://api-staging\\.ownkey\\.dev/account/[\\w-]+\\?license=${world.ids.license}&checkout=${link.id}$`,
      ),
    );
    const status = async () =>
      (await api(null, "GET", `/app/account/${world.brand.id}/checkout/status?checkout=${link.id}`))
        .body;
    expect(await status()).toEqual({ state: "processing" });

    const alerts = checkoutAlerts(world, link.id);
    for (const name of order) await world.deliver(alerts[name]);
    expect(await status()).toEqual({ state: "paid", license_id: world.ids.license });
    expect(JSON.parse((await world.event("802"))?.body ?? "{}").passthrough).toBe(link.id);
    const renewed = await renewalRecords(world);
    expect(renewed.payments).toEqual([
      {
        kind: "renewal",
        amount: 1417,
        currency: "USD",
        externalPaymentId: "9200-1",
        checkoutId: link.id,
      },
    ]);
    expect(renewed.license).toMatchObject({ key: fixtureKey, amount: 1700, currency: "USD" });
    expect(Date.parse(renewed.license?.paidUntil ?? "")).toBeGreaterThan(Date.parse(expiry));
    expect(renewed.checkouts).toEqual([{ status: "paid" }]);
    expect(renewed.subscriptions).toMatchObject([
      { external: world.ids.subscription, status: "canceled" },
      { external: "555", status: "active", amount: 1700, order: "9200-1" },
    ]);
    const due = renewed.license?.paidUntil?.slice(0, 10);
    expect(calls.slice(1)).toEqual(
      due === "2027-11-20"
        ? [expect.objectContaining({ path: "/api/2.0/subscription/payments" })]
        : [
            expect.objectContaining({ path: "/api/2.0/subscription/payments" }),
            expect.objectContaining({
              path: "/api/2.0/subscription/payments_reschedule",
              body: expect.objectContaining({ payment_id: "7001", date: due }),
            }),
          ],
    );
    expect(await world.account()).toMatchObject({
      renew_blocked_by: "subscription_active",
      subscription: { status: "active", amount: 1700 },
    });

    await world.deliver({ ...alerts.paid, alert_id: "803" });
    await world.deliver({ ...alerts.created, alert_id: "804" });
    expect(await world.event("802")).toMatchObject({ status: "processed" });
    expect(await world.event("803")).toMatchObject({ status: "processed" });
    const replayed = await renewalRecords(world);
    expect({ ...replayed, subscriptions: replayed.subscriptions.length }).toEqual({
      ...renewed,
      subscriptions: renewed.subscriptions.length,
    });
    const output = JSON.stringify(logged.flatMap((spy) => spy.mock.calls));
    expect(output).not.toContain("synthetic-link");
    expect(output).not.toContain(world.input.api_key);
    vi.restoreAllMocks();
  }
});

it("renews a paused Classic subscription through its update-payment page and offers no pay link", async () => {
  const world = await classicRenewalWorld("paused");
  const calls = fakeVendor("2027-11-20");
  expect(await world.account()).toMatchObject({
    renewable: false,
    renew_blocked_by: "subscription_paused",
    subscription: { status: "paused", renew_page: "update_payment" },
  });
  expect(await world.renew()).toMatchObject({
    status: 409,
    body: { error: { code: "not_renewable" } },
  });
  expect(calls).toEqual([]);
  expect(
    await db.select().from(checkouts).where(eq(checkouts.licenseId, world.ids.license)),
  ).toEqual([]);
  await db
    .update(licenses)
    .set({ disabledAt: "2026-11-01T00:00:00.000Z", disabledReason: "manual" })
    .where(eq(licenses.id, world.ids.license));
  expect(await world.account()).toMatchObject({
    renew_blocked_by: "disabled",
    subscription: { status: "paused", renew_page: null },
  });
});

it("prices a Classic renewal at the subscription amount, else the last renewal, else the purchase", async () => {
  const subscriptionAmount = await classicRenewalWorld();
  await db
    .update(subscriptions)
    .set({ amount: 3900, currency: "USD" })
    .where(eq(subscriptions.connectionId, subscriptionAmount.connection));
  const lastRenewal = await classicRenewalWorld();
  await db.insert(payments).values(
    ["2023-06-01T00:00:00.000Z", "2024-06-01T00:00:00.000Z"].map((paidAt, n) => ({
      id: `pay_eddrenewal${n}_${lastRenewal.ids.license}`,
      sellerId: lastRenewal.seller.sellerId,
      customerId: lastRenewal.ids.customer,
      licenseId: lastRenewal.ids.license,
      connectionId: lastRenewal.ids.source,
      externalPaymentId: `edd-order:3${n}`,
      externalOrderId: `3${n}`,
      kind: "renewal" as const,
      amount: 2500 + n * 100,
      currency: "USD",
      paidAt,
      importedAt: imported,
    })),
  );
  const purchase = await classicRenewalWorld();
  expect(
    await Promise.all(
      [subscriptionAmount, lastRenewal, purchase].map(async (world) => ({
        renewable: (await world.account()).renewable,
        price: (await world.account()).renewal_price,
      })),
    ),
  ).toEqual([
    { renewable: true, price: { amount: 3900, currency: "USD" } },
    { renewable: true, price: { amount: 2600, currency: "USD" } },
    { renewable: true, price: { amount: 1700, currency: "USD" } },
  ]);
});

it.each([
  ["legacy", { state: "legacy" as const }],
  ["closed", { state: "closed" as const }],
  ["past its closing date", { closesAt: "2026-01-01T00:00:00.000Z" }],
])(
  "holds an EDD license whose Classic connection is %s when the brand has no checkout",
  async (_case, change) => {
    const world = await classicRenewalWorld();
    await db.update(connections).set(change).where(eq(connections.id, world.connection));
    const calls = fakeVendor("2027-11-20");
    expect(await world.account()).toMatchObject({ renewable: false, renewal_price: null });
    expect(await world.renew()).toMatchObject({
      status: 409,
      body: { error: { code: "not_renewable" } },
    });
    expect(calls).toEqual([]);
  },
);

it("holds an EDD license until its plan is mapped to a Classic plan", async () => {
  const world = await classicRenewalWorld();
  await db.delete(providerPrices).where(eq(providerPrices.connectionId, world.connection));
  expect(await world.account()).toMatchObject({ renewable: false, renew_blocked_by: null });
});

async function brandPolarCheckout(world: Awaited<ReturnType<typeof classicRenewalWorld>>) {
  const polar = `con_brandpolar${world.ids.license}`;
  await db.batch([
    db.insert(connections).values({
      id: polar,
      sellerId: world.seller.sellerId,
      brandId: world.brand.id,
      provider: "polar",
      mode: "sandbox",
      state: "active",
      credentials: "",
      externalStoreId: `polar-${world.ids.license}`,
    }),
    db.insert(providerPrices).values({
      sellerId: world.seller.sellerId,
      connectionId: polar,
      planId: world.plan.id,
      kind: "new",
      amount: 4900,
      currency: "USD",
      externalProductId: `polar-product-${world.ids.license}`,
    }),
    db.update(brands).set({ checkoutConnectionId: polar }).where(eq(brands.id, world.brand.id)),
  ]);
}

it("keeps an EDD license on hold when its Classic plan is unmapped, even with a mapped Polar checkout", async () => {
  const world = await classicRenewalWorld();
  await brandPolarCheckout(world);
  await db.delete(providerPrices).where(eq(providerPrices.connectionId, world.connection));
  expect(await world.account()).toMatchObject({ renewable: false, renewal_price: null });
});

it("renews through the brand's checkout connection at the agreed price when the Classic connection is legacy", async () => {
  const world = await classicRenewalWorld();
  await brandPolarCheckout(world);
  await db.update(connections).set({ state: "legacy" }).where(eq(connections.id, world.connection));
  expect(await world.account()).toMatchObject({
    renewable: true,
    renewal_price: { amount: 1700, currency: "USD" },
  });
});

async function eddOnlyWorld() {
  const world = await classicRenewalWorld();
  await brandPolarCheckout(world);
  await db.delete(subscriptions).where(eq(subscriptions.licenseId, world.ids.license));
  await db.delete(externalRefs).where(eq(externalRefs.connectionId, world.connection));
  return world;
}

it("renews an EDD license with only EDD payments through the seller's Classic connection at its last renewal price", async () => {
  const world = await eddOnlyWorld();
  await db.insert(payments).values({
    id: `pay_eddonly_${world.ids.license}`,
    sellerId: world.seller.sellerId,
    customerId: world.ids.customer,
    licenseId: world.ids.license,
    connectionId: world.ids.source,
    externalPaymentId: "edd-order:41",
    externalOrderId: "41",
    kind: "renewal",
    amount: 2600,
    currency: "USD",
    paidAt: "2024-06-01T00:00:00.000Z",
    importedAt: imported,
  });
  expect(await world.account()).toMatchObject({
    renewable: true,
    renew_blocked_by: null,
    renewal_price: { amount: 2600, currency: "USD" },
  });
  const calls = fakeVendor("2027-11-20");
  expect(await world.renew()).toMatchObject({ status: 200 });
  expect(
    await db
      .select({
        connectionId: checkouts.connectionId,
        amount: checkouts.amount,
        currency: checkouts.currency,
      })
      .from(checkouts)
      .where(eq(checkouts.licenseId, world.ids.license)),
  ).toEqual([{ connectionId: world.connection, amount: 2600, currency: "USD" }]);
  expect(calls[0]?.body).toMatchObject({
    "prices[0]": "USD:26.00",
    "recurring_prices[0]": "USD:26.00",
  });
});

it("renews an EDD license with only its EDD purchase at the purchase price", async () => {
  const world = await eddOnlyWorld();
  expect(await world.account()).toMatchObject({
    renewable: true,
    renewal_price: { amount: 1700, currency: "USD" },
  });
});

it("renews an EDD license with only EDD payments through the brand's checkout when the Classic connection is legacy", async () => {
  const world = await eddOnlyWorld();
  await db.update(connections).set({ state: "legacy" }).where(eq(connections.id, world.connection));
  expect(await world.account()).toMatchObject({
    renewable: true,
    renewal_price: { amount: 1700, currency: "USD" },
  });
});

it.each([
  ["a payment that is not an imported EDD payment", "native"],
  ["no payment and a locked price", "unpaid"],
  ["a second live Classic connection", "ambiguous"],
  ["a lifetime entitlement", "lifetime"],
] as const)("keeps an EDD license with %s on hold", async (_case, change) => {
  const world = await eddOnlyWorld();
  if (change === "native") {
    await db.insert(payments).values({
      id: `pay_native_${world.ids.license}`,
      sellerId: world.seller.sellerId,
      customerId: world.ids.customer,
      licenseId: world.ids.license,
      connectionId: `con_brandpolar${world.ids.license}`,
      externalPaymentId: `polar-order-${world.ids.license}`,
      kind: "renewal",
      amount: 4900,
      currency: "USD",
      paidAt: "2020-01-01T00:00:00.000Z",
    });
  } else if (change === "unpaid") {
    await db.delete(payments).where(eq(payments.licenseId, world.ids.license));
    await db
      .update(licenses)
      .set({ lockedRenewalAmount: 3100, lockedRenewalCurrency: "USD" })
      .where(eq(licenses.id, world.ids.license));
  } else if (change === "ambiguous") {
    const other = await seedCatalog(world.seller, "-classic-two");
    await db.insert(connections).values({
      id: `con_classictwo${world.ids.license}`,
      sellerId: world.seller.sellerId,
      brandId: other.brand.id,
      provider: "paddle_classic",
      mode: "live",
      state: "active",
      credentials: "",
      externalStoreId: `classic-two-${world.ids.license}`,
    });
  } else {
    await db.update(licenses).set({ paidUntil: null }).where(eq(licenses.id, world.ids.license));
  }
  expect(await world.account()).toMatchObject({ renewable: false, renew_blocked_by: null });
  expect(await world.renew()).toMatchObject({
    status: 409,
    body: { error: { code: "not_renewable" } },
  });
});

it("rule-10: cancels the license's other subscription even while Paddle has not listed the next payment", async () => {
  const world = await classicRenewalWorld();
  const calls = fakeVendor(null);
  expect((await world.renew()).status).toBe(200);
  const [link] = await db
    .select()
    .from(checkouts)
    .where(eq(checkouts.licenseId, world.ids.license));
  if (!link) throw new Error("Missing checkout");
  await db
    .update(subscriptions)
    .set({ status: "active", cancelAtPeriodEnd: false })
    .where(eq(subscriptions.externalSubscriptionId, world.ids.subscription));
  const alerts = checkoutAlerts(world, link.id);
  await world.deliver(alerts.created);
  await world.deliver(alerts.paid);
  expect(calls.map((call) => call.path)).toEqual([
    "/api/2.0/product/generate_pay_link",
    "/api/2.0/subscription/users_cancel",
    "/api/2.0/subscription/payments",
  ]);
  expect(calls[1]?.body).toMatchObject({ subscription_id: world.ids.subscription });
  expect(await world.event("802")).not.toMatchObject({ status: "processed" });
  expect((await renewalRecords(world)).payments).toHaveLength(1);
});

it("imports Classic history once and archives refunds without extending the license", async () => {
  const { connection, ids, seller } = await fixture();
  const base = `/v1/connections/${connection}/paddle-classic`;
  const input = {
    license: ids.license,
    subscription_id: ids.subscription,
    subscription_payment_id: "302",
    order_id: "9100-1",
    amount: 1700,
    tax_amount: 340,
    currency: "USD",
    paid_at: firstPayment,
  };
  const path = `${base}/historical-payments`;
  const [created, retry] = await Promise.all([
    api(seller.admin, "POST", path, input),
    api(seller.admin, "POST", path, input),
  ]);
  expect(created.status).toBe(200);
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual(created.body);
  for (const changed of [
    { amount: 1800 },
    { subscription_payment_id: "303" },
    { order_id: "9100-2" },
  ]) {
    expect((await api(seller.admin, "POST", path, { ...input, ...changed })).status).toBe(409);
  }
  const rows = await db.select().from(payments).where(eq(payments.connectionId, connection));
  expect(rows).toEqual([
    expect.objectContaining({
      id: created.body.payment,
      licenseId: ids.license,
      amount: 1700,
      taxAmount: 340,
      importedAt: expect.any(String),
    }),
  ]);
  const [classic] = await db.select().from(connections).where(eq(connections.id, connection));
  if (!classic) throw new Error("Missing Classic connection");
  await expect(
    applyPaddleClassicAlert(
      backgroundContext(env, seller.sellerId, () => {}),
      classic,
      {
        alert_id: "702",
        alert_name: "payment_refunded",
        order_id: input.order_id,
        event_time: "2024-06-03 00:00:00",
        currency: "USD",
        refund_type: "full",
        gross_refund: "20.40",
        tax_refund: "3.40",
      },
    ),
  ).rejects.toThrow("historical reconciliation");
  const adjustmentPath = `${base}/historical-adjustments`;
  const adjustment = {
    payment: created.body.payment,
    order_id: input.order_id,
    adjustment_id: "701",
    kind: "refund",
    amount: 1700,
    tax_amount: 340,
    currency: "USD",
    refunded_at: "2024-06-03T00:00:00Z",
  };
  const taxOnly = await api(seller.admin, "POST", adjustmentPath, { ...adjustment, amount: 0 });
  expect(taxOnly.status).toBe(400);
  expect(
    await db
      .select()
      .from(historicalPaddleAdjustments)
      .where(eq(historicalPaddleAdjustments.connectionId, connection)),
  ).toEqual([]);
  const archived = await api(seller.admin, "POST", adjustmentPath, adjustment);
  expect(archived.status).toBe(200);
  expect((await api(seller.admin, "POST", adjustmentPath, adjustment)).body).toEqual(archived.body);
  expect(
    await db
      .select()
      .from(historicalPaddleAdjustments)
      .where(eq(historicalPaddleAdjustments.connectionId, connection)),
  ).toEqual([
    expect.objectContaining({ id: archived.body.adjustment, amount: 1700, taxAmount: 340 }),
  ]);
  expect(await db.select().from(refunds).where(eq(refunds.connectionId, connection))).toEqual([]);
  expect(
    await db
      .select({ id: licensePeriods.id })
      .from(licensePeriods)
      .where(eq(licensePeriods.licenseId, ids.license)),
  ).toEqual([{ id: ids.license.replace("lic_", "per_") }]);
  expect(
    await db
      .select({ paidUntil: licenses.paidUntil })
      .from(licenses)
      .where(eq(licenses.id, ids.license)),
  ).toEqual([{ paidUntil: expiry }]);
});

it("fills EDD tax once for a verified Classic order and refuses conflicting evidence", async () => {
  const { connection, ids, seller } = await fixture({ importPurchase: true });
  const path = `/v1/connections/${connection}/paddle-classic/historical-payment-tax`;
  const input = {
    license: ids.license,
    payment: ids.payment,
    order_id: ids.order,
    amount: 1700,
    tax_amount: 340,
    currency: "USD",
    paid_at: firstPayment,
  };
  const read = () =>
    db
      .select({ amount: payments.amount, tax: payments.taxAmount })
      .from(payments)
      .where(eq(payments.id, ids.payment));
  expect((await api(seller.admin, "POST", path, { ...input, amount: 1800 })).status).toBe(409);
  expect(
    (await api(seller.admin, "POST", path, { ...input, paid_at: "2024-06-04T00:00:00Z" })).status,
  ).toBe(409);
  expect(await read()).toEqual([{ amount: 1700, tax: null }]);
  const [filled, retry] = await Promise.all([
    api(seller.admin, "POST", path, input),
    api(seller.admin, "POST", path, input),
  ]);
  expect(filled.status).toBe(200);
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual({ payment: ids.payment });
  expect((await api(seller.admin, "POST", path, { ...input, tax_amount: 350 })).status).toBe(409);
  expect((await api(seller.admin, "POST", path, { ...input, order_id: "9100-2" })).status).toBe(
    409,
  );
  expect(await read()).toEqual([{ amount: 1700, tax: 340 }]);
});

it.each(["none", "live", "archived", "combined"] as const)(
  "checks a gross EDD renewal against recorded refunds (%s)",
  async (refundSource) => {
    const world = await eddOnlyWorld();
    const { connection, ids, seller } = world;
    const path = `/v1/connections/${connection}/paddle-classic/historical-payment-tax`;
    const input = {
      license: ids.license,
      payment: ids.payment,
      order_id: ids.order,
      amount: 2600,
      tax_amount: 520,
      currency: "USD",
      paid_at: firstPayment,
    };
    await db
      .update(payments)
      .set({ kind: "renewal", amount: 3120 })
      .where(eq(payments.id, ids.payment));
    const read = () =>
      db
        .select({ amount: payments.amount, tax: payments.taxAmount })
        .from(payments)
        .where(eq(payments.id, ids.payment));
    const adjustment = {
      id: `ref_gross${sequence}`,
      sellerId: seller.sellerId,
      paymentId: ids.payment,
      connectionId: connection,
      externalRefundId: "602",
      kind: "refund" as const,
      amount: refundSource === "combined" ? 1301 : 2601,
      currency: "USD",
      refundedAt: "2024-06-03T00:00:00Z",
    };
    if (refundSource === "live" || refundSource === "combined") {
      await db.insert(refunds).values(adjustment);
    }
    if (refundSource === "archived" || refundSource === "combined") {
      await db
        .insert(historicalPaddleAdjustments)
        .values({ ...adjustment, externalOrderId: ids.order });
    }
    expect(await api(seller.admin, "POST", path, { ...input, amount: 2601 })).toMatchObject({
      status: 409,
      body: { error: { code: "conflict" } },
    });
    expect(await read()).toEqual([{ amount: 3120, tax: null }]);
    if (refundSource !== "none") {
      expect(await api(seller.admin, "POST", path, input)).toMatchObject({
        status: 409,
        body: { error: { code: "refunds_exceed_corrected_amount" } },
      });
      expect(await read()).toEqual([{ amount: 3120, tax: null }]);
      expect(
        await db.select().from(externalRefs).where(eq(externalRefs.connectionId, connection)),
      ).toEqual([]);
      return;
    }
    expect(await world.account()).toMatchObject({
      renewal_price: { amount: 3120, currency: "USD" },
    });
    const corrected = await api(seller.admin, "POST", path, input);
    expect(corrected).toMatchObject({ status: 200, body: { payment: ids.payment } });
    expect(await api(seller.admin, "POST", path, input)).toMatchObject({
      status: 200,
      body: corrected.body,
    });
    expect(await api(seller.admin, "POST", path, { ...input, tax_amount: 521 })).toMatchObject({
      status: 409,
    });
    expect(await read()).toEqual([{ amount: 2600, tax: 520 }]);
    expect(await world.account()).toMatchObject({
      renewal_price: { amount: 2600, currency: "USD" },
    });
  },
);

it("replays only the original EDD sale after correcting its gross amount", async () => {
  const { brand, connection, ids, plan, product, seller } = await fixture({ importPurchase: true });
  const path = `/v1/connections/${connection}/paddle-classic/historical-payment-tax`;
  const input = {
    license: ids.license,
    payment: ids.payment,
    order_id: ids.order,
    amount: 1500,
    tax_amount: 200,
    currency: "USD",
    paid_at: firstPayment,
  };
  expect(await api(seller.admin, "POST", path, input)).toMatchObject({
    status: 200,
    body: { payment: ids.payment },
  });
  const replay = (amount: number) =>
    writeEddHistoricalSale(
      { db, d1: env.DB, auth: { sellerId: seller.sellerId, scope: "admin", apiKeyId: "fixture" } },
      { connectionId: ids.source, brandId: brand.id, storeSlug: "wordpress" },
      {
        sourceId: "20",
        customerId: ids.customer,
        sourceLicenseIds: ["10"],
        kind: "new",
        amount,
        currency: "USD",
        paidAt: firstPayment,
      },
      [
        {
          sourceId: "10",
          licenseId: ids.license,
          keyNormalized: fixtureKey,
          productId: product.id,
          planId: plan.id,
        },
      ],
      imported,
    );
  expect(await replay(1700)).toEqual({ outcome: "replayed" });
  expect(await replay(1500)).toEqual({ outcome: "skipped", code: "historical_payment_collision" });
  expect(await api(seller.admin, "POST", path, input)).toMatchObject({
    status: 200,
    body: { payment: ids.payment },
  });
  expect(
    await db
      .select({ amount: payments.amount, tax: payments.taxAmount })
      .from(payments)
      .where(eq(payments.id, ids.payment)),
  ).toEqual([{ amount: 1500, tax: 200 }]);
});

it("settles a purchase refund that becomes full after correcting its gross amount", async () => {
  const world = await fixture();
  const { seller, connection, ids } = world;
  await db.update(payments).set({ amount: 2040 }).where(eq(payments.id, ids.payment));
  expect((await api(seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  await world.deliver({
    alert_id: "704",
    alert_name: "payment_refunded",
    order_id: ids.order,
    event_time: "2026-01-01 00:00:00",
    currency: "USD",
    refund_type: "partial",
    gross_refund: "17.00",
    tax_refund: "0.00",
  });
  const read = () =>
    db
      .select({ reason: licenses.disabledReason })
      .from(licenses)
      .where(eq(licenses.id, ids.license));
  expect(await read()).toEqual([{ reason: null }]);
  const path = `/v1/connections/${connection}/paddle-classic/historical-payment-tax`;
  expect(
    await api(seller.admin, "POST", path, {
      license: ids.license,
      payment: ids.payment,
      order_id: ids.order,
      amount: 1700,
      tax_amount: 340,
      currency: "USD",
      paid_at: firstPayment,
    }),
  ).toMatchObject({ status: 200 });
  expect(await read()).toEqual([{ reason: "refund" }]);
});

it("caps an in-flight Classic refund at the corrected EDD payment amount", async () => {
  const world = await fixture();
  const { seller, connection, ids } = world;
  await db.update(payments).set({ amount: 2040 }).where(eq(payments.id, ids.payment));
  expect((await api(seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  const [classic] = await db.select().from(connections).where(eq(connections.id, connection));
  if (!classic) throw new Error("Missing Classic connection");
  const inFlight = await applyPaddleClassicAlert(
    backgroundContext(env, seller.sellerId, () => {}),
    classic,
    {
      alert_id: "704",
      alert_name: "payment_refunded",
      order_id: ids.order,
      event_time: "2026-01-01 00:00:00",
      currency: "USD",
      refund_type: "full",
      gross_refund: "20.40",
      tax_refund: "3.40",
    },
  );
  const path = `/v1/connections/${connection}/paddle-classic/historical-payment-tax`;
  expect(
    await api(seller.admin, "POST", path, {
      license: ids.license,
      payment: ids.payment,
      order_id: ids.order,
      amount: 1700,
      tax_amount: 340,
      currency: "USD",
      paid_at: firstPayment,
    }),
  ).toMatchObject({ status: 200 });
  await env.DB.batch(inFlight.statements);
  expect(
    await db
      .select({ amount: refunds.amount })
      .from(refunds)
      .where(eq(refunds.paymentId, ids.payment)),
  ).toEqual([{ amount: 1700 }]);
});

it("protects already imported orders and lets a signed renewal after EDD coverage grant access", async () => {
  const world = await fixture();
  const { connection, ids, seller } = world;
  const path = `/v1/connections/${connection}/paddle-classic/historical-payments`;
  const input = {
    license: ids.license,
    subscription_id: ids.subscription,
    subscription_payment_id: "302",
    order_id: "9100-1",
    amount: 5400,
    tax_amount: 1080,
    currency: "USD",
    paid_at: "2026-05-15T00:00:00Z",
  };
  expect((await api(seller.admin, "POST", path, input)).status).toBe(200);
  const bindConflict = await api(seller.admin, "POST", world.path, {
    ...world.binding,
    order_id: input.order_id,
  });
  expect(bindConflict.status).toBe(409);
  expect((await api(seller.admin, "POST", world.path, world.binding)).status).toBe(200);
  await db
    .update(licensePeriods)
    .set({ eddPaymentCoveredThrough: "2026-05-15T09:00:00.000Z" })
    .where(eq(licensePeriods.licenseId, ids.license));
  await world.deliver(world.fields("706", { event_time: "2026-05-15 14:23:11" }));
  expect(await world.event("706")).toMatchObject({ status: "processed" });
  expect(
    await db
      .select({ paidUntil: licenses.paidUntil })
      .from(licenses)
      .where(eq(licenses.id, ids.license)),
  ).toEqual([{ paidUntil: "2027-06-01T00:00:00.000Z" }]);
  expect(
    await db
      .select({ id: payments.externalPaymentId })
      .from(payments)
      .where(eq(payments.connectionId, connection)),
  ).toEqual([{ id: "302" }]);
});
