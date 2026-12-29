import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { type MailMessage, newId } from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserAudienceParts } from "../../../packages/core/src/auth/browser-sessions";
import { issueSession, signInCodeMs } from "../../../packages/core/src/auth/sessions";
import { open } from "../../../packages/core/src/crypto/secretbox";
import worker from "../src/index";
import { explore } from "./explore";

import { api, clientIp, seedCatalog, seedSeller } from "./helpers";

const site = "https://shop.example.test";
const stagingSite = "https://staging.shop.example.test";
const otherSite = "https://other.example.test";
const productionApi = "https://api.ownkey.dev";
const buyer = "buyer@example.test";
const start = Date.parse("2026-11-20T12:00:00.000Z");
const minute = 60_000;
const day = 24 * 60 * minute;

let world: Awaited<ReturnType<typeof seed>>;
let mail: MailMessage[];

async function seed() {
  const seller = await seedSeller();
  const first = await seedCatalog(seller, "-browser");
  const second = await seedCatalog(seller, "-browser-other");
  const customer = newId("cus");
  const foreignCustomer = newId("cus");
  const licenses = [newId("lic"), newId("lic"), newId("lic")];
  const sites = [newId("act"), newId("act"), newId("act")];
  await env.DB.batch([
    env.DB.prepare("UPDATE brands SET embed_origins = ? WHERE id = ?").bind(
      JSON.stringify([site, stagingSite]),
      first.brand.id,
    ),
    env.DB.prepare("UPDATE brands SET embed_origins = ? WHERE id = ?").bind(
      JSON.stringify([site, otherSite]),
      second.brand.id,
    ),
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customer,
      seller.sellerId,
      buyer,
    ),
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      foreignCustomer,
      seller.sellerId,
      "another-buyer@example.test",
    ),
    ...[first, second, first].map(({ product, plan }, i) =>
      env.DB.prepare(
        `INSERT INTO licenses (id, seller_id, customer_id, key, key_normalized, product_id, plan_id, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'manual')`,
      ).bind(
        licenses[i],
        seller.sellerId,
        i === 2 ? foreignCustomer : customer,
        `SYNTHETIC-${i}`,
        `SYNTHETIC-${i}`,
        product.id,
        plan.id,
      ),
    ),
    ...[first, second, first].map(({ product }, i) =>
      env.DB.prepare(
        `INSERT INTO activations (id, seller_id, license_id, product_id, site_url, site_url_normalized,
          instance_id, kind, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'production', ?, ?)`,
      ).bind(
        sites[i],
        seller.sellerId,
        licenses[i],
        product.id,
        site,
        "shop.example.test",
        `inst_browser_${i}`,
        new Date(start).toISOString(),
        new Date(start).toISOString(),
      ),
    ),
  ]);
  return { seller, first, second, customer, licenses, sites };
}

