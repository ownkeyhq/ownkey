import { createExecutionContext, env } from "cloudflare:test";
import { addInterval, checkDownload, generateApiKey, hashApiKey, signDownload } from "@ownkey/core";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex, toBase64Url } from "../../../packages/core/src/encoding";
import type { WorkerBindings } from "../src/context";
import worker from "../src/index";
import { api, clientIp, createFixtureConnection, type Json, origin, upload } from "./helpers";
import {
  deliverPolar,
  event,
  fakeProviders,
  licenseOfOrder,
  order,
  type PolarWorld,
  polarSecret,
  polarToken,
  seedPolarWorld,
  subscription,
} from "./polar";

type Environment = "production" | "staging";
const environments: Record<Environment, WorkerBindings> = {
  production: { ...env, ENVIRONMENT: "production", EDD_LEGACY_ENABLED: "true" },
  staging: env,
};
type Mode = "live" | "sandbox";

const day = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * day).toISOString();
const plusYears = (from: string, years: number) => addInterval(from, "year", years);
const zip = new TextEncoder().encode("synthetic plugin ZIP");
const refusal = {
  error: { code: "test_purchase", message: expect.stringMatching(/test purchase/) },
};

let world: PolarWorld;
let live: string;
let release: string;
let asset: Json;
let calls: ReturnType<typeof fakeProviders>["calls"];
let seq = 0;

