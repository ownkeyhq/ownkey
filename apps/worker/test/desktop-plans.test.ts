import { createExecutionContext, createScheduledController, env, SELF } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, seedCatalog, seedSeller, upload } from "./helpers";
import { deliverPolar, event, fakeProviders, licenseOfOrder, order, seedPolarWorld } from "./polar";

const trials = "/v1/licenses/trials";
const email = "buyer@example.test";
const day = 86_400_000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function catalog() {
  const seller = await seedSeller();
  const { brand, product, plan } = await seedCatalog(seller);
  return {
    ...seller,
    brand: brand.slug,
    product: product.id,
    policy: `/v1/plans/${plan.id}/desktop`,
    input: { plan_id: plan.id, days: 7, email },
  };
}

it("isolates desktop policy by seller and validates the entire replacement", async () => {
  const { admin, read, policy } = await catalog();
  const other = await seedSeller();
  const empty = { offline_days: 0, features: [] };
  expect((await api(read, "GET", policy)).body).toEqual(empty);
  expect((await api(null, "GET", policy)).status).toBe(401);
  expect((await api(other.read, "GET", policy)).status).toBe(404);
  expect((await api(other.admin, "PUT", policy, empty)).status).toBe(404);
  expect((await api(read, "PUT", policy, empty)).status).toBe(403);
  const max = {
    offline_days: 30,
    features: Array.from({ length: 64 }, (_, i) => `export.pdf_${i}`.padEnd(64, "-")),
  };
  expect((await api(admin, "PUT", policy, max)).body).toEqual(max);
  for (const change of [
    ...[-1, 31, 1.5, "2"].map((offline_days) => ({ offline_days })),
    ...["", "é", "PDF", "1day", "with space", "a".repeat(65)].map((name) => ({ features: [name] })),
    { features: ["pdf", "pdf"] },
    { features: [...max.features, "a"] },
    { features: null },
  ]) {
    expect((await api(admin, "PUT", policy, { ...empty, ...change })).status).toBe(400);
  }
  expect((await api(read, "GET", policy)).body).toEqual(max);
  expect((await api(admin, "PUT", policy, empty)).body).toEqual(empty);
  expect((await api(read, "GET", policy)).body).toEqual(empty);
});

it("rule-20: rejects unauthorized, invalid and sales-only trials before creating a buyer", async () => {
  const { admin, read, sellerId, input, product } = await catalog();
  expect((await api(null, "POST", trials, input)).status).toBe(401);
  expect((await api(read, "POST", trials, input)).status).toBe(403);
  expect((await api((await seedSeller()).admin, "POST", trials, input)).status).toBe(404);
  for (const days of [0, 91, 2.5, "7", null]) {
    expect((await api(admin, "POST", trials, { ...input, days })).status).toBe(400);
  }
  expect((await api(admin, "POST", trials, { ...input, email: "bad" })).status).toBe(400);
  expect((await api(admin, "PATCH", `/v1/products/${product}`, { sales_only: true })).status).toBe(
    200,
  );
  expect((await api(admin, "POST", trials, input)).status).toBe(409);
  expect(
    await env.DB.prepare("SELECT 1 FROM customers WHERE seller_id = ?").bind(sellerId).first(),
  ).toBeNull();
});

it("rolls back the buyer and trial if the period write fails, then allows a retry", async () => {
  const { admin, sellerId, input } = await catalog();
  await env.DB.prepare(`CREATE TRIGGER reject_trial_period BEFORE INSERT ON license_periods
    BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`).run();
  try {
    expect((await api(admin, "POST", trials, input)).status).toBe(500);
    for (const table of ["customers", "licenses", "license_periods"]) {
      expect(
        await env.DB.prepare(`SELECT 1 FROM ${table} WHERE seller_id = ?`).bind(sellerId).first(),
      ).toBeNull();
    }
  } finally {
    await env.DB.prepare("DROP TRIGGER reject_trial_period").run();
  }
  expect((await api(admin, "POST", trials, input)).status).toBe(200);
});