beforeEach(async () => {
  world = await seed();
  mail = [];
  vi.spyOn(env.EMAIL_QUEUE, "send").mockImplementation(async (message) => {
    mail.push(message as MailMessage);
    return undefined as never;
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type RequestOptions = {
  brand?: string;
  site?: string;
  apiOrigin?: string;
  headers?: Record<string, string>;
  method?: string;
  search?: string;
  signIn?: boolean;
};
async function gateway(body: unknown, options: RequestOptions = {}) {
  const {
    brand = world.first.brand.id,
    site: peer = site,
    apiOrigin = env.API_ORIGIN,
    headers,
    method = "POST",
    search = "",
    signIn = false,
  } = options;
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(
      `${apiOrigin}/app/account/${brand}/browser-session${signIn ? "/sign-in-links" : ""}${search}`,
      {
        method,
        headers: {
          Origin: peer,
          "Content-Type": "application/json",
          "CF-Connecting-IP": clientIp(),
          ...headers,
        },
        ...(method === "POST"
          ? { body: typeof body === "string" ? body : JSON.stringify(body) }
          : {}),
      },
    ),
    { ...env, API_ORIGIN: apiOrigin },
    execution,
  );
  await waitOnExecutionContext(execution);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  return response;
}

function operation(
  operation: string,
  input: object = {},
  cookie?: string,
  options: RequestOptions = {},
) {
  return gateway(
    { operation, input },
    {
      ...options,
      headers: { ...(cookie === undefined ? {} : { Cookie: cookie }), ...options.headers },
    },
  );
}

async function code(options: RequestOptions = {}) {
  const result = await gateway(
    {
      email: buyer,
      return_url: `${options.site ?? site}/account/`,
    },
    { ...options, signIn: true },
  );
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ sent: true });
  const message = mail.at(-1);
  if (!message || !("emailId" in message) || !message.sealedLink) {
    throw new Error("Expected a synthetic sign-in email");
  }
  const link = new URL(
    await open(env.CREDENTIALS_KEY, message.sealedLink, `email:${message.emailId}:link`),
  );
  expect(link.origin).toBe(options.site ?? site);
  const code = new URLSearchParams(link.hash.slice(1)).get("ownkey_code");
  if (code === null) throw new Error("Expected a synthetic sign-in code");
  return code;
}

async function cookieOf(response: Response) {
  expect(response.status).toBe(200);
  const body = (await response.json()) as { ok: boolean; session_id: string };
  expect(body).toEqual({
    ok: true,
    session_id: expect.stringMatching(/^ses_[0-9a-hjkmnp-tv-z]{20}$/),
  });
  const cookie = response.headers.get("set-cookie");
  expect(
    /^__Host-ownkey-buyer=okb_[0-9a-hjkmnp-tv-z]{32}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000$/.test(
      cookie ?? "",
    ),
  ).toBe(true);
  return { cookie: cookie!.split(";")[0]!, sessionId: body.session_id };
}

const login = async () =>
  cookieOf(await operation("browserSession.exchange", { code: await code() }));

async function currentTimes() {
  return env.DB.prepare(
    "SELECT expires_at, used_at, updated_at FROM sessions WHERE seller_id = ? AND kind = 'browser_customer' AND used_at IS NULL",
  )
    .bind(world.seller.sellerId)
    .first<{ expires_at: string; used_at: string | null; updated_at: string }>();
}

it("enforces a strict, cookie-only, non-cacheable gateway on the API host", async () => {
  const noSession = await operation("browserSession.status");
  expect(noSession.status).toBe(401);
  expect(await noSession.json()).toMatchObject({ error: { code: "invalid_session" } });
  expect(noSession.headers.has("set-cookie")).toBe(false);

  const invalid = [
    [gateway(""), 400],
    [gateway({ operation: "browserSession.status", input: {}, extra: 1 }), 400],
    [gateway({ operation: "browserSession.status", input: [] }), 400],
    [gateway({ operation: "browserSession.status", input: { brand: world.second.brand.id } }), 400],
    [operation("account.downloadLink", { license: 2 }), 400],
    [operation("account.downloadLink", { license: "x".repeat(81) }), 400],
    [operation("account.requestSignIn", { email: buyer }), 404],
    [gateway({ email: buyer }, { signIn: true }), 400],
    [gateway({ email: buyer, return_url: `${otherSite}/account/` }, { signIn: true }), 403],
    [operation("account.createSession"), 404],
    [operation("browserSession.status", {}, undefined, { search: "?x=1" }), 400],
    [operation("browserSession.status", {}, undefined, { site: "" }), 403],
    [operation("browserSession.status", {}, undefined, { site: "null" }), 403],
    [operation("browserSession.status", {}, undefined, { site: `${site}/` }), 403],
    [operation("browserSession.status", {}, undefined, { site: otherSite }), 403],
    [
      operation("browserSession.status", {}, undefined, {
        headers: { "Content-Type": "text/plain" },
      }),
      400,
    ],
    [
      operation("browserSession.status", {}, undefined, {
        headers: { Authorization: "Bearer synthetic" },
      }),
      400,
    ],
    [operation("browserSession.status", {}, "__Host-ownkey-buyer=a; __Host-ownkey-buyer=b"), 400],
    [operation("browserSession.status", {}, undefined, { method: "OPTIONS" }), 404],
    [gateway("x".repeat(4097)), 413],
  ] as const;
  for (const [response, status] of invalid) {
    const result = await response;
    expect(result.status).toBe(status);
    expect(result.headers.has("set-cookie")).toBe(false);
  }
  expect(mail).toEqual([]);
});

it("returns receipts only for the buyer and brand bound to the storefront session", async () => {
  const url = "https://example.test/signed-receipt";
  const catalogs = [world.first, world.second, world.first];
  const sellerId = world.seller.sellerId;
  const payments = catalogs.map(() => newId("pay"));
  const connections = catalogs.map(() => newId("con"));
  for (const [i, catalog] of catalogs.entries()) {
    await env.DB.prepare(
      `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
       VALUES (?, ?, ?, 'lemonsqueezy', 'sandbox', 'fixture')`,
    )
      .bind(connections[i], sellerId, catalog.brand.id)
      .run();
    await env.DB.prepare(
      `INSERT INTO payments (id, seller_id, license_id, customer_id, connection_id,
        external_payment_id, kind, amount, currency, paid_at, receipt_url)
       SELECT ?, seller_id, id, customer_id, ?, ?, 'new', 1000, 'USD', ?, ?
       FROM licenses WHERE id = ?`,
    )
      .bind(
        payments[i],
        connections[i],
        String(i),
        new Date(start).toISOString(),
        url,
        world.licenses[i],
      )
      .run();
  }

  const { cookie } = await cookieOf(
    await operation("browserSession.exchange", { code: await code() }),
  );
  const own = await operation("account.receiptLink", { payment: payments[0] }, cookie);
  expect(own.status).toBe(200);
  expect(own.headers.get("cache-control")).toBe("no-store");
  expect(await own.json()).toEqual({ url });
  for (const payment of payments.slice(1)) {
    expect((await operation("account.receiptLink", { payment }, cookie)).status).toBe(404);
  }
});

it("lets a cached storefront bridge opt in using the existing account operation name", async () => {
  const { cookie } = await login();
  expect(
    (
      await api(world.seller.admin, "PATCH", `/v1/products/${world.first.product.id}`, {
        key_visible: false,
      })
    ).status,
  ).toBe(200);
  const old = await operation("account.get", {}, cookie);
  expect(old.status).toBe(200);
  expect((await old.json<{ licenses: { key: string }[] }>()).licenses[0]?.key).toBe("SYNTHETIC-0");
  const buyer = await operation("account.get", { buyer_view: true }, cookie);
  expect(buyer.status).toBe(200);
  const payload = await buyer.json<{ licenses: object[] }>();
  expect(payload.licenses).toEqual([
    expect.objectContaining({
      id: world.licenses[0],
      key_visible: false,
      sites: [expect.anything()],
    }),
  ]);
  expect(payload.licenses[0]).not.toHaveProperty("key");
  expect(
    (await operation("account.get", { buyer_view: true, brand: world.second.brand.id }, cookie))
      .status,
  ).toBe(400);
});

it("reuses the bundle key when any granted product shows keys", async () => {
  const { cookie } = await login();
  const { seller, first, second } = world;
  const hide = (id: string) =>
    api(seller.admin, "PATCH", `/v1/products/${id}`, { key_visible: false });
  expect((await hide(first.product.id)).status).toBe(200);
  await env.DB.prepare("UPDATE plans SET kind = 'bundle' WHERE id = ?").bind(first.plan.id).run();
  expect(
    (
      await api(seller.admin, "PUT", `/v1/plans/${first.plan.id}/grants`, {
        products: [second.product.id],
      })
    ).status,
  ).toBe(200);
  const account = async () =>
    (
      await (
        await operation("account.get", { buyer_view: true }, cookie)
      ).json<{ licenses: unknown[] }>()
    ).licenses[0];
  expect(await account()).toMatchObject({ key: "SYNTHETIC-0", key_visible: true });
  expect((await hide(second.product.id)).status).toBe(200);
  const hidden = await account();
  expect(hidden).toMatchObject({ id: world.licenses[0], key_visible: false });
  expect(hidden).not.toHaveProperty("key");
});

it("consumes a one-hour storefront code once and binds it to storefront, brand and environment", async () => {
  const token = await code();
  expect((await api(null, "POST", "/v1/account/sessions", { code: token })).status).toBe(401);
  for (const options of [
    { site: stagingSite },
    { brand: world.second.brand.id },
    { apiOrigin: productionApi },
  ]) {
    expect(
      (await operation("browserSession.exchange", { code: token }, undefined, options)).status,
    ).toBe(401);
  }

  vi.setSystemTime(start + 60 * minute - 1);
  const requests = await Promise.all([
    operation("browserSession.exchange", { code: token }),
    operation("browserSession.exchange", { code: token }),
  ]);
  expect(requests.map((response) => response.status).sort()).toEqual([200, 401]);
  const { cookie } = await cookieOf(requests.find((response) => response.ok)!);
  const valid = await operation("account.get", {}, cookie);
  expect(valid.status).toBe(200);
  expect(await valid.json()).toMatchObject({
    customer: { email: buyer },
    licenses: [{ id: world.licenses[0] }],
  });
  const bearer = cookie.split("=")[1]!;
  expect((await api(bearer, "GET", `/v1/account?brand=${world.first.brand.id}`)).status).toBe(401);
  expect(
    (
      await api(null, "GET", `/v1/account?brand=${world.first.brand.id}`, undefined, {
        Cookie: cookie,
      })
    ).status,
  ).toBe(401);
  const stored = await env.DB.prepare(
    "SELECT hash FROM sessions WHERE seller_id = ? AND kind = 'browser_customer'",
  )
    .bind(world.seller.sellerId)
    .all<{ hash: string }>();
  expect(stored.results.length).toBe(1);
  expect(stored.results.every(({ hash }) => /^[a-f0-9]{64}$/.test(hash) && hash !== bearer)).toBe(
    true,
  );
  for (const options of [
    { site: stagingSite },
    { brand: world.second.brand.id, site: otherSite },
    { brand: world.second.brand.id },
    { apiOrigin: productionApi },
  ]) {
    const result = await operation("browserSession.status", {}, cookie, options);
    expect(result.status).toBe(401);
    expect(result.headers.has("set-cookie")).toBe(false);
  }

  const expired = await code();
  vi.setSystemTime(Date.now() + 60 * minute);
  expect((await operation("browserSession.exchange", { code: expired })).status).toBe(401);
});

it("rule-17: only challenges repeats for the same address and role, before any storefront lookup", async () => {
  const bindings = { ...env, TURNSTILE_SITE_KEY: "public-test", TURNSTILE_SECRET: "synthetic" };
  const ip = clientIp();
  const brand = world.first.brand.id;
  const counts = new Map<string, number>();
  vi.spyOn(env.SIGN_IN_REPEAT_LIMIT, "limit").mockImplementation(async ({ key }) => {
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return { success: count <= 2 };
  });
  const verify = vi.spyOn(globalThis, "fetch");
  const post = async (path: string, email: string, token?: string, browser = true) => {
    const storefront = path.includes("browser-session");
    const seller = path === "/app/sign-in";
    const origin = seller ? env.APP_ORIGIN : env.API_ORIGIN;
    const execution = createExecutionContext();
    const response = await worker.fetch(
      new Request(origin + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": ip,
          ...(browser ? { Origin: origin } : {}),
          ...(token ? { "X-Ownkey-Turnstile": token } : {}),
        },
        body: JSON.stringify(
          seller
            ? { email }
            : storefront
              ? { email, return_url: `${site}/account/` }
              : { brand, email },
        ),
      }),
      bindings,
      execution,
    );
    await waitOnExecutionContext(execution);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return { status: response.status, body: await response.json() };
  };
  const hosted = "/v1/account/sign-in-links";
  const storefront = `/app/account/${brand}/browser-session/sign-in-links`;
  const dashboard = "/app/sign-in";
  const sent = { status: 200, body: { sent: true } };
  const required = { status: 403, body: { error: { code: "verification_required" } } };
  expect(await post(hosted, buyer.toUpperCase(), undefined, false)).toEqual(sent);
  expect(await post(storefront, buyer)).toEqual(sent);
  expect(await post(hosted, "unknown@example.test")).toEqual(sent);
  expect(await post(hosted, "unknown@example.test")).toEqual(sent);
  expect(await post(dashboard, buyer)).toEqual(sent);
  expect(await post(dashboard, buyer.toUpperCase())).toEqual(sent);
  const db = vi.spyOn(env.DB, "prepare");
  expect(await post(hosted, buyer)).toMatchObject(required);
  expect(await post(storefront, buyer)).toMatchObject(required);
  expect(await post(hosted, "unknown@example.test")).toMatchObject(required);
  expect(await post(dashboard, buyer)).toMatchObject(required);
  expect((await post(hosted, buyer, undefined, false)).status).toBe(429);
  vi.spyOn(env.PUBLIC_IP_LIMIT, "limit").mockResolvedValueOnce({ success: false });
  expect((await post(storefront, buyer, "proof")).status).toBe(429);
  expect(db).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  for (const path of [dashboard, hosted, storefront]) {
    const seller = path === dashboard;
    verify.mockResolvedValueOnce(
      Response.json({
        success: true,
        hostname: new URL(seller ? env.APP_ORIGIN : env.API_ORIGIN).hostname,
        action: seller ? "seller_signin" : "buyer_signin",
      }),
    );
    expect(await post(path, buyer, "proof")).toEqual(sent);
  }
  expect(await post(hosted, "another-buyer@example.test")).toEqual(sent);
});