async function request(
  environment: Environment,
  key: string | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await worker.fetch(
    new Request(new URL(path, origin), {
      method,
      headers: {
        "CF-Connecting-IP": clientIp(),
        ...(key === null ? {} : { Authorization: `Bearer ${key}` }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    environments[environment],
    createExecutionContext(),
  );
  const text = await response.text();
  let parsed: Json = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: response.status, body: parsed };
}

async function secretKey(environment: Environment, scope: string) {
  seq += 1;
  const key = generateApiKey(environment === "production" ? "live" : "test");
  await env.DB.prepare(
    "INSERT INTO api_keys (id, seller_id, name, prefix, hash, scope) VALUES (?, ?, 'fixture', ?, ?, ?)",
  )
    .bind(
      `apk_testbuy${seq}`,
      world.seller.sellerId,
      key.slice(0, 12),
      await hashApiKey(key),
      scope,
    )
    .run();
  return key;
}

const connectionOf = (mode: Mode) => (mode === "live" ? live : world.connection);
const productOf = (mode: Mode, plan = "personal") =>
  `prod-${plan}-${mode}-${world.seller.sellerId}`;

async function mapPlan(plan: string, name: string, amount: number) {
  for (const mode of ["live", "sandbox"] as const) {
    const mapped = await api(world.seller.admin, "POST", `/v1/plans/${plan}/provider-prices`, {
      connection_id: connectionOf(mode),
      kind: "new",
      amount,
      currency: "USD",
      interval: "year",
      interval_count: 1,
      external_product_id: productOf(mode, name),
      external_price_id: `price-${name}-${mode}-${world.seller.sellerId}`,
    });
    expect(mapped.status).toBe(200);
  }
}

async function buy(mode: Mode, paidAt: string) {
  seq += 1;
  const id = `ord_testbuy_${seq}`;
  const sub = subscription(`sub_testbuy_${seq}`, {
    product: productOf(mode),
    modifiedAt: paidAt,
    periodEnd: plusYears(paidAt, 1),
  });
  await deliverPolar(
    connectionOf(mode),
    event(
      "order.paid",
      order(id, {
        subscription: sub,
        product: productOf(mode),
        email: `testbuy${seq}@example.com`,
        customerId: `pcus_testbuy_${seq}`,
        createdAt: paidAt,
        net: 4900,
      }),
    ),
  );
  const license = await licenseOfOrder(world.seller.sellerId, id);
  expect(license).toMatchObject({ plan_id: world.plan.id });
  return { license, sub };
}

/** Puts a second subscription on a license, as a paid renewal checkout does. */
async function subscribe(mode: Mode, license: string) {
  seq += 1;
  const id = `sub_testbuy_${seq}`;
  await env.DB.prepare(
    `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
      VALUES (?, ?, ?, ?, ?, 'active')`,
  )
    .bind(id, world.seller.sellerId, license, connectionOf(mode), id)
    .run();
  return subscription(id, { product: productOf(mode) });
}

function renewal(mode: Mode, sub: Json, paidAt: string) {
  seq += 1;
  const id = `ord_testbuy_${seq}`;
  return {
    id,
    deliver: () =>
      deliverPolar(
        connectionOf(mode),
        event(
          "order.paid",
          order(id, {
            reason: "subscription_cycle",
            subscription: { ...sub, modified_at: paidAt },
            product: productOf(mode),
            createdAt: paidAt,
            net: 4900,
          }),
        ),
        environments.production,
      ),
  };
}

async function periodOf(orderId: string) {
  return env.DB.prepare(
    `SELECT per.starts_at, per.ends_at FROM license_periods per
      JOIN payments p ON p.id = per.payment_id WHERE p.external_payment_id = ?`,
  )
    .bind(orderId)
    .first<{ starts_at: string; ends_at: string }>();
}

async function fileAccess(license: string, when: string, keyMode: "live" | "test" = "live") {
  const access = await checkDownload(drizzle(env.DB), asset.id, license, new Date(when), {
    keyMode,
  });
  return access.ok ? "open" : access.denial;
}

const subscriptionOf = (id: string) =>
  env.DB.prepare(
    "SELECT status, cancel_at_period_end FROM subscriptions WHERE external_subscription_id = ?",
  )
    .bind(id)
    .first();

async function expectEventsProcessed() {
  const { results } = await env.DB.prepare(
    "SELECT type, error FROM provider_events WHERE connection_id IN (?, ?) AND status <> 'processed'",
  )
    .bind(live, world.connection)
    .all();
  expect(results).toEqual([]);
}

const paidUntil = (license: string) =>
  env.DB.prepare("SELECT paid_until FROM licenses WHERE id = ?").bind(license).first("paid_until");

beforeEach(async () => {
  world = await seedPolarWorld();
  calls = fakeProviders().calls;
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  seq += 1;
  const connected = await createFixtureConnection(world.seller.admin, {
    brand: world.brand.id,
    provider: "polar",
    mode: "live",
    api_key: polarToken,
    store_id: `00000000-0000-4000-9000-${String(seq).padStart(12, "0")}`,
    webhook_secret: polarSecret,
  });
  expect(connected.status).toBe(200);
  live = connected.body.id;
  await mapPlan(world.plan.id, "personal", 4900);
  const created = await api(world.seller.admin, "POST", "/v1/releases", {
    product: world.product.id,
    version: "1.2.0",
  });
  release = created.body.id;
  const stored = await upload(world.seller.admin, release, "pro.zip", zip);
  expect(stored.status).toBe(200);
  asset = stored.body;
});
afterEach(() => vi.restoreAllMocks());

describe("rule-12: release files of a test purchase", () => {
  it.each([
    ["production", "sandbox", false],
    ["production", "live", true],
    ["staging", "sandbox", true],
  ] as const)("in %s, a %s purchase opens files: %s", async (environment, mode, open) => {
    const { license } = await buy(mode, at(-1));
    const { key } = license;
    const product = `/v1/products/${world.product.id}`;
    const call = (
      token: string | null,
      method: string,
      path: string,
      body?: unknown,
      headers?: Record<string, string>,
    ) => request(environment, token, method, path, body, headers);
    const downloaded = { status: 200, body: "synthetic plugin ZIP" };
    const refused = { status: 403, body: refusal };

    // The key itself works in every environment.
    expect((await call(null, "POST", `${product}/licenses/validate`, { key })).body).toMatchObject({
      valid: true,
    });
    expect(
      (
        await call(null, "POST", `${product}/licenses/activate`, {
          key,
          site_url: "https://shop.example.com",
        })
      ).status,
    ).toBe(200);

    const update = (await call(null, "POST", `${product}/update`, { key })).body;
    expect(update).toMatchObject({
      version: "1.2.0",
      download_link: open ? expect.any(String) : null,
    });
    expect(update.download_denied).toBe(open ? undefined : "test_purchase");
    const token = await signDownload(env.DOWNLOAD_HMAC_KEY, {
      assetId: asset.id,
      licenseId: license.id,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    });
    expect(await call(null, "GET", `/download/${token}`)).toMatchObject(
      open ? downloaded : refused,
    );

    const admin = await secretKey(environment, "admin");
    const link = await call(admin, "POST", `/v1/assets/${asset.id}/download-link`, {
      license_id: license.id,
    });
    expect(link).toMatchObject(open ? { status: 200 } : refused);

    const buyer = (await call(admin, "POST", `/v1/customers/${license.customer_id}/sessions`)).body
      .token;
    const account = (await call(buyer, "GET", `/v1/account?brand=${world.brand.id}`)).body;
    expect(account.licenses).toHaveLength(1);
    expect(account.licenses[0].test_purchase).toBe(open ? undefined : true);
    for (const version of [undefined, "1.2.0"]) {
      expect(
        await call(buyer, "POST", `/v1/account/licenses/${license.id}/download-link`, { version }),
      ).toMatchObject(open ? { status: 200 } : refused);
    }

    const automation = await secretKey(environment, "automation_read");
    const entitlements = await call(
      automation,
      "POST",
      "/v1/automation/list-license-entitlements",
      { license_id: license.id },
    );
    expect(entitlements.body.items[0].products[0]).toMatchObject({ access: true, downloads: open });
  });

  it.each([
    ["sandbox", false],
    ["live", true],
  ] as const)(
    "in production, a %s purchase opens bundle, native and EDD files: %s",
    async (mode, open) => {
      const { license } = await buy(mode, at(-1));
      const { key } = license;
      const file = open ? { status: 200 } : { status: 403, body: refusal };
      await env.DB.prepare("UPDATE licenses SET activation_limit = 2 WHERE id = ?")
        .bind(license.id)
        .run();
      const admin = await secretKey("production", "admin");
      const product = `/v1/products/${world.product.id}`;
      const call = (
        token: string | null,
        method: string,
        path: string,
        body?: unknown,
        headers?: Record<string, string>,
      ) => request("production", token, method, path, body, headers);

      const digest = await crypto.subtle.digest("SHA-512", zip);
      const app = await upload(world.seller.admin, release, "App.AppImage", zip);
      const bound = await api(
        world.seller.admin,
        "PUT",
        `/v1/assets/${app.body.id}/native-update`,
        {
          sha256: app.body.sha256,
          platform: "linux",
          arch: "x64",
          electron_sha512: btoa(String.fromCharCode(...new Uint8Array(digest))),
        },
      );
      expect(bound.status).toBe(200);
      const device = await call(null, "POST", `${product}/devices/activate`, {
        key,
        fingerprint: "machine",
      });
      expect(device.status).toBe(200);
      expect(
        await call(
          device.body.device_token,
          "GET",
          `${product}/updates/linux/x64/latest-linux.yml`,
          undefined,
          { "X-Ownkey-Fingerprint": toBase64Url(new TextEncoder().encode("machine")) },
        ),
      ).toMatchObject(file);

      const site = "https://shop.example.com";
      const activated = await call(null, "POST", `${product}/licenses/activate`, {
        key,
        site_url: site,
      });
      expect(activated.status).toBe(200);
      const proxy = await secretKey("production", "proxy");
      environments.production.EDD_LEGACY_PROXY_KEY_SHA256 = await sha256Hex(
        new TextEncoder().encode(proxy),
      );
      const legacy = await call(proxy, "POST", `${product}/edd-legacy`, {
        action: "get_version",
        key,
        site_url: site,
      });
      expect(legacy).toMatchObject({
        status: 200,
        body: { new_version: "1.2.0", package: open ? expect.stringMatching(/^https:/) : "" },
      });

      await env.DB.prepare("UPDATE plans SET kind = 'bundle' WHERE id = ?")
        .bind(world.plan.id)
        .run();
      const buyer = (await call(admin, "POST", `/v1/customers/${license.customer_id}/sessions`))
        .body.token;
      const account = (await call(buyer, "GET", `/v1/account?brand=${world.brand.id}`)).body;
      expect(account.licenses[0].test_purchase).toBe(open ? undefined : true);
      expect(
        await call(buyer, "POST", `/v1/account/licenses/${license.id}/download-link`, {
          product: world.product.id,
        }),
      ).toMatchObject(file);
    },
  );
});

describe("rule-12: release files with time added by hand", () => {
  it("opens files of a test purchase when the added month starts, and closes them after it", async () => {
    const bought = at(-40);
    const { license } = await buy("sandbox", bought);
    const testEnd = plusYears(bought, 1);
    const added = await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/periods`, {
      interval: "month",
    });
    expect(added.status).toBe(200);
    const end = addInterval(testEnd, "month", 1);
    expect(await paidUntil(license.id)).toBe(end);
    const shift = (from: string, days: number) =>
      new Date(Date.parse(from) + days * day).toISOString();
    expect(await fileAccess(license.id, at(1))).toBe("test_purchase");
    expect(await fileAccess(license.id, shift(testEnd, -1))).toBe("test_purchase");
    expect(await fileAccess(license.id, testEnd)).toBe("open");
    expect(await fileAccess(license.id, shift(end, -1))).toBe("open");
    // The sandbox subscription still has its grace, which opens no files.
    expect(await fileAccess(license.id, end)).toBe("test_purchase");
  });

  it("keeps files open for a live renewal paid early when the one before it is refunded", async () => {
    const { license } = await buy("sandbox", at(-40));
    const sub = await subscribe("live", license.id);
    const first = renewal("live", sub, at(-10));
    await first.deliver();
    await renewal("live", sub, at(-5)).deliver();
    await deliverPolar(
      connectionOf("live"),
      event("order.refunded", {
        ...order(first.id, {
          subscription: sub,
          product: productOf("live"),
          createdAt: at(-10),
          net: 4900,
        }),
        modified_at: at(-1),
        status: "refunded",
        refunded_amount: 4900,
      }),
      environments.production,
    );
    expect(await fileAccess(license.id, at(1))).toBe("open");
  });

  it("opens files at once for time added with dates that cover today", async () => {
    const { license } = await buy("sandbox", at(-40));
    const added = await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/periods`, {
      starts_at: at(-1),
      ends_at: at(30),
    });
    expect(added.status).toBe(200);
    expect(await fileAccess(license.id, at(1))).toBe("open");
    expect(await fileAccess(license.id, at(31))).toBe("test_purchase");
  });
});

describe("rule-07: live and sandbox payments on one license", () => {
  it("does not extend file access of a paid license with a sandbox renewal", async () => {
    const paidAt = at(-100);
    const { license, sub } = await buy("live", paidAt);
    await renewal("sandbox", await subscribe("sandbox", license.id), at(-1)).deliver();
    await expectEventsProcessed();
    expect(await subscriptionOf(sub.id)).toEqual({ status: "active", cancel_at_period_end: 0 });

    expect(await paidUntil(license.id)).toBe(plusYears(paidAt, 2));
    const liveEnd = Date.parse(plusYears(paidAt, 1));
    const before = new Date(liveEnd - day).toISOString();
    // Past any grace the live subscription allows.
    const after = new Date(liveEnd + 60 * day).toISOString();
    expect(await fileAccess(license.id, before)).toBe("open");
    expect(await fileAccess(license.id, after)).toBe("test_purchase");
    expect(await fileAccess(license.id, after, "test")).toBe("open");
  });

  it.each([[[0, 1, 2]], [[0, 2, 1]], [[1, 0, 2]], [[1, 2, 0]], [[2, 0, 1]], [[2, 1, 0]]])(
    "gives each live payment its full year, events delivered as %j",
    async (delivery) => {
      const bought = at(-40);
      const { license, sub } = await buy("sandbox", bought);
      const liveSub = await subscribe("live", license.id);
      const firstPaid = at(-30);
      const renewals = [
        renewal("live", liveSub, firstPaid),
        renewal("sandbox", sub, at(-20)),
        renewal("live", liveSub, at(-10)),
      ];
      for (const index of delivery) await renewals[index]?.deliver();

      const [first, test, second] = await Promise.all(renewals.map(({ id }) => periodOf(id)));
      expect(first).toEqual({ starts_at: firstPaid, ends_at: plusYears(firstPaid, 1) });
      expect(second).toEqual({
        starts_at: plusYears(firstPaid, 1),
        ends_at: plusYears(firstPaid, 2),
      });
      expect(test).toEqual({
        starts_at: plusYears(firstPaid, 1),
        ends_at: plusYears(firstPaid, 2),
      });
      const liveEnd = Date.parse(plusYears(firstPaid, 2));
      expect(await fileAccess(license.id, new Date(liveEnd - day).toISOString())).toBe("open");
    },
  );

  it("charges a live subscription again when its own paid time ends", async () => {
    const paidAt = at(-40);
    const { license, sub } = await buy("live", paidAt);
    const testSub = await subscribe("sandbox", license.id);
    for (const days of [-30, -20]) await renewal("sandbox", testSub, at(days)).deliver();
    calls.length = 0;
    await renewal("live", sub, at(-10)).deliver();

    await expectEventsProcessed();
    expect(await paidUntil(license.id)).toBe(plusYears(paidAt, 3));
    expect(calls.filter(({ path }) => path.endsWith(`/v1/subscriptions/${sub.id}`))).toEqual([
      {
        method: "PATCH",
        path: `api.polar.sh/v1/subscriptions/${sub.id}`,
        body: { current_billing_period_end: plusYears(paidAt, 2) },
      },
    ]);
  });

  it("replaces live and sandbox subscriptions apart, whatever arrives first", async () => {
    const { license, sub: replaced } = await buy("live", at(-40));
    const current = renewal("live", await subscribe("live", license.id), at(-20));
    const older = await subscribe("sandbox", license.id);
    await renewal("sandbox", older, at(-30)).deliver();
    const newer = await subscribe("sandbox", license.id);
    await renewal("sandbox", newer, at(-10)).deliver();
    await current.deliver();
    await expectEventsProcessed();
    const canceled = { status: "canceled", cancel_at_period_end: 1 };
    expect(await subscriptionOf(replaced.id)).toEqual(canceled);
    expect(await subscriptionOf(older.id)).toEqual(canceled);
    expect(await subscriptionOf(newer.id)).toEqual({ status: "active", cancel_at_period_end: 0 });
  });

  it("cancels an older sandbox subscription after a live payment", async () => {
    const { license, sub: test } = await buy("sandbox", at(-40));
    await renewal("live", await subscribe("live", license.id), at(-10)).deliver();
    await expectEventsProcessed();
    expect(await subscriptionOf(test.id)).toEqual({ status: "canceled", cancel_at_period_end: 1 });
  });

  it("keeps the period of a live payment when a sandbox store is imported later", async () => {
    const { license } = await buy("sandbox", at(-40));
    const liveSub = await subscribe("live", license.id);
    const paidAt = at(-10);
    const paid = renewal("live", liveSub, paidAt);
    await paid.deliver();
    // The import replaces the periods of its own payments with one read from the store.
    await env.DB.prepare(
      `UPDATE license_periods SET id = 'per_' || substr(license_id, 5), ends_at = ?, created_at = ?
        WHERE license_id = ? AND payment_id IN (SELECT id FROM payments WHERE connection_id = ?)`,
    )
      .bind(at(500), at(0), license.id, world.connection)
      .run();
    await renewal("live", liveSub, at(-5)).deliver();
    expect(await periodOf(paid.id)).toEqual({ starts_at: paidAt, ends_at: plusYears(paidAt, 1) });
    expect(await fileAccess(license.id, at(300))).toBe("open");
  });

  it("starts a live payment on its date after a sandbox plan switch that added time", async () => {
    const { license } = await buy("sandbox", at(-40));
    seq += 1;
    const upgrade = `pay_testbuy${seq}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO payments (id, seller_id, license_id, connection_id, external_payment_id, kind, amount, currency, paid_at, created_at)
          SELECT ?, seller_id, id, ?, ?, 'upgrade', 100, 'USD', ?, ? FROM licenses WHERE id = ?`,
      ).bind(upgrade, world.connection, upgrade, at(-39), at(-39), license.id),
      env.DB.prepare(
        `INSERT INTO license_periods (id, seller_id, license_id, payment_id, starts_at, ends_at, created_at)
          SELECT ?, seller_id, id, ?, ?, ?, ? FROM licenses WHERE id = ?`,
      ).bind(`per_switch${seq}`, upgrade, at(-39), at(700), at(-39), license.id),
    ]);
    const paidAt = at(-10);
    const paid = renewal("live", await subscribe("live", license.id), paidAt);
    await paid.deliver();
    expect(await periodOf(paid.id)).toEqual({ starts_at: paidAt, ends_at: plusYears(paidAt, 1) });
  });
});