it("rule-24: concurrent trials create one key and period per buyer and product, not per plan", async () => {
  const { admin, read, sellerId, product, input } = await catalog();
  const other = await api(admin, "POST", "/v1/plans", {
    product,
    name: "Agency",
    interval: null,
    activation_limit: null,
  });
  expect(other.status).toBe(200);
  const requests = [input, { ...input, plan_id: other.body.id }];
  const race = await Promise.all(requests.map((body) => api(admin, "POST", trials, body)));
  const winner = race.findIndex((r) => r.status === 200);
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  const original = race[winner];
  expect(original?.headers.get("cache-control")).toBe("no-store");
  expect(original?.body.key).toMatch(/^LZB-[0-9A-F-]{36}$/);
  const retry = { ...requests[winner], email: "  BUYER@Example.test  " };
  const copies = await Promise.all([
    api(admin, "POST", trials, retry),
    api(admin, "POST", trials, retry),
  ]);
  for (const copy of copies) expect(copy.body).toEqual(original?.body);
  const conflict = await api(admin, "POST", trials, { ...retry, days: 8 });
  expect(conflict).toMatchObject({ status: 409, body: { error: { code: "trial_exists" } } });
  expect(conflict.text).not.toContain(original?.body.key);
  const { licenses } = (await api(read, "GET", "/v1/licenses")).body;
  expect(licenses).toMatchObject([
    { id: original?.body.license_id, customer_email: email, source: "trial" },
  ]);
  const detail = (await api(read, "GET", `/v1/licenses/${licenses[0].id}`)).body;
  expect(Date.parse(detail.paid_until) - Date.parse(detail.created_at)).toBe(7 * day);
  expect(detail.periods).toMatchObject([
    { payment_id: null, starts_at: detail.created_at, ends_at: original?.body.paid_until },
  ]);
  const second = await seedCatalog({ admin, read, sellerId }, "-second");
  const secondTrial = await api(admin, "POST", trials, {
    ...input,
    plan_id: second.plan.id,
    days: 90,
  });
  expect(secondTrial.status).toBe(200);
  const secondDetail = (await api(read, "GET", `/v1/licenses/${secondTrial.body.license_id}`)).body;
  expect(secondDetail.customer_id).toBe(detail.customer_id);
  expect(Date.parse(secondDetail.paid_until) - Date.parse(secondDetail.created_at)).toBe(90 * day);
});

it("never bills, renews, extends or emails a trial, even on a priced recurring plan", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2031-01-01T03:00:00.000Z"));
  const { admin, read, sellerId, input, brand } = await catalog();
  const { body } = await api(admin, "POST", trials, input);
  const path = `/v1/licenses/${body.license_id}`;
  const detail = (await api(read, "GET", path)).body;
  expect(detail).toMatchObject({
    renewal: { renewable: false },
    subscriptions: [],
    locked_renewal_amount: null,
  });
  const token = (await api(admin, "POST", `/v1/customers/${detail.customer_id}/sessions`)).body
    .token;
  const account = await api(token, "GET", `/v1/account?brand=${brand}`);
  expect(account.body.licenses).toMatchObject([
    {
      renewable: false,
      renewal_price: null,
      payments: [],
      key: body.key,
      paid_until: body.paid_until,
    },
  ]);
  for (const response of [
    await api(admin, "POST", `${path}/renewal-checkout`),
    await api(token, "POST", `/v1/account/licenses/${body.license_id}/renew`),
  ]) {
    expect(response).toMatchObject({ status: 409, body: { error: { code: "not_renewable" } } });
  }
  expect((await api(admin, "POST", `${path}/periods`, { interval: "year" })).status).toBe(409);
  expect(
    (await api(admin, "PUT", `${path}/locked-price`, { amount: 100, currency: "USD" })).status,
  ).toBe(409);
  expect((await api(admin, "POST", `${path}/resend-email`)).status).toBe(409);
  expect((await api(read, "GET", "/v1/overview")).body.valid_licenses.seller_count).toBe(0);
  for (const offset of [0, 8]) {
    const scheduledTime = Date.parse(body.paid_until) + (offset - 7) * day;
    vi.setSystemTime(scheduledTime);
    await worker.scheduled(
      createScheduledController({ cron: "0 3 * * *", scheduledTime }),
      env,
      createExecutionContext(),
    );
  }
  expect(
    await env.DB.prepare("SELECT max(valid_licenses) AS used FROM usage_daily WHERE seller_id = ?")
      .bind(sellerId)
      .first("used"),
  ).toBe(0);
  for (const table of ["checkouts", "payments", "subscriptions", "emails"]) {
    expect(
      await env.DB.prepare(`SELECT 1 FROM ${table} WHERE seller_id = ?`).bind(sellerId).first(),
    ).toBeNull();
  }
});

