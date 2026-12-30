import {
  applyD1Migrations,
  createExecutionContext,
  createScheduledController,
  env,
} from "cloudflare:test";
import { hostedBillingReady, newId, signStandardWebhook } from "@ownkey/core";
import {
  type HostedBillingInterval,
  type HostedTierId,
  hostedTierIds,
  hostedTierPrice,
} from "@ownkey/core/billing/tiers";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkerBindings } from "../src/context";
import worker from "../src/index";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import { seedCatalog } from "./helpers";

const now = Date.parse("2030-01-01T03:00:00Z");
const day = 86_400_000;
const dayAt = (days: number) => new Date(now + days * day).toISOString();
const organization = crypto.randomUUID();
const products = Object.fromEntries(
  hostedTierIds.map((tier) => [tier, { month: crypto.randomUUID(), year: crypto.randomUUID() }]),
) as Record<HostedTierId, Record<HostedBillingInterval, string>>;
const secret = "synthetic-webhook-secret";
const enabled: WorkerBindings = {
  ...env,
  SELLER_SIGNUP_ENABLED: "true",
  HOSTED_POLAR_CATALOG: JSON.stringify({ organization, products }),
  HOSTED_POLAR_TOKEN: "synthetic-hosted-token",
  HOSTED_POLAR_WEBHOOK_SECRET: secret,
};

const subscribeToStart = { state: "subscribe", tier: "start", trial_ends_at: null };
const checkoutOpen = { state: "checkout_open", trial_ends_at: null };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function seller(
  role: "owner" | "admin" | "support" = "owner",
  trialEnds: string | null = "2000-01-01T00:00:00.000Z",
) {
  vi.setSystemTime(now);
  const user = await seedDashboardUser(role);
  await env.DB.prepare("UPDATE sellers SET trial_ends_at = ? WHERE id = ?")
    .bind(trialEnds, user.sellerId)
    .run();
  const cookie = await signIn(user);
  return {
    ...user,
    call: (name: string, body: object = {}) =>
      dashboard(`/app/ops/${name}`, { body, cookie, bindings: enabled }),
    billing: (op: "get" | "checkout" | "portal", bindings?: WorkerBindings, body: object = {}) =>
      dashboard(`/app/ops/hostedBilling.${op}`, {
        body,
        cookie,
        bindings: bindings ?? enabled,
      }),
    plan: () =>
      env.DB.prepare("SELECT plan FROM sellers WHERE id = ?").bind(user.sellerId).first("plan"),
  };
}