describe("provider plan changes", () => {
  it.each([
    ["production", "live", "personal"],
    ["production", "sandbox", "agency"],
    ["staging", "live", "agency"],
  ] as const)(
    "in %s, a sandbox subscription moves a license bought %s to %s",
    async (environment, bought, expected) => {
      const agency = await api(world.seller.admin, "POST", "/v1/plans", {
        product: world.product.id,
        name: "Agency",
        activation_limit: null,
        interval: "year",
        price_amount: 9900,
        renewal_amount: 9900,
        currency: "USD",
      });
      expect(agency.status).toBe(200);
      await mapPlan(agency.body.id, "agency", 9900);
      const { license, sub } = await buy(bought, at(-10));
      const changing = bought === "sandbox" ? sub : await subscribe("sandbox", license.id);
      await deliverPolar(
        world.connection,
        event("subscription.updated", {
          ...changing,
          product_id: productOf("sandbox", "agency"),
          amount: 9900,
          modified_at: at(-1),
        }),
        environments[environment],
      );
      const plans = { personal: world.plan.id, agency: agency.body.id };
      expect(
        await env.DB.prepare("SELECT plan_id FROM licenses WHERE id = ?")
          .bind(license.id)
          .first("plan_id"),
      ).toBe(plans[expected]);
    },
  );
});