it("a new checkout for the same buyer and plan pays for a separate license", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { seller, plan, product, connection } = await seedPolarWorld();
  fakeProviders();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  const trial = await api(seller.admin, "POST", trials, { plan_id: plan.id, email, days: 1 });
  expect(trial.status).toBe(200);
  const checkout = await api(seller.admin, "POST", `/v1/plans/${plan.id}/checkouts`, { email });
  expect(checkout.body).toMatchObject({ kind: "new", license_id: null });
  const paid = order("paid-after-trial", {
    email,
    createdAt: new Date().toISOString(),
    metadata: { ownkey_checkout_id: checkout.body.id },
  });
  await deliverPolar(connection, event("order.paid", paid));
  const purchase = await licenseOfOrder(seller.sellerId, paid.id);
  expect(purchase).toMatchObject({ customer_id: checkout.body.customer_id, plan_id: plan.id });
  expect(purchase.id).not.toBe(trial.body.license_id);
  vi.setSystemTime(Date.parse(trial.body.paid_until));
  const validate = (key: string) =>
    api(null, "POST", `/v1/products/${product.id}/licenses/validate`, { key });
  expect((await validate(trial.body.key)).body.status).toBe("expired");
  expect((await validate(purchase.key)).body.status).toBe("valid");
});

it("rule-02, rule-12: a lifetime plan grants features and one slot, but nothing past trial expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { admin, read, product, input, policy, brand } = await catalog();
  const path = `/v1/products/${product}`;
  await api(admin, "PATCH", path, { key_visible: false });
  await api(admin, "PATCH", `/v1/plans/${input.plan_id}`, {
    interval: null,
    downloads: "lifetime",
  });
  const release = await api(admin, "POST", "/v1/releases", { product, version: "1.0.0" });
  const asset = await upload(
    admin,
    release.body.id,
    "desktop.zip",
    new TextEncoder().encode("zip"),
  );
  const { body: trial } = await api(admin, "POST", trials, { ...input, days: 1 });
  const { key, license_id, paid_until } = trial;
  const detail = (await api(read, "GET", `/v1/licenses/${license_id}`)).body;
  expect(detail).toMatchObject({ key, activation_limit: 1, source: "trial", paid_until });
  const fingerprint = "synthetic-installation";
  const device = await api(null, "POST", `${path}/devices/activate`, { key, fingerprint });
  expect(device.status).toBe(200);
  const check = () =>
    api(null, "POST", `${path}/devices/check`, {
      device_token: device.body.device_token,
      fingerprint,
    });
  expect((await check()).body).toMatchObject({
    features: [],
    trial: true,
    paid_until,
    offline_license: null,
  });
  const features = ["pdf.export", "v2-tools"];
  await api(admin, "PUT", policy, { features, offline_days: 0 });
  expect((await check()).body.features).toEqual(features);
  const activate = () =>
    api(null, "POST", `${path}/licenses/machines/activate`, { key, fingerprint: "second" });
  expect((await activate()).body.error.code).toBe("activation_limit");

  vi.setSystemTime(Date.parse(paid_until) - 1);
  const token = (await api(admin, "POST", `/v1/customers/${detail.customer_id}/sessions`)).body
    .token;
  const legacy = await api(token, "GET", `/v1/account?brand=${brand}`);
  expect(legacy.body.licenses[0].key).toBe("");
  expect(legacy.text).not.toContain(key);
  const view = () => api(token, "GET", `/app/account/${brand}/view`);
  const buyer = await view();
  expect(buyer.body.licenses).toMatchObject([
    { status: "valid", trial: true, key_visible: false, latest_version: "1.0.0" },
  ]);
  expect(buyer.body.licenses[0]).not.toHaveProperty("key");
  expect(buyer.text).not.toContain(key);
  const update = () => api(null, "POST", `${path}/update`, { key });
  const link = (body = {}) =>
    api(token, "POST", `/v1/account/licenses/${license_id}/download-link`, body);
  const url = (await update()).body.download_link;
  expect((await SELF.fetch(url)).status).toBe(200);
  expect((await link()).status).toBe(200);

  vi.setSystemTime(Date.parse(paid_until));
  expect((await check()).status).toBe(403);
  expect((await activate()).body.error.code).toBe("license_expired");
  expect((await api(null, "POST", `${path}/licenses/validate`, { key })).body).toMatchObject({
    valid: false,
    status: "expired",
  });
  expect((await update()).body.download_link).toBeNull();
  expect((await view()).body.licenses).toMatchObject([{ status: "expired", latest_version: null }]);
  expect((await link()).status).toBe(403);
  expect((await link({ version: "1.0.0" })).status).toBe(403);
  expect(
    (await api(admin, "POST", `/v1/assets/${asset.body.id}/download-link`, { license_id })).status,
  ).toBe(403);
  expect((await SELF.fetch(url, { headers: { range: "bytes=0-0" } })).status).toBe(403);
});
