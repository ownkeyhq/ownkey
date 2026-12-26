import { env, SELF } from "cloudflare:test";
import { scheduleAutomation } from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import app from "../../zapier/index.js";
import { backgroundContext } from "../src/background";
import { api, seedCatalog, seedSeller, upload } from "./helpers";
import {
  consume,
  drain,
  fakeLemonSqueezyApi,
  invoice,
  licenseKey,
  order,
  post,
  seedLicense,
  seedWorld,
  subscription,
  variants,
  webhookBody,
} from "./lemonsqueezy";

// Run the client against the actual Worker routes. The packaged tests separately
// exercise the platform SDK's HTTP adapter and its request/error logging.
const z = {
  errors: { Error, ExpiredAuthError: Error, ThrottledError: Error },
  async request({ url, method, headers, body }) {
    expect(new URL(url).origin).toBe("https://api-staging.ownkey.dev");
    let json = "";
    if (body) for await (const chunk of body) json += chunk;
    return SELF.fetch(url, { method, headers, body: json || undefined });
  },
};

beforeEach(() => {
  vi.stubEnv("OWNKEY_ENVIRONMENT", "test");
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function connect(seller) {
  const { body } = await api(seller.admin, "POST", "/v1/api-keys", {
    name: "Orders",
    scope: "automation_write",
  });
  const authData = { api_key: body.key };
  expect(await app.authentication.test(z, { authData })).toMatchObject({ environment: "Test" });
  return {
    authData,
    run(name, inputData) {
      const op = app.creates[name] ?? app.searches[name];
      return op.operation.perform(z, { authData, inputData });
    },
    async recent(name, inputData = {}) {
      const op = app.triggers[name].operation;
      const rows = await op.performList(z, { authData, inputData });
      for (const row of rows)
        expect(Object.keys(row).sort()).toEqual(Object.keys(op.sample).sort());
      return rows;
    },
  };
}

it("runs the Zapier client against the catalog, six searches and seven actions without exposing a license or device secret", async () => {
  const seller = await seedSeller();
  const { brand, product, plan } = await seedCatalog(seller);
  const { authData, run, recent } = await connect(seller);
  const selection = { brand_id: brand.id, product_id: product.id };
  const fields = app.creates.create_license.operation.inputFields;
  for (const item of [brand, product, plan]) {
    const field = fields.find(
      (f) => f.key === (item === plan ? "plan_id" : item === product ? "product_id" : "brand_id"),
    );
    expect((await field.choices.perform(z, { authData, inputData: selection })).results).toEqual([
      { id: item.id, label: `${item.name} (${item.id})` },
    ]);
  }
  const email = "buyer@example.test";
  const customer = await run("create_customer", { email });
  expect(await run("find_customer", { email })).toEqual([customer]);
  const order = {
    source: "Shopify",
    store_id: "s1",
    order_id: "100",
    line_id: "3",
    subscription_id: "sub-100",
  };
  const time = Date.now() - 60_000;
  const at = (n) => new Date(time + n * 1000).toISOString();
  const license = await run("create_license", {
    ...selection,
    ...order,
    plan_id: plan.id,
    email,
    occurred_at: at(0),
  });
  expect(await run("find_license", order)).toEqual([license]);
  const target = { license_id: license.id };
  const renewed = await run("renew_license", {
    ...target,
    invoice_id: "inv-2",
    occurred_at: at(1),
  });
  expect(renewed.paid_until > license.paid_until).toBe(true);
  expect(
    (await run("suspend_license", { ...target, operation_id: "hold", occurred_at: at(2) })).status,
  ).toBe("disabled");
  expect((await run("list_license_entitlements", target))[0].products[0].access).toBe(false);
  expect(
    (await run("reinstate_license", { ...target, operation_id: "restore", occurred_at: at(3) }))
      .status,
  ).toBe("valid");
  expect(
    (
      await run("update_license_limit", {
        ...target,
        operation_id: "increase",
        occurred_at: at(4),
        activation_limit: 2,
      })
    ).activation_limit,
  ).toBe(2);
  const key = await env.DB.prepare("SELECT key FROM licenses WHERE id = ?")
    .bind(license.id)
    .first("key");
  const site_url = "https://example.test/network/";
  const fingerprint = "private-device-reference";
  const path = `/v1/products/${product.id}/licenses/`;
  for (const prefix of ["", "machines/"]) {
    const input = prefix ? { key, fingerprint } : { key, site_url };
    for (const created of [true, false]) {
      expect((await api(null, "POST", `${path}${prefix}activate`, input)).body.created).toBe(
        created,
      );
    }
  }
  const [site] = await run("find_activation", { ...target, ...selection, site_url });
  expect(
    (
      await run("deactivate_site", {
        ...selection,
        activation_id: site.id,
        operation_id: "move",
        occurred_at: new Date().toISOString(),
      })
    ).active,
  ).toBe(false);
  expect(
    (await api(null, "POST", `${path}machines/deactivate`, { key, fingerprint })).body.deactivated,
  ).toBe(true);
  const published = app.triggers.release_published.operation;
  const other = await seedCatalog(seller, "-other");
  const subscriptions = [];
  for (const inputData of [selection, { brand_id: other.brand.id, product_id: other.product.id }]) {
    subscriptions.push(
      await published.performSubscribe(z, {
        authData,
        inputData,
        targetUrl: `https://hooks.zapier.com/hooks/standard/202/release-${subscriptions.length}/`,
      }),
    );
  }
  const version = "1.2.3";
  const { body: release } = await api(seller.admin, "POST", "/v1/releases", {
    product: product.id,
    version,
    channel: "beta",
  });
  const filename = "fixture.zip";
  const asset = await upload(seller.admin, release.id, filename, new Uint8Array([1, 2, 3]));
  expect((await run("find_release", { ...selection, version }))[0].id).toBe(release.id);
  expect((await run("find_release_asset", { release_id: release.id, filename }))[0].size).toBe(3);
  expect(await recent("release_published")).toEqual([]);
  for (let i = 0; i < 2; i++) {
    expect(
      (
        await api(seller.admin, "POST", `/v1/releases/${release.id}/publish`, {
          assets: [asset.body.id],
        })
      ).status,
    ).toBe(200);
  }
  const deliveries = await env.DB.prepare(
    "SELECT endpoint_id FROM webhook_deliveries WHERE seller_id = ?",
  )
    .bind(seller.sellerId)
    .all();
  expect(deliveries.results).toEqual([{ endpoint_id: subscriptions[0].id }]);
  const events = [];
  for (const name of [
    "customer_created",
    "license_created",
    "license_renewed",
    "license_suspended",
    "license_reinstated",
    "site_activated",
    "site_deactivated",
    "machine_activated",
    "machine_deactivated",
    "release_created",
    "release_published",
  ]) {
    const rows = await recent(name);
    expect(rows, name).toHaveLength(1);
    events.push(rows[0]);
  }
  expect(await recent("payment_received")).toEqual([]);
  for (const secret of [email, key, site_url, fingerprint, "fingerprint_hash", "download_url"]) {
    expect(JSON.stringify([events, customer, license, site])).not.toContain(secret);
  }
  // A new native checkout connection must not offer a second charge for an external subscription.
  await env.DB.prepare(`INSERT INTO connections(id,seller_id,brand_id,provider,mode,credentials)
    VALUES ('con_later',?,?,'polar','sandbox','{}')`)
    .bind(seller.sellerId, brand.id)
    .run();
  await env.DB.prepare("UPDATE brands SET checkout_connection_id = 'con_later' WHERE id = ?")
    .bind(brand.id)
    .run();
  const detail = `/v1/licenses/${license.id}`;
  expect((await api(seller.admin, "GET", detail)).body.renewal.renewable).toBe(false);
  expect((await api(seller.admin, "POST", `${detail}/renewal-checkout`)).body.error.code).toBe(
    "not_renewable",
  );
});

it("rule-19 and rule-26: rolling back a business batch leaves neither an event nor a notification", async () => {
  const seller = await seedSeller();
  const { authData, recent } = await connect(seller);
  await app.triggers.customer_created.operation.performSubscribe(z, {
    authData,
    targetUrl: "https://hooks.zapier.com/hooks/standard/202/transaction/",
  });
  const insert = env.DB.prepare(
    "INSERT INTO customers (id, seller_id, email) VALUES ('cus_rollback', ?, 'test@example.test')",
  ).bind(seller.sellerId);
  await expect(env.DB.batch([insert, insert])).rejects.toThrow(/UNIQUE/);
  expect(await recent("customer_created")).toEqual([]);
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM webhook_deliveries WHERE seller_id = ?")
      .bind(seller.sellerId)
      .first("n"),
  ).toBe(0);
});

it("rule-05: links a late license to one confirmed sale, resolves the real queued callback and keeps partial and full refunds separate", async () => {
  const world = await seedWorld();
  world.items.set("1000", variants.personal);
  const provider = fakeLemonSqueezyApi(world);
  const { authData, recent } = await connect(world.seller);
  const op = app.triggers.payment_received.operation;
  const inputData = { brand_id: world.product.brand_id, product_id: world.product.id };
  const targetUrl = "https://hooks.zapier.com/hooks/standard/101/sheet/";
  const subscribeData = await op.performSubscribe(z, { authData, inputData, targetUrl });
  async function send(...args) {
    expect((await post(world.connection, webhookBody(...args))).status).toBeLessThan(300);
    await drain(world.connection);
  }
  await send("order_created", "orders", "100", order("100"));
  expect(await recent("payment_received", inputData)).toEqual([]);
  await send("license_key_created", "license-keys", "300", licenseKey());
  await send("order_created", "orders", "100", order("100"));
  const sales = await recent("payment_received", inputData);
  expect(sales).toHaveLength(1);
  expect(sales[0]).toMatchObject({
    amount: 4900,
    currency: "USD",
    payment_kind: "new",
    license_id: expect.any(String),
  });
  expect(await recent("license_renewed")).toEqual([]);
  expect((await recent("license_created"))[0].paid_until).toBe("2027-01-31T10:00:00.000Z");
  const deliveries = env.EVENTS.send.mock.calls
    .map(([m]) => m.eventId)
    .filter((id) => id.startsWith("whd_"));
  expect(deliveries).toHaveLength(1);
  let received;
  provider.mockImplementationOnce(async (url, init) => {
    received = { url, body: JSON.parse(init.body) };
    return new Response(null, { status: 204 });
  });
  await consume(deliveries);
  expect(received).toEqual({ url: targetUrl, body: { delivery_id: deliveries[0] } });
  expect(
    await op.perform(z, { authData, inputData, subscribeData, cleanedRequest: received.body }),
  ).toEqual(sales);
  for (const refunded of [1200, 5170, 5170])
    await send("order_refunded", "orders", "100", order("100", { refunded }));
  await send("order_created", "orders", "100", order("100"));
  await send("license_key_created", "license-keys", "300", licenseKey());
  expect(await recent("payment_received", inputData)).toEqual(sales);
  expect(
    (await api(world.seller.admin, "GET", `/v1/licenses/${sales[0].license_id}`)).body.disabled_at,
  ).toBeTruthy();
  expect((await recent("payment_refunded")).map((r) => r.refund_kind).sort()).toEqual([
    "full",
    "partial",
  ]);
  expect((await recent("license_suspended"))[0].license_id).toBe(sales[0].license_id);
});

it.each([0, 5170])(
  "rule-05: a renewal before the key arrives preserves the purchased term (refunded: %i)",
  async (refunded) => {
    const world = await seedWorld();
    world.items.set("1000", variants.personal);
    fakeLemonSqueezyApi(world);
    const { recent } = await connect(world.seller);
    for (const body of [
      webhookBody("order_created", "orders", "100", order("100")),
      webhookBody("subscription_created", "subscriptions", "900", subscription("900")),
      webhookBody(
        refunded ? "subscription_payment_refunded" : "subscription_payment_success",
        "subscription-invoices",
        "5001",
        invoice({ refunded }),
      ),
      webhookBody("license_key_created", "license-keys", "300", licenseKey()),
    ]) {
      expect((await post(world.connection, body)).status).toBe(200);
      await drain(world.connection);
    }
    const [grant] = await recent("license_created");
    const firstTerm = "2027-01-31T10:00:00.000Z";
    const nextTerm = "2028-01-31T10:00:00.000Z";
    expect(
      (await api(world.seller.admin, "GET", `/v1/licenses/${grant.license_id}`)).body.paid_until,
    ).toBe(refunded ? firstTerm : nextTerm);
    expect(grant.paid_until).toBe(firstTerm);
    expect((await recent("license_renewed")).map((row) => row.paid_until)).toEqual(
      refunded ? [] : [nextTerm],
    );
  },
);

it("rule-26: a Zap enabled during grace gets one expiration when the provider ends access early", async () => {
  const world = await seedWorld();
  const { authData, recent } = await connect(world.seller);
  const paidUntil = new Date(Date.now() - 3 * 86400000).toISOString();
  const license = await seedLicense(world, { paidUntil });
  await seedLicense(world, { paidUntil });
  await env.DB.prepare(`INSERT INTO subscriptions(id,seller_id,license_id,connection_id,external_subscription_id,status)
    VALUES ('sub_grace',?,?,?,'sub-early','past_due')`)
    .bind(world.seller.sellerId, license.id, world.connection)
    .run();
  const ctx = backgroundContext(env, "", () => {});
  await scheduleAutomation(ctx, Date.now());
  expect(await recent("license_expired")).toEqual([]);
  const early = await app.triggers.license_expired.operation.performSubscribe(z, {
    authData,
    targetUrl: "https://hooks.zapier.com/hooks/standard/202/expired/",
  });
  await env.DB.prepare("UPDATE subscriptions SET status = 'ended' WHERE id = 'sub_grace'").run();
  await app.triggers.license_expired.operation.performSubscribe(z, {
    authData,
    targetUrl: "https://hooks.zapier.com/hooks/standard/202/late/",
  });
  await scheduleAutomation(ctx, Date.now());
  await scheduleAutomation(ctx, Date.now());
  expect((await recent("license_expired")).map((r) => r.license_id)).toEqual([license.id]);
  expect(
    (
      await env.DB.prepare(
        "SELECT endpoint_id FROM webhook_deliveries WHERE event = 'license.expired'",
      ).all()
    ).results,
  ).toEqual([{ endpoint_id: early.id }]);
  expect(env.EVENTS.send.mock.calls.filter(([m]) => m.eventId.startsWith("whd_"))).toHaveLength(1);
});

it("warns once at seven days of access, drops a stale warning, observes grace and prunes history", async () => {
  const world = await seedWorld();
  const { authData, recent } = await connect(world.seller);
  const op = app.triggers.license_expiring.operation;
  await op.performSubscribe(z, {
    authData,
    targetUrl: "https://hooks.zapier.com/hooks/standard/202/warning/",
  });
  const day = 86400000;
  const now = Date.now();
  const date = (days) => new Date(now + days * day).toISOString();
  const first = await seedLicense(world, { paidUntil: date(7) });
  const other = await seedLicense(world, { paidUntil: date(1) });
  await seedLicense(world, { paidUntil: null });
  await seedLicense(world, { paidUntil: date(1), disabled: true });
  await env.DB.prepare(`INSERT INTO subscriptions(id,seller_id,license_id,connection_id,external_subscription_id,status)
    VALUES ('sub_due',?,?,?,'sub-1','past_due')`)
    .bind(world.seller.sellerId, other.id, world.connection)
    .run();
  vi.useFakeTimers({ toFake: ["Date"] });
  const tick = async (time) => {
    vi.setSystemTime(time);
    await scheduleAutomation(
      backgroundContext(env, "", () => {}),
      time,
    );
  };
  await tick(now - 1);
  expect(await recent("license_expiring")).toEqual([]);
  await tick(now);
  await tick(now);
  expect((await recent("license_expiring")).map((r) => r.license_id)).toEqual([first.id]);
  expect(
    (
      await api(world.seller.admin, "POST", `/v1/licenses/${first.id}/periods`, {
        interval: "year",
      })
    ).status,
  ).toBe(200);
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 204 }));
  const pending = env.EVENTS.send.mock.calls.map(([m]) => m.eventId);
  expect(pending).toHaveLength(1);
  await consume(pending);
  expect(fetch).not.toHaveBeenCalled();
  expect(
    await env.DB.prepare("SELECT status FROM webhook_deliveries WHERE id = ?")
      .bind(pending[0])
      .first("status"),
  ).toBe("canceled");
  fetch.mockRestore();
  await tick(now + 8 * day);
  expect((await recent("license_expiring")).map((r) => r.access_until)).toEqual([date(15)]);
  await tick(now + 15 * day - 1);
  expect(await recent("license_expired")).toEqual([]);
  await tick(now + 15 * day);
  await tick(now + 15 * day);
  expect((await recent("license_expired")).map((r) => r.license_id)).toEqual([other.id]);
  await tick(now + 46 * day);
  expect(await env.DB.prepare("SELECT count(*) AS n FROM automation_events").first("n")).toBe(0);
  expect(await env.DB.prepare("SELECT count(*) AS n FROM webhook_deliveries").first("n")).toBe(0);
});