it("rule-17: MCP uses the buyer repeat limit without asking a server to solve a challenge", async () => {
  const bindings = { ...env, TURNSTILE_SITE_KEY: "public-test" };
  const request = async () => {
    const execution = createExecutionContext();
    const response = await worker.fetch(
      new Request(`${env.API_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${world.seller.admin}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "account_requestSignIn",
            arguments: { brand: world.first.brand.id, email: buyer },
          },
        }),
      }),
      bindings,
      execution,
    );
    await waitOnExecutionContext(execution);
    const { result } = await response.json<{ result: { content: [{ text: string }] } }>();
    return JSON.parse(result.content[0].text);
  };
  vi.spyOn(env.SIGN_IN_REPEAT_LIMIT, "limit")
    .mockResolvedValueOnce({ success: true })
    .mockResolvedValue({ success: false });
  expect(await request()).toEqual({ sent: true });
  expect(await request()).toMatchObject({ error: { code: "rate_limited" } });
  expect(mail).toHaveLength(1);
});

it("keeps direct sign-in request limits separate from the cookie exchange", async () => {
  const token = await code();
  vi.spyOn(env.PUBLIC_IP_LIMIT, "limit").mockResolvedValue({ success: false });
  expect(
    (await gateway({ email: buyer, return_url: `${site}/account/` }, { signIn: true })).status,
  ).toBe(429);
  const guessed = await operation("browserSession.exchange", { code: `okc_${"0".repeat(32)}` });
  expect(guessed.status).toBe(429);
  expect(await guessed.json()).toMatchObject({ error: { code: "exchange_limited" } });
  expect(guessed.headers.has("set-cookie")).toBe(false);
  await cookieOf(await operation("browserSession.exchange", { code: token }));
  expect(mail).toHaveLength(1);
});

it("restricts browser account actions to the cookie customer and brand", async () => {
  const { cookie } = await login();
  for (const license of world.licenses.slice(1)) {
    for (const name of [
      "account.downloadLink",
      "account.releases",
      "account.renew",
      "account.manageSubscription",
    ]) {
      expect((await operation(name, { license }, cookie)).status).toBe(404);
    }
  }
  for (const siteId of world.sites.slice(1)) {
    expect((await operation("account.deactivateSite", { activation: siteId }, cookie)).status).toBe(
      404,
    );
  }
  const devices = world.sites.map(() => newId("act"));
  await env.DB.batch(
    devices.map((device, index) =>
      env.DB.prepare(`INSERT INTO activations (id, seller_id, license_id, product_id, site_url,
      site_url_normalized, instance_id, kind, first_seen_at, last_seen_at)
      SELECT ?, seller_id, license_id, product_id, '', ?, ?, 'machine', first_seen_at, last_seen_at
      FROM activations WHERE id = ?`).bind(device, device, device, world.sites[index]),
    ),
  );
  const releaseList = await operation("account.releases", { license: world.licenses[0] }, cookie);
  expect(releaseList.status).toBe(200);
  expect(await releaseList.json()).toEqual({ releases: [] });
  for (const activation of devices.slice(1)) {
    expect((await operation("account.deactivateDevice", { activation }, cookie)).status).toBe(404);
  }
  const resetDevice = await operation(
    "account.deactivateDevice",
    { activation: devices[0] },
    cookie,
  );
  expect(resetDevice.status).toBe(200);
  expect(await resetDevice.json()).toEqual({ deactivated: true });
  const removed = await operation("account.deactivateSite", { activation: world.sites[0] }, cookie);
  expect(removed.status).toBe(200);
  const listed = await operation("account.get", {}, cookie);
  expect(await listed.json()).toMatchObject({ licenses: [{ id: world.licenses[0], sites: [] }] });
});

it("renews at the deadline minus one millisecond, never moves backward, and refuses at equality", async () => {
  const { cookie, sessionId } = await login();
  const renewedAt = start + 30 * day - 1;
  vi.setSystemTime(renewedAt);
  expect((await cookieOf(await operation("browserSession.status", {}, cookie))).sessionId).toBe(
    sessionId,
  );
  const extended = await currentTimes();
  expect(extended).toEqual({
    expires_at: new Date(renewedAt + 30 * day).toISOString(),
    updated_at: new Date(renewedAt).toISOString(),
    used_at: null,
  });
  vi.setSystemTime(start + day);
  expect((await operation("browserSession.status", {}, cookie)).status).toBe(200);
  expect(await currentTimes()).toEqual(extended);
  vi.setSystemTime(renewedAt + 30 * day);
  const expired = await operation("account.get", {}, cookie);
  expect(expired.status).toBe(401);
  expect(expired.headers.has("set-cookie")).toBe(false);
  expect(await currentTimes()).toEqual(extended);
});

it("revokes a previous session on reexchange and logout prevents a later read or write", async () => {
  const first = await login();
  const { cookie, sessionId } = await cookieOf(
    await operation("browserSession.exchange", { code: await code() }, first.cookie),
  );
  expect((await operation("browserSession.status", {}, first.cookie)).status).toBe(401);

  const stale = await operation("browserSession.logout", { session_id: first.sessionId }, cookie);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: "session_changed" } });
  expect(stale.headers.has("set-cookie")).toBe(false);

  const logout = { session_id: sessionId };
  const denied = await operation("browserSession.logout", logout, cookie, { site: otherSite });
  expect(denied.status).toBe(403);
  expect((await operation("browserSession.status", {}, cookie)).status).toBe(200);
  for (const presented of [cookie, cookie, undefined]) {
    const loggedOut = await operation("browserSession.logout", logout, presented);
    expect(loggedOut.status).toBe(200);
    expect(await loggedOut.json()).toEqual({ ok: true });
    expect(loggedOut.headers.get("set-cookie")).toBe(
      "__Host-ownkey-buyer=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0",
    );
  }
  expect((await operation("account.get", {}, cookie)).status).toBe(401);
  expect(
    (await operation("account.deactivateSite", { activation: world.sites[0] }, cookie)).status,
  ).toBe(401);
  expect(await currentTimes()).toBeNull();
});

it("model: authenticated activity and logout preserve the idle deadline and storefront boundary", async () => {
  const verdict = await explore(async () => {
    await env.DB.prepare("DELETE FROM sessions WHERE seller_id = ?")
      .bind(world.seller.sellerId)
      .run();
    vi.setSystemTime(start);
    const { token } = await issueSession(
      env.DB,
      "signin_code",
      world.seller.sellerId,
      world.customer,
      signInCodeMs,
      new Date(start),
      browserAudienceParts({
        sellerId: world.seller.sellerId,
        brandId: world.first.brand.id,
        origin: site,
        apiOrigin: env.API_ORIGIN,
      }),
    );
    const { cookie, sessionId } = await cookieOf(
      await operation("browserSession.exchange", { code: token }),
    );
    let now = start;
    let expiry = start + 30 * day;
    let update = start;
    let revoked = false;
    let wrongStatus = false;
    let wrongTimes = false;

    async function touch(peer = site) {
      vi.setSystemTime(now);
      const response = await operation("browserSession.status", {}, cookie, { site: peer });
      const allowed = peer === site && !revoked && now < expiry;
      wrongStatus ||= response.status !== (allowed ? 200 : 401);
      if (allowed) {
        expiry = Math.max(expiry, now + 30 * day);
        update = Math.max(update, now);
      }
      const times = await currentTimes();
      wrongTimes ||= revoked
        ? times !== null
        : times?.expires_at !== new Date(expiry).toISOString() ||
          times?.updated_at !== new Date(update).toISOString();
    }

    return {
      steps: {
        "tab reads": () => touch(),
        "another storefront reads": () => touch(stagingSite),
        "clock advances to the deadline": () => {
          now = expiry;
        },
        "clock advances to just before the deadline": () => {
          now = Math.max(now, expiry - 1);
        },
        "an older request reaches the Worker": async () => {
          const present = now;
          now = start;
          await touch();
          now = present;
        },
        "another tab signs out": async () => {
          vi.setSystemTime(now);
          const response = await operation(
            "browserSession.logout",
            { session_id: sessionId },
            cookie,
          );
          wrongStatus ||= response.status !== 200;
          revoked = true;
          wrongTimes ||= (await currentTimes()) !== null;
        },
      },
      checks: {
        "only an active cookie for the issuing storefront can read": () => !wrongStatus,
        "authenticated activity only extends the deadline and never revives a session": () =>
          !wrongTimes,
      },
      fingerprint: () => JSON.stringify([now, expiry, update, revoked]),
    };
  }, 4);
  if (!verdict.ok) throw new Error(`${verdict.path.join(" → ")}: ${verdict.broke}`);
  expect(verdict.paths).toBeGreaterThan(50);
});