function fixturePolar(sellerId: string, interval: HostedBillingInterval = "month") {
  const checkoutId = crypto.randomUUID();
  const checkoutUrl = "https://sandbox.polar.sh/checkout/synthetic-session";
  const subscription = {
    id: crypto.randomUUID(),
    checkout_id: checkoutId,
    customer: { id: crypto.randomUUID(), external_id: sellerId, organization_id: organization },
    product_id: products.start[interval],
    recurring_interval: interval,
    recurring_interval_count: 1,
    created_at: dayAt(0),
    modified_at: dayAt(0),
    status: "active",
    cancel_at_period_end: false,
    pending_update: null,
  };
  const writes: unknown[] = [];
  let checkoutStatus = "open";
  let checkoutSubscription: string | null = null;
  let readSubscription = async () => subscription;
  let listSubscriptions = async (_page: number): Promise<unknown> => ({
    items: [],
    pagination: { max_page: 0 },
  });
  let upgradeFailure: "none" | "before" | "after" = "none";
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
    const url = new URL(String(request));
    expect(url.origin).toBe("https://sandbox-api.polar.sh");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer synthetic-hosted-token");
    if (init?.method !== "GET") {
      writes.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
    }
    const checkout = {
      id: checkoutId,
      url: checkoutUrl,
      external_customer_id: sellerId,
      status: checkoutStatus,
      subscription_id: checkoutSubscription,
    };
    if (url.pathname === "/v1/checkouts/" || url.pathname === `/v1/checkouts/${checkoutId}`) {
      return Response.json(checkout);
    }
    if (url.pathname === "/v1/subscriptions/") {
      expect(init?.method).toBe("GET");
      expect(url.searchParams.get("external_customer_id")).toBe(sellerId);
      expect(url.searchParams.get("organization_id")).toBe(organization);
      return Response.json(await listSubscriptions(Number(url.searchParams.get("page") ?? 1)));
    }
    for (const tier of hostedTierIds) {
      for (const cadence of ["month", "year"] as const) {
        const id = products[tier][cadence];
        if (url.pathname === `/v1/products/${id}`) {
          return Response.json({
            id,
            organization_id: organization,
            recurring_interval: cadence,
            recurring_interval_count: 1,
            is_archived: false,
            prices: [
              {
                is_archived: false,
                amount_type: "fixed",
                price_amount: hostedTierPrice(tier, cadence),
                price_currency: "usd",
              },
            ],
          });
        }
      }
    }
    if (url.pathname === `/v1/subscriptions/${subscription.id}`) {
      if (init?.method === "PATCH") {
        if (upgradeFailure === "before") return new Response(null, { status: 503 });
        Object.assign(subscription, {
          product_id: JSON.parse(String(init.body)).product_id,
          modified_at: new Date().toISOString(),
        });
        if (upgradeFailure === "after") return new Response(null, { status: 503 });
        return Response.json(subscription);
      }
      return Response.json(await readSubscription());
    }
    if (url.pathname === "/v1/customer-sessions/") {
      return Response.json({
        customer_portal_url: "https://sandbox.polar.sh/portal/synthetic-session",
        customer: subscription.customer,
      });
    }
    throw new Error(`Unexpected fixture request: ${url.pathname}`);
  });
  return {
    checkoutUrl,
    subscription,
    fetcher,
    writes,
    checkoutStatus: (value: string) => {
      checkoutStatus = value;
    },
    checkoutSubscription: (value: string) => {
      checkoutSubscription = value;
    },
    readSubscription: (read: typeof readSubscription) => {
      readSubscription = read;
    },
    listSubscriptions: (list: typeof listSubscriptions) => {
      listSubscriptions = list;
    },
    upgradeFailure: (value: typeof upgradeFailure) => {
      upgradeFailure = value;
    },
  };
}

async function notify(
  data: unknown,
  type = "subscription.updated",
  key = secret,
  bindings = enabled,
) {
  const body = JSON.stringify({ type, data });
  const timestamp = Math.floor(Date.now() / 1000);
  const id = crypto.randomUUID();
  return dashboard("/webhooks/hosted-polar", {
    host: env.API_ORIGIN,
    body,
    bindings,
    headers: {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": await signStandardWebhook(key, id, timestamp, body),
    },
  });
}

it("keeps signup and checkout closed without the flag, and requires the owner of a trial", async () => {
  const owner = await seller();
  const admin = await seller("admin");
  const support = await seller("support");
  const managed = await seller("owner", null);
  const polar = fixturePolar(owner.sellerId);
  const closed = { ...enabled, SELLER_SIGNUP_ENABLED: "false" };
  expect((await dashboard("/app/sign-up", { body: {}, bindings: closed })).status).toBe(404);
  expect((await owner.billing("checkout", closed)).status).toBe(404);
  expect((await owner.billing("checkout", env)).status).toBe(404);
  expect((await owner.billing("get", closed)).status).toBe(200);
  expect(await (await owner.billing("get", closed)).json()).toEqual({ state: "unavailable" });
  expect((await managed.billing("checkout")).status).toBe(404);
  expect((await admin.billing("checkout")).status).toBe(404);
  expect((await support.billing("checkout")).status).toBe(403);
  expect(
    (await dashboard("/app/ops/hostedBilling.checkout", { body: {}, bindings: enabled })).status,
  ).toBe(401);
  expect(polar.fetcher).not.toHaveBeenCalled();
});