describe("rule-05: reversals on a license with live and sandbox payments", () => {
  const stateOf = (license: string) =>
    env.DB.prepare("SELECT disabled_reason, paid_until FROM licenses WHERE id = ?")
      .bind(license)
      .first();
  const refund = (mode: Mode, id: string, sub: Json, paidAt: string) =>
    deliverPolar(
      connectionOf(mode),
      event("order.refunded", {
        ...order(id, { subscription: sub, product: productOf(mode), createdAt: paidAt, net: 4900 }),
        status: "refunded",
        refunded_amount: 4900,
      }),
      environments.production,
    );

  it("keeps the live time when the sandbox purchase is refunded, until that is refunded too", async () => {
    const bought = at(-40);
    const paidAt = at(-10);
    const { license, sub } = await buy("sandbox", bought);
    const liveSub = await subscribe("live", license.id);
    const paid = renewal("live", liveSub, paidAt);
    await paid.deliver();
    await refund("sandbox", license.external_order_id, sub, bought);
    expect(await stateOf(license.id)).toEqual({
      disabled_reason: null,
      paid_until: plusYears(paidAt, 1),
    });
    expect(await fileAccess(license.id, at(1))).toBe("open");

    await refund("live", paid.id, liveSub, paidAt);
    expect(await stateOf(license.id)).toMatchObject({ disabled_reason: "refund" });
  });

  it.each([
    ["sandbox", "no"],
    ["live", "sandbox"],
  ] as const)(
    "disables a license when its %s purchase is refunded and %s time is left",
    async (mode, left) => {
      const bought = at(-40);
      const { license, sub } = await buy(mode, bought);
      if (left !== "no") {
        await renewal(left, await subscribe(left, license.id), at(-10)).deliver();
      }
      await refund(mode, license.external_order_id, sub, bought);
      expect(await stateOf(license.id)).toMatchObject({ disabled_reason: "refund" });
    },
  );
});