it("reuses one payable checkout under concurrent requests and grants storage only after a linked active subscription", async () => {
  const owner = await seller();
  const other = await seller();
  const polar = fixturePolar(owner.sellerId);
  expect(await (await owner.billing("get")).json()).toEqual({
    state: "subscribe",
    tier: "start",
    trial_ends_at: null,
  });
  const responses = await Promise.all([owner.billing("checkout"), owner.billing("checkout")]);
  expect(responses.map(({ status }) => status)).toContain(200);
  expect(responses.every(({ status }) => status === 200 || status === 409)).toBe(true);
  expect(await (await owner.billing("checkout")).json()).toEqual({ url: polar.checkoutUrl });
  expect(polar.writes).toEqual([
    {
      path: "/v1/checkouts/",
      body: {
        products: [products.start.month, products.start.year],
        external_customer_id: owner.sellerId,
        success_url: `${env.APP_ORIGIN}/settings/usage?billing=return`,
        return_url: `${env.APP_ORIGIN}/settings/usage`,
        allow_trial: false,
        allow_discount_codes: false,
      },
    },
  ]);
  polar.checkoutStatus("succeeded");
  expect((await owner.billing("checkout")).status).toBe(409);
  expect((await notify(polar.subscription, "subscription.active", "wrong-secret")).status).toBe(
    401,
  );
  expect(
    (
      await notify({
        ...polar.subscription,
        customer: { ...polar.subscription.customer, external_id: other.sellerId },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await notify({
        ...polar.subscription,
        customer: { ...polar.subscription.customer, organization_id: crypto.randomUUID() },
      })
    ).status,
  ).toBe(200);
  expect((await notify({ ...polar.subscription, checkout_id: crypto.randomUUID() })).status).toBe(
    200,
  );
  expect((await notify({ ...polar.subscription, product_id: crypto.randomUUID() })).status).toBe(
    200,
  );
  expect(
    (await notify({ ...polar.subscription, status: "incomplete" }, "subscription.created")).status,
  ).toBe(200);
  expect(await owner.plan()).toBeNull();
  expect(await other.plan()).toBeNull();
  expect(await (await owner.call("releases.storageUsage")).json()).toMatchObject({
    tier: "inactive",
    storage_limit_bytes: 0,
  });
  polar.subscription.modified_at = dayAt(1);
  expect((await notify(polar.subscription, "subscription.active")).status).toBe(200);
  expect((await notify(polar.subscription, "subscription.active")).status).toBe(200);
  expect(await owner.plan()).toBe("start");
  expect(await (await owner.call("releases.storageUsage")).json()).toMatchObject({
    tier: "start",
    storage_limit_bytes: 25_000_000_000,
  });
  expect(await (await owner.billing("checkout")).json()).toEqual({
    url: `${env.APP_ORIGIN}/settings/usage`,
  });
  expect(
    await (await owner.billing("portal", { ...enabled, SELLER_SIGNUP_ENABLED: "false" })).json(),
  ).toEqual({
    url: "https://sandbox.polar.sh/portal/synthetic-session",
  });
  expect((await other.billing("portal")).status).toBe(404);

  expect(
    (
      await notify(
        { ...polar.subscription, status: "past_due", modified_at: dayAt(31) },
        "subscription.past_due",
      )
    ).status,
  ).toBe(200);
  expect(await (await owner.billing("get")).json()).toEqual({
    state: "subscribed",
    payment_due: true,
  });
  expect(await owner.plan()).toBe("start");
  expect(
    (await notify({ ...polar.subscription, modified_at: dayAt(32), cancel_at_period_end: true }))
      .status,
  ).toBe(200);
  expect(await (await owner.billing("get")).json()).toEqual({
    state: "subscribed",
    payment_due: false,
  });
  expect(await owner.plan()).toBe("start");
  expect(
    (
      await notify(
        { ...polar.subscription, status: "canceled", modified_at: dayAt(61) },
        "subscription.revoked",
      )
    ).status,
  ).toBe(200);
  expect((await notify(polar.subscription, "subscription.active")).status).toBe(200);
  expect(await owner.plan()).toBeNull();
  expect(await (await owner.call("releases.storageUsage")).json()).toMatchObject({
    tier: "inactive",
  });
});

it("sells a plan during the trial, and gives the rest of the trial back when it is revoked", async () => {
  const owner = await seller("owner", dayAt(10));
  const polar = fixturePolar(owner.sellerId);
  const read = async (name: string) => (await owner.call(name)).json<Record<string, unknown>>();
  const limited = async () => (await read("hostedBilling.trialLimits")).limits !== null;
  const offer = { ...subscribeToStart, trial_ends_at: dayAt(10) };
  expect(await read("hostedBilling.get")).toEqual(offer);

  const tabs = await Promise.all([owner.billing("checkout"), owner.billing("checkout")]);
  expect(tabs.map(({ status }) => status)).toContain(200);
  expect(await (await owner.billing("checkout")).json()).toEqual({ url: polar.checkoutUrl });
  expect(polar.writes).toEqual([
    { path: "/v1/checkouts/", body: expect.objectContaining({ allow_trial: false }) },
  ]);
  const unpaid = async () => {
    expect(await read("hostedBilling.get")).toEqual({ ...checkoutOpen, trial_ends_at: dayAt(10) });
    expect(await read("releases.storageUsage")).toMatchObject({ tier: "trial" });
    expect(await limited()).toBe(true);
  };
  await unpaid();
  await notify({ ...polar.subscription, status: "incomplete" }, "subscription.created");
  await unpaid();

  polar.subscription.modified_at = dayAt(1);
  await notify(polar.subscription, "subscription.active");
  expect(await read("hostedBilling.get")).toEqual({ state: "subscribed", payment_due: false });
  expect(await read("releases.storageUsage")).toMatchObject({ tier: "start" });
  expect(await limited()).toBe(false);
  expect(await (await owner.billing("checkout")).json()).toEqual({
    url: `${env.APP_ORIGIN}/settings/usage`,
  });
  await notify({ ...polar.subscription, modified_at: dayAt(2), cancel_at_period_end: true });
  expect(await owner.plan()).toBe("start");
  expect(polar.writes).toHaveLength(1);

  await notify(
    { ...polar.subscription, modified_at: dayAt(3), status: "canceled" },
    "subscription.revoked",
  );
  expect(await read("hostedBilling.get")).toEqual(offer);
  expect(await read("releases.storageUsage")).toMatchObject({ tier: "trial" });
  expect(await limited()).toBe(true);
  expect((await owner.billing("checkout")).status).toBe(200);
  expect(polar.writes).toHaveLength(2);
});

it("lets a trial seller over the request limit open Plan and usage and pay", async () => {
  const owner = await seller("owner", dayAt(10));
  const polar = fixturePolar(owner.sellerId);
  const used = new Set<string>();
  const limiter = vi.spyOn(env.TRIAL_SELLER_LIMIT, "limit").mockImplementation(async ({ key }) => {
    used.add(key);
    return { success: true };
  });
  expect((await owner.call("brands.list")).status).toBe(200);
  expect(used.size).toBe(1);
  limiter.mockImplementation(async ({ key }) => ({ success: !used.has(key) }));
  expect((await owner.call("brands.list")).status).toBe(429);
  for (const name of ["releases.storageUsage", "hostedBilling.trialLimits", "hostedBilling.get"]) {
    expect((await owner.call(name)).status, name).toBe(200);
  }
  expect(await (await owner.billing("checkout")).json()).toEqual({ url: polar.checkoutUrl });
});

it("takes the payment of a checkout that was opened during the trial and finished after it", async () => {
  const owner = await seller("owner", dayAt(1));
  const polar = fixturePolar(owner.sellerId);
  expect((await owner.billing("checkout")).status).toBe(200);
  vi.setSystemTime(now + 2 * day);
  expect(await (await owner.billing("get")).json()).toEqual(checkoutOpen);
  expect(await (await owner.billing("checkout")).json()).toEqual({ url: polar.checkoutUrl });
  expect((await notify(polar.subscription, "subscription.active")).status).toBe(200);
  expect(await owner.plan()).toBe("start");
  expect(polar.writes).toHaveLength(1);
});

async function createKeys(owner: Awaited<ReturnType<typeof seller>>) {
  const { sellerId } = owner;
  const response = await owner.call("apiKeys.create", { scope: "admin", name: "Synthetic key" });
  expect(response.status).toBe(200);
  const { key } = await response.json<{ key: string }>();
  const { product, plan } = await seedCatalog(
    { sellerId, admin: key, read: "" },
    `-${sellerId.slice(4, 20)}`,
  );
  const customer = newId("cus");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customer,
      sellerId,
      `${customer}@example.test`,
    ),
    env.DB.prepare(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 501)
      INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
      SELECT ? || '_' || i, ?, 'TST-' || i, 'TST-' || i, ?, ?, ?, 'manual' FROM n
    `).bind(newId("lic"), sellerId, product.id, plan.id, customer),
  ]);
}

it("keeps an open checkout offer and recovers a successful payment even without a webhook", async () => {
  const owner = await seller();
  const polar = fixturePolar(owner.sellerId);
  expect((await owner.billing("checkout", enabled, { check_payment: true })).status).toBe(409);
  expect(polar.writes).toEqual([]);
  expect((await owner.billing("checkout")).status).toBe(200);
  await createKeys(owner);
  expect(await (await owner.billing("get")).json()).toEqual(checkoutOpen);
  expect(await (await owner.billing("checkout")).json()).toEqual({ url: polar.checkoutUrl });
  expect(await (await owner.billing("checkout", enabled, { check_payment: true })).json()).toEqual({
    url: `${env.APP_ORIGIN}/settings/usage`,
  });

  polar.checkoutStatus("succeeded");
  polar.checkoutSubscription(polar.subscription.id);
  const matchingCheckout = polar.subscription.checkout_id;
  polar.subscription.checkout_id = crypto.randomUUID();
  polar.listSubscriptions(async () => {
    throw new Error("An explicit subscription ID must use only the direct lookup");
  });
  expect((await owner.billing("checkout", enabled, { check_payment: true })).status).toBe(409);
  expect(await owner.plan()).toBeNull();
  polar.subscription.checkout_id = matchingCheckout;
  const closed = { ...enabled, SELLER_SIGNUP_ENABLED: "false" };
  expect(await (await owner.billing("get", closed)).json()).toEqual(checkoutOpen);
  expect(await (await owner.billing("checkout", closed, { check_payment: true })).json()).toEqual({
    url: `${env.APP_ORIGIN}/settings/usage`,
  });
  expect(await owner.plan()).toBe("start");
  expect(polar.writes).toHaveLength(1);
});

it("recovers a succeeded checkout with no subscription ID or webhook", async () => {
  const owner = await seller();
  const polar = fixturePolar(owner.sellerId);
  expect((await owner.billing("checkout")).status).toBe(200);
  polar.checkoutStatus("succeeded");
  polar.listSubscriptions(async (page) => ({
    items:
      page === 1
        ? [{ ...polar.subscription, id: crypto.randomUUID(), checkout_id: crypto.randomUUID() }]
        : [polar.subscription],
    pagination: { max_page: 2 },
  }));
  const closed = { ...enabled, SELLER_SIGNUP_ENABLED: "false" };
  const checkPayment = () => owner.billing("checkout", closed, { check_payment: true });

  const recovered = await checkPayment();
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toEqual({ url: `${env.APP_ORIGIN}/settings/usage` });
  expect(await owner.plan()).toBe("start");
  expect(await (await owner.call("releases.storageUsage")).json()).toMatchObject({
    tier: "start",
    storage_limit_bytes: 25_000_000_000,
  });
  polar.fetcher.mockClear();
  expect((await checkPayment()).status).toBe(200);
  expect(polar.fetcher).not.toHaveBeenCalled();
  expect((await notify(polar.subscription, "subscription.active")).status).toBe(200);
  expect(await owner.plan()).toBe("start");
  expect(polar.writes).toHaveLength(1);
});

it.each([
  "missing",
  "different checkout",
  "wrong seller",
  "wrong organization",
  "unknown product",
  "wrong interval",
  "trialing",
  "past due",
  "ambiguous across pages",
  "malformed subscription",
  "malformed page",
] as const)("keeps a succeeded checkout recoverable after lookup failure: %s", async (scenario) => {
  const owner = await seller();
  const other = await seller();
  const polar = fixturePolar(owner.sellerId);
  const sub = polar.subscription;
  expect((await owner.billing("checkout")).status).toBe(200);
  polar.checkoutStatus("succeeded");
  const responses = {
    missing: [],
    "different checkout": [{ ...sub, checkout_id: crypto.randomUUID() }],
    "wrong seller": [{ ...sub, customer: { ...sub.customer, external_id: other.sellerId } }],
    "wrong organization": [
      { ...sub, customer: { ...sub.customer, organization_id: crypto.randomUUID() } },
    ],
    "unknown product": [{ ...sub, product_id: crypto.randomUUID() }],
    "wrong interval": [{ ...sub, product_id: products.start.year }],
    trialing: [{ ...sub, status: "trialing" }],
    "past due": [{ ...sub, status: "past_due" }],
    "ambiguous across pages": [sub],
    "malformed subscription": [{ ...sub, id: "invalid" }],
    "malformed page": [sub],
  };
  polar.listSubscriptions(async (page) => ({
    items: page === 2 ? [{ ...sub, id: crypto.randomUUID() }] : responses[scenario],
    pagination: {
      max_page:
        scenario === "malformed page" ? "invalid" : scenario === "ambiguous across pages" ? 2 : 1,
    },
  }));
  const checkPayment = () => owner.billing("checkout", enabled, { check_payment: true });

  const declined = await checkPayment();
  const providerError =
    scenario === "wrong seller" ||
    scenario === "wrong organization" ||
    scenario.startsWith("malformed");
  expect(declined.status).toBe(providerError ? 502 : 409);
  expect(await declined.json()).toMatchObject({
    error: { code: providerError ? "provider_error" : "checkout_pending" },
  });
  expect(await owner.plan()).toBeNull();
  expect(await other.plan()).toBeNull();
  expect(await (await owner.billing("get")).json()).toEqual(checkoutOpen);

  polar.listSubscriptions(async () => ({ items: [sub], pagination: { max_page: 1 } }));
  expect((await checkPayment()).status).toBe(200);
  expect(await owner.plan()).toBe("start");
  expect(polar.writes).toHaveLength(1);
});

it.each([
  { status: "active", lookup: "no match" },
  { status: "canceled", lookup: "stale match" },
  { status: "active", lookup: "timeout" },
] as const)(
  "honors a signed $status webhook during checkout recovery with $lookup",
  async ({ status, lookup }) => {
    const owner = await seller();
    const polar = fixturePolar(owner.sellerId);
    expect((await owner.billing("checkout")).status).toBe(200);
    polar.checkoutStatus("succeeded");
    const sub = polar.subscription;
    polar.listSubscriptions(async () => {
      const webhook = await notify(
        { ...sub, modified_at: dayAt(1), status },
        status === "active" ? "subscription.active" : "subscription.revoked",
      );
      expect(webhook.status).toBe(200);
      if (lookup === "timeout") throw new DOMException("Polar lookup timed out", "TimeoutError");
      return {
        items: lookup === "stale match" ? [sub] : [],
        pagination: { max_page: 1 },
      };
    });

    expect((await owner.billing("checkout", enabled, { check_payment: true })).status).toBe(200);
    expect(await owner.plan()).toBe(status === "active" ? "start" : null);
    expect(await (await owner.billing("get")).json()).toEqual(
      status === "active" ? { state: "subscribed", payment_due: false } : subscribeToStart,
    );
    expect(polar.writes).toHaveLength(1);
  },
);

it.each(["confirmed", "open", "retired"] as const)(
  "checks payment when the direct subscription lookup times out and the checkout is %s",
  async (state) => {
    const owner = await seller();
    const polar = fixturePolar(owner.sellerId);
    const checkPayment = () => owner.billing("checkout", enabled, { check_payment: true });
    expect((await owner.billing("checkout")).status).toBe(200);
    polar.checkoutStatus("succeeded");
    polar.checkoutSubscription(polar.subscription.id);
    polar.readSubscription(async () => {
      if (state === "confirmed") {
        expect((await notify(polar.subscription, "subscription.active")).status).toBe(200);
      }
      if (state === "retired") {
        expect((await notify({ ...polar.subscription, status: "incomplete" })).status).toBe(200);
        polar.checkoutStatus("expired");
        expect((await checkPayment()).status).toBe(200);
      }
      throw new DOMException("Polar lookup timed out", "TimeoutError");
    });

    const result = await checkPayment();
    const subscriptionRequests = polar.fetcher.mock.calls
      .map(([request]) => new URL(String(request)).pathname)
      .filter((path) => path.startsWith("/v1/subscriptions/"));
    expect(subscriptionRequests).toEqual([`/v1/subscriptions/${polar.subscription.id}`]);
    if (state === "confirmed") {
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ url: `${env.APP_ORIGIN}/settings/usage` });
      expect(await (await owner.billing("get")).json()).toEqual({
        state: "subscribed",
        payment_due: false,
      });
      expect(await owner.plan()).toBe("start");
    } else {
      expect(result.status).toBe(502);
      expect(await result.json()).toMatchObject({ error: { code: "provider_error" } });
      expect(await (await owner.billing("get")).json()).toEqual(
        state === "retired" ? subscribeToStart : checkoutOpen,
      );
      expect(await owner.plan()).toBeNull();
    }
    expect(polar.writes).toHaveLength(1);
  },
);

it.each([null, new Date(now - 60_001).toISOString()])(
  "releases an expired checkout with replacement claim %s",
  async (claim) => {
    const owner = await seller();
    const polar = fixturePolar(owner.sellerId);
    expect((await owner.billing("checkout")).status).toBe(200);
    await env.DB.prepare(
      "UPDATE seller_hosted_billing SET checkout_started_at = ? WHERE seller_id = ?",
    )
      .bind(claim, owner.sellerId)
      .run();
    polar.checkoutStatus("expired");
    const closed = { ...enabled, SELLER_SIGNUP_ENABLED: "false" };
    expect(await (await owner.billing("checkout", closed, { check_payment: true })).json()).toEqual(
      {
        url: `${env.APP_ORIGIN}/settings/usage`,
      },
    );
    expect(await (await owner.billing("get")).json()).toEqual(subscribeToStart);
    expect(polar.writes).toHaveLength(1);
  },
);

function tick(days: number, bindings = enabled) {
  const time = now + days * day;
  vi.setSystemTime(time);
  return worker.scheduled(
    createScheduledController({ cron: "0 3 * * *", scheduledTime: time }),
    bindings,
    createExecutionContext(),
  );
}

it.each(["before", "after"] as const)(
  "applies one yearly prorated tier change after 30 days, recovering a failure %s Polar commits",
  async (failure) => {
    const owner = await seller();
    const polar = fixturePolar(owner.sellerId, "year");
    expect((await owner.billing("checkout")).status).toBe(200);
    expect((await notify(polar.subscription, "subscription.active")).status).toBe(200);
    await createKeys(owner);
    vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
    await tick(0);
    await env.DB.prepare(
      "UPDATE emails SET status = 'sent', sent_at = ? WHERE seller_id = ? AND template = 'usage_limit'",
    )
      .bind(dayAt(0), owner.sellerId)
      .run();
    await tick(29);
    expect(polar.writes).toHaveLength(1);
    expect(await owner.plan()).toBe("start");
    polar.upgradeFailure(failure);
    await Promise.all([tick(30), tick(30)]);
    expect(await owner.plan()).toBe(failure === "before" ? "start" : "indie");
    expect(polar.writes.slice(1)).toEqual([
      {
        path: `/v1/subscriptions/${polar.subscription.id}`,
        body: { product_id: products.indie.year, proration_behavior: "prorate" },
      },
    ]);
    polar.upgradeFailure("none");
    await Promise.all([tick(31), tick(31)]);
    expect(await owner.plan()).toBe("indie");
    expect(polar.writes).toHaveLength(failure === "before" ? 3 : 2);
    expect(
      await env.DB.prepare(
        "SELECT count(*) FROM emails WHERE seller_id = ? AND template = 'usage_limit'",
      )
        .bind(owner.sellerId)
        .first<number>("count(*)"),
    ).toBe(1);
  },
);

it("adds seller billing alongside existing trials and operator-managed plans", async () => {
  const db = env.TEST_MIGRATION_DB;
  const index = env.TEST_MIGRATIONS.findIndex(({ name }) =>
    name.endsWith("_seller_hosted_billing.sql"),
  );
  expect(index).toBeGreaterThan(0);
  await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, index));
  const trial = newId("sel");
  const managed = newId("sel");
  await db
    .prepare("INSERT INTO sellers (id, name, trial_ends_at) VALUES (?, 'Trial', ?)")
    .bind(trial, "2030-01-15T03:00:00.000Z")
    .run();
  expect(await hostedBillingReady(db)).toBe(false);
  await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(index, index + 1));
  expect(await hostedBillingReady(db)).toBe(true);
  await db
    .prepare("INSERT INTO sellers (id, name, plan) VALUES (?, 'Provisioned', 'start')")
    .bind(managed)
    .run();
  expect(
    await db.prepare("SELECT plan, trial_ends_at FROM sellers WHERE id = ?").bind(trial).first(),
  ).toEqual({
    plan: null,
    trial_ends_at: "2030-01-15T03:00:00.000Z",
  });
  expect(
    await db.prepare("SELECT plan, trial_ends_at FROM sellers WHERE id = ?").bind(managed).first(),
  ).toEqual({
    plan: "start",
    trial_ends_at: null,
  });
  expect(
    await db.prepare("SELECT count(*) AS count FROM seller_hosted_billing").first("count"),
  ).toBe(0);
});
