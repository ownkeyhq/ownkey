import { createExecutionContext, createMessageBatch, env, SELF } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, clientIp, type Json, origin, seedCatalog, seedSeller } from "./helpers";
import {
  brandSite,
  deliverPolar,
  event,
  fakeProviders,
  licenseOfOrder,
  order,
  type PolarWorld,
  seedPolarWorld,
  sharedEmailFrom,
  subscription,
} from "./polar";

const app = "https://app-staging.ownkey.dev";
let world: PolarWorld;
let license: Json;
let other: Json;
const buyer = "reader@example.com";
const queued: Json[] = [];

beforeAll(async () => {
  world = await seedPolarWorld();
  fakeProviders();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "send").mockImplementation((async (body: unknown) => {
    queued.push(body);
  }) as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  await deliverPolar(
    world.connection,
    event(
      "order.paid",
      order("ord_acc1", {
        subscription: subscription("sub_acc1", {}),
        email: buyer,
        customerId: "pcus_a",
      }),
    ),
  );
  await deliverPolar(
    world.connection,
    event(
      "order.paid",
      order("ord_acc2", { email: "someone-else@example.com", customerId: "pcus_b" }),
    ),
  );
  license = await licenseOfOrder(world.seller.sellerId, "ord_acc1");
  other = await licenseOfOrder(world.seller.sellerId, "ord_acc2");
  for (const [l, site] of [
    [license, "https://buyer-site.example"],
    [other, "https://other-site.example"],
  ] as const) {
    await env.DB.prepare(
      "INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url, site_url_normalized, kind, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'production', '2026-11-18T00:00:00Z', '2026-11-18T00:00:00Z')",
    )
      .bind(
        `act_${l.id.slice(4)}`,
        world.seller.sellerId,
        l.id,
        world.product.id,
        `inst_${l.id.slice(4)}`,
        site,
        site.replace("https://", ""),
      )
      .run();
  }
});
afterAll(() => vi.restoreAllMocks());

async function post(path: string, body: Json, headers: Record<string, string> = {}, host = origin) {
  const res = await SELF.fetch(`${host}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": clientIp(), ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Json = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed, headers: res.headers };
}

// Each link a test asks for starts a fresh 15-minute window for its address.
async function forgetLinks(email: string) {
  await env.DB.prepare("DELETE FROM emails WHERE template = 'login_link' AND \"to\" = ?")
    .bind(email)
    .run();
}

async function linkFor(
  email: string,
  returnUrl?: string,
  brand = world.brand.slug,
): Promise<string> {
  await forgetLinks(email);
  const before = queued.length;
  const res = await post("/v1/account/sign-in-links", {
    brand,
    email,
    ...(returnUrl ? { return_url: returnUrl } : {}),
  });
  expect(res).toMatchObject({ status: 200, body: { sent: true } });
  await vi.waitFor(() => expect(queued.length).toBe(before + 1));
  return (await deliveredLink(queued[before])).href;
}

async function deliveredMail(message: Json) {
  const send = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "x" });
  const batch = createMessageBatch("ownkey-email-staging", [
    { id: "m", timestamp: new Date(), attempts: 1, body: message },
  ]);
  try {
    await worker.queue(batch, { ...env, EMAIL_FROM: sharedEmailFrom }, createExecutionContext());
    const mail = send.mock.calls[0]?.[0];
    if (!mail || !("text" in mail)) throw new Error("no mail delivered");
    return mail;
  } finally {
    send.mockRestore();
  }
}

async function deliveredLink(message: Json): Promise<URL> {
  const { text } = await deliveredMail(message);
  const link = /https:\/\/\S+/.exec(text ?? "")?.[0];
  if (!link) throw new Error("no link in the email");
  return new URL(link);
}

const codeOf = (link: string) => new URL(link).hash.replace("#ownkey_code=", "");

async function signIn(): Promise<string> {
  const res = await post("/v1/account/sessions", { code: codeOf(await linkFor(buyer)) });
  expect(res.status).toBe(200);
  return res.body.token;
}

describe("rule-17: a sign-in link", () => {
  it("sends a customer login link from the shared mailbox with the seller's reply address", async () => {
    await forgetLinks(buyer);
    const before = queued.length;
    expect(
      await post("/v1/account/sign-in-links", { brand: world.brand.slug, email: buyer }),
    ).toMatchObject({ status: 200, body: { sent: true } });
    await vi.waitFor(() => expect(queued.length).toBe(before + 1));
    expect(await deliveredMail(queued[before])).toMatchObject({
      from: { email: sharedEmailFrom, name: "Lazy Blocks" },
      replyTo: "support@lazyblocks.example",
      to: buyer,
      subject: "Sign in to Lazy Blocks",
    });
  });

  it("answers the same whether the email exists or not", async () => {
    const known = await post("/v1/account/sign-in-links", {
      brand: world.brand.slug,
      email: buyer,
    });
    const unknown = await post("/v1/account/sign-in-links", {
      brand: world.brand.slug,
      email: "nobody@example.com",
    });
    const noBrand = await post("/v1/account/sign-in-links", {
      brand: "no-such-brand",
      email: buyer,
    });
    expect(unknown).toEqual({ ...known, headers: unknown.headers });
    expect(noBrand.body).toEqual(known.body);
    expect(noBrand.status).toBe(known.status);
  });

  it("carries its code in the URL fragment and stores only its hash, for 15 minutes", async () => {
    const link = await linkFor(buyer);
    const url = new URL(link);
    expect(`${url.origin}${url.pathname}`).toBe(`${origin}/account/${world.brand.slug}`);
    expect(url.search).toBe("");
    const code = codeOf(link);
    expect(code).toMatch(/^okc_[0-9a-z]{32}$/);
    const [row] = (
      await env.DB.prepare(
        "SELECT hash, created_at, expires_at FROM sessions WHERE kind = 'signin_code' ORDER BY created_at DESC LIMIT 1",
      ).all<Json>()
    ).results;
    expect(row.hash).not.toContain(code);
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(15 * 60 * 1000);
    const stored = JSON.stringify((await env.DB.prepare("SELECT * FROM emails").all()).results);
    expect(stored).not.toContain(code);
  });

  it("works once, also when two exchanges race", async () => {
    const code = codeOf(await linkFor(buyer));
    const [a, b] = await Promise.all([
      post("/v1/account/sessions", { code }),
      post("/v1/account/sessions", { code }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 401]);
    expect((await post("/v1/account/sessions", { code })).body.error.code).toBe("invalid_code");
  });

  it("stops working after 15 minutes", async () => {
    const code = codeOf(await linkFor(buyer));
    await env.DB.prepare(
      "UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE kind = 'signin_code' AND used_at IS NULL",
    ).run();
    expect((await post("/v1/account/sessions", { code })).status).toBe(401);
  });

  it("returns to a page on an embed origin, and to the hosted page for any other", async () => {
    const inline = new URL(await linkFor(buyer, `${brandSite}/account?tab=keys#old`));
    expect(`${inline.origin}${inline.pathname}${inline.search}`).toBe(
      `${brandSite}/account?tab=keys`,
    );
    for (const evil of [
      "https://evil.example/account",
      "http://lazyblocks.example/account",
      "javascript:alert(1)",
    ]) {
      const hosted = new URL(await linkFor(buyer, evil));
      expect(hosted.origin).toBe(origin);
    }
  });
});

describe("rule-15: embed tokens and the account iframe", () => {
  it("issues an embed token for one customer, for one hour, only to an admin secret key", async () => {
    const res = await api(
      world.seller.admin,
      "POST",
      `/v1/customers/${license.customer_id}/sessions`,
    );
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^oke_[0-9a-z]{32}$/);
    expect(Date.parse(res.body.expires_at) - Date.now()).toBeGreaterThan(59 * 60 * 1000);
    expect(Date.parse(res.body.expires_at) - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);
    expect(
      (await api(world.seller.read, "POST", `/v1/customers/${license.customer_id}/sessions`))
        .status,
    ).toBe(403);
    const account = await api(res.body.token, "GET", `/v1/account?brand=${world.brand.slug}`);
    expect(account.status).toBe(200);
    expect(account.body.licenses.map((l: Json) => l.id)).toEqual([license.id]);
    await env.DB.prepare(
      "UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE kind = 'embed'",
    ).run();
    expect((await api(res.body.token, "GET", `/v1/account?brand=${world.brand.slug}`)).status).toBe(
      401,
    );
  });

  it("never lets a session act on another customer's license or site", async () => {
    const token = await signIn();
    expect(
      (await api(token, "POST", `/v1/account/licenses/${other.id}/download-link`)).status,
    ).toBe(404);
    expect((await api(token, "POST", `/v1/account/licenses/${other.id}/renew`)).status).toBe(404);
    expect(
      (await api(token, "POST", `/v1/account/activations/act_${other.id.slice(4)}/deactivate`))
        .status,
    ).toBe(404);
    expect((await api(token, "GET", "/v1/brands")).status).toBe(401);
    expect(
      (await api(world.seller.admin, "GET", `/v1/account?brand=${world.brand.slug}`)).status,
    ).toBe(401);
  });

  it("serves the account page only to the brand's embed origins (frame-ancestors) and with no secret", async () => {
    const res = await SELF.fetch(`${origin}/account/${world.brand.slug}`);
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain(`frame-ancestors ${brandSite}`);
    expect(csp).toContain("script-src 'self'");
    const html = await res.text();
    const config = JSON.parse(
      /<script id="ownkey-config" type="application\/json">(.*?)<\/script>/.exec(html)?.[1] ??
        "null",
    );
    expect(config).toEqual({
      brand: {
        id: world.brand.id,
        slug: world.brand.slug,
        name: "Lazy Blocks",
        logo_url: null,
        colors: {},
      },
      embed_origins: [brandSite],
      api_origin: origin,
    });
    await api(world.seller.admin, "PATCH", `/v1/brands/${world.brand.id}`, { embed_origins: [] });
    const none = await SELF.fetch(`${origin}/account/${world.brand.slug}`);
    expect(none.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    await api(world.seller.admin, "PATCH", `/v1/brands/${world.brand.id}`, {
      embed_origins: [brandSite],
    });
    expect((await SELF.fetch(`${origin}/account/no-such-brand`)).status).toBe(404);
    expect((await SELF.fetch(`${app}/account/${world.brand.slug}`)).status).toBe(404);
  });
});

describe("the customer account", () => {
  it("shows the customer's keys and sites, and deactivates a site", async () => {
    const token = await signIn();
    const res = await api(token, "GET", `/v1/account?brand=${world.brand.slug}`);
    expect(res.body.customer.email).toBe(buyer);
    expect(res.body.licenses).toEqual([
      expect.objectContaining({
        id: license.id,
        key: license.key,
        status: "valid",
        product: { id: world.product.id, name: "Lazy Blocks Pro" },
        renewable: false,
        renew_blocked_by: "subscription_active",
        subscription: expect.objectContaining({ status: "active", manageable: true }),
        sites: [
          expect.objectContaining({ site_url: "https://buyer-site.example", kind: "production" }),
        ],
      }),
    ]);
    const site = res.body.licenses[0].sites[0].id;
    expect((await api(token, "POST", `/v1/account/activations/${site}/deactivate`)).body).toEqual({
      deactivated: true,
    });
    expect(
      (await api(token, "GET", `/v1/account?brand=${world.brand.slug}`)).body.licenses[0].sites,
    ).toEqual([]);
  });

  it("gives a portal link for a Polar subscription and refuses Renew while it charges", async () => {
    const token = await signIn();
    const manage = await api(token, "POST", `/v1/account/licenses/${license.id}/manage`);
    expect(manage.body).toEqual({ url: "https://sandbox.polar.sh/portal/session_1" });
    const renew = await api(token, "POST", `/v1/account/licenses/${license.id}/renew`);
    expect(renew.status).toBe(409);
  });
});

describe("dashboard sessions", () => {
  async function seedUser(email: string, role: "owner" | "support") {
    const userId = `usr_${role}${Math.random().toString(36).slice(2, 8)}`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(userId, email),
      env.DB.prepare(
        "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, ?)",
      ).bind(`sus_${userId.slice(4)}`, world.seller.sellerId, userId, role),
    ]);
  }

  async function cookieFor(email: string): Promise<string> {
    await forgetLinks(email);
    const before = queued.length;
    const res = await post("/app/sign-in", { email }, { Origin: app }, app);
    expect(res.body).toEqual({ sent: true });
    await vi.waitFor(() => expect(queued.length).toBe(before + 1));
    const mail = await deliveredMail(queued[before]);
    expect(mail.from).toEqual({ email: sharedEmailFrom, name: "Ownkey" });
    expect(mail.replyTo).toBeUndefined();
    const link = /https:\/\/\S+/.exec(mail.text ?? "")?.[0] as string;
    expect(new URL(link).origin).toBe(app);
    const session = await post("/app/session", { code: codeOf(link) }, { Origin: app }, app);
    const cookie = session.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(
      /^ownkey_session=oku_[0-9a-z]{32}; HttpOnly; Secure; SameSite=Lax; Path=\/app; Max-Age=\d+$/,
    );
    return cookie.split(";")[0] as string;
  }

  it("signs a user in by link into an HttpOnly cookie and runs operations with their role", async () => {
    await seedUser("owner@example.com", "owner");
    const cookie = await cookieFor("owner@example.com");
    const me = await SELF.fetch(`${app}/app/me`, { headers: { Cookie: cookie } });
    expect(await me.json()).toMatchObject({ email: "owner@example.com", role: "owner" });
    const found = await post(
      "/app/ops/licenses.find",
      { key: license.key },
      { Origin: app, Cookie: cookie },
      app,
    );
    expect(found.body.id).toBe(license.id);
    const crossSite = await post(
      "/app/ops/licenses.find",
      { key: license.key },
      { Origin: "https://evil.example", Cookie: cookie },
      app,
    );
    expect(crossSite.status).toBe(404);
    const customerOp = await post(
      "/app/ops/account.get",
      { brand: world.brand.slug },
      { Origin: app, Cookie: cookie },
      app,
    );
    expect(customerOp.status).toBe(404);
    const createKey = await post(
      "/app/ops/apiKeys.create",
      { name: "browser", scope: "read" },
      { Origin: app, Cookie: cookie },
      app,
    );
    expect(createKey.status).toBe(200);
    expect(createKey.headers.get("cache-control")).toBe("no-store");
    expect(createKey.body).toMatchObject({
      name: "browser",
      scope: "read",
      key: expect.stringMatching(/^ok_test_/),
    });
  });

  it("gives a support user read operations only", async () => {
    await seedUser("support@example.com", "support");
    const cookie = await cookieFor("support@example.com");
    const read = await post(
      "/app/ops/customers.get",
      { customer: license.customer_id },
      { Origin: app, Cookie: cookie },
      app,
    );
    expect(read.status).toBe(200);
    const write = await post(
      "/app/ops/licenses.setLimit",
      { license: license.id, activation_limit: 5 },
      { Origin: app, Cookie: cookie },
      app,
    );
    expect(write.status).toBe(403);
  });

  it("answers the same to an unknown email and refuses a used code", async () => {
    const res = await post("/app/sign-in", { email: "stranger@example.com" }, { Origin: app }, app);
    expect(res.body).toEqual({ sent: true });
    const bad = await post(
      "/app/session",
      { code: "okc_00000000000000000000000000000000" },
      { Origin: app },
      app,
    );
    expect(bad.status).toBe(401);
    expect(bad.headers.get("set-cookie")).toBeNull();
  });
});

describe("review round 1", () => {
  it("sends at most three sign-in links to one address in 15 minutes, even for a burst", async () => {
    const before = queued.length;
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        post("/v1/account/sign-in-links", {
          brand: world.brand.slug,
          email: "someone-else@example.com",
        }),
      ),
    );
    expect(new Set(results.map((r) => JSON.stringify(r.body)))).toEqual(new Set(['{"sent":true}']));
    await vi.waitFor(async () => {
      const [row] = (
        await env.DB.prepare(
          "SELECT count(*) AS n FROM emails WHERE template = 'login_link' AND \"to\" = 'someone-else@example.com'",
        ).all<Json>()
      ).results;
      expect(row.n).toBe(3);
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(queued.length - before).toBe(3);
  });

  it("returns from the subscription portal only to the hosted page or an embed origin", async () => {
    const token = await signIn();
    const providers = fakeProviders();
    await api(token, "POST", `/v1/account/licenses/${license.id}/manage`, {
      return_url: `${brandSite}/account`,
    });
    await api(token, "POST", `/v1/account/licenses/${license.id}/manage`, {
      return_url: "https://evil.example/account",
    });
    const bodies = providers.calls
      .filter((c) => c.path.endsWith("/v1/customer-sessions/"))
      .map((c) => c.body.return_url);
    expect(bodies).toEqual([`${brandSite}/account`, `${origin}/account/${world.brand.slug}`]);
  });

  it("sends a person in four sellers a link for each in one request", async () => {
    const email = "multi@example.com";
    const userId = "usr_multi0000000000001";
    await env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(userId, email).run();
    for (let i = 1; i <= 4; i++) {
      const sellerId = `sel_multi${i}`;
      await env.DB.batch([
        env.DB.prepare("INSERT INTO sellers (id, name) VALUES (?, ?)").bind(sellerId, `multi ${i}`),
        env.DB.prepare(
          "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'admin')",
        ).bind(`sus_multi${i}`, sellerId, userId),
      ]);
    }
    expect((await post("/app/sign-in", { email }, { Origin: app }, app)).body).toEqual({
      sent: true,
    });
    await vi.waitFor(async () => {
      const { results } = await env.DB.prepare(
        "SELECT seller_id FROM emails WHERE template = 'login_link' AND \"to\" = ? ORDER BY seller_id",
      )
        .bind(email)
        .all<Json>();
      expect(results.map((r) => r.seller_id)).toEqual([
        "sel_multi1",
        "sel_multi2",
        "sel_multi3",
        "sel_multi4",
      ]);
    });
  });

  it("a link whose enqueue failed is marked failed and uses up no sign-in", async () => {
    const send = vi.spyOn(env.EMAIL_QUEUE, "send").mockRejectedValueOnce(new Error("queue down"));
    await forgetLinks(buyer);
    await post("/v1/account/sign-in-links", { brand: world.brand.slug, email: buyer });
    await vi.waitFor(async () => {
      const { results } = await env.DB.prepare(
        "SELECT status FROM emails WHERE template = 'login_link' AND \"to\" = ?",
      )
        .bind(buyer)
        .all<Json>();
      expect(results).toEqual([{ status: "failed" }]);
    });
    send.mockRestore();
    vi.spyOn(env.EMAIL_QUEUE, "send").mockImplementation((async (body: unknown) => {
      queued.push(body);
    }) as never);
  });

  it("a person in four sellers can sign in again within the window", async () => {
    const email = "multi@example.com";
    await new Promise((r) => setTimeout(r, 50));
    expect((await post("/app/sign-in", { email }, { Origin: app }, app)).body).toEqual({
      sent: true,
    });
    await vi.waitFor(async () => {
      const [row] = (
        await env.DB.prepare(
          "SELECT count(*) AS n FROM emails WHERE template = 'login_link' AND \"to\" = ?",
        )
          .bind(email)
          .all<Json>()
      ).results;
      expect(row.n).toBe(8);
    });
  });

  it("a link whose delivery failed and is being retried still counts toward the cap", async () => {
    await forgetLinks(buyer);
    for (let i = 0; i < 3; i++) {
      await env.DB.prepare(
        "INSERT INTO emails (id, seller_id, customer_id, template, \"to\", status, attempts) VALUES (?, ?, ?, 'login_link', ?, 'failed', 1)",
      )
        .bind(`eml_retry${i}`, world.seller.sellerId, license.customer_id, buyer)
        .run();
    }
    const before = queued.length;
    await post("/v1/account/sign-in-links", { brand: world.brand.slug, email: buyer });
    await new Promise((r) => setTimeout(r, 500));
    expect(queued.length).toBe(before);
  });
});

describe("customer accounts for brands with the same slug", () => {
  it("keeps the original slug and signs each buyer into the matching seller's account", async () => {
    const suffix = `-${"a".repeat(48)}`;
    const firstSeller = await seedSeller("First storefront");
    const first = await seedCatalog(firstSeller, suffix);
    const { slug } = first.brand;
    const email = "shared-buyer@example.test";
    await env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)")
      .bind("cus_firststorefront", firstSeller.sellerId, email)
      .run();
    const originalLink = await linkFor(email, undefined, slug);
    const hosted = `${origin}/account`;
    expect(new URL(originalLink).pathname).toBe(`/account/${slug}`);
    expect((await SELF.fetch(`${hosted}/${slug}`)).status).toBe(200);

    const secondSeller = await seedSeller("Second storefront");
    const second = await seedCatalog(secondSeller, suffix);
    const secondOrigin = "https://second-storefront.example.test";
    await api(secondSeller.admin, "PATCH", `/v1/brands/${second.brand.id}`, {
      name: "Second storefront",
      embed_origins: [secondOrigin],
    });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
        "cus_secondstorefront",
        secondSeller.sellerId,
        email,
      ),
      ...[first, second].map(({ product, plan }, i) => {
        const seller = i === 0 ? firstSeller : secondSeller;
        const customer = i === 0 ? "cus_firststorefront" : "cus_secondstorefront";
        return env.DB.prepare(
          `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'manual')`,
        ).bind(
          `lic_storefront${i}`,
          seller.sellerId,
          `FIXTURE-${i}`,
          `FIXTURE-${i}`,
          product.id,
          plan.id,
          customer,
        );
      }),
    ]);

    for (const [ref, catalog, index] of [
      [slug, first, 0],
      [second.brand.id, second, 1],
    ] as const) {
      const page = await SELF.fetch(`${hosted}/${ref}`);
      expect(page.status, `account page for storefront ${index}`).toBe(200);
      expect(page.headers.get("content-security-policy")).toContain(
        `frame-ancestors ${index === 0 ? "'none'" : secondOrigin}`,
      );
      const html = await page.text();
      const config = JSON.parse(
        /<script id="ownkey-config" type="application\/json">(.*?)<\/script>/.exec(html)?.[1] ??
          "null",
      );
      expect(config.brand).toMatchObject({ id: catalog.brand.id, slug });
      const link = await linkFor(email, undefined, ref);
      expect(new URL(link).pathname).toBe(`/account/${ref}`);
      const session = await post("/v1/account/sessions", { code: codeOf(link) });
      expect(session.status).toBe(200);
      const account = await api(session.body.token, "GET", `/v1/account?brand=${config.brand.id}`);
      expect(account.status).toBe(200);
      expect(account.body.licenses.map(({ id }: Json) => id)).toEqual([`lic_storefront${index}`]);
    }

    const oldSession = await post("/v1/account/sessions", { code: codeOf(originalLink) });
    expect(oldSession.status).toBe(200);
    const oldAccount = await api(oldSession.body.token, "GET", `/v1/account?brand=${slug}`);
    expect(oldAccount.status).toBe(200);
    expect(oldAccount.body.licenses.map(({ id }: Json) => id)).toEqual(["lic_storefront0"]);

    const secondId = second.brand.id;
    const inline = await linkFor(email, `${secondOrigin}/account?tab=keys#old`, secondId);
    expect(inline).toMatch(`${secondOrigin}/account?tab=keys#ownkey_code=`);
    const hostedFallback = await linkFor(email, `${hosted}/${slug}`, secondId);
    expect(new URL(hostedFallback).pathname).toBe(`/account/${secondId}`);

    const before = queued.length;
    const admin = await api(
      secondSeller.admin,
      "POST",
      "/v1/customers/cus_secondstorefront/sign-in-link",
      { brand: slug },
    );
    expect(admin).toMatchObject({ status: 200, body: { sent: true } });
    expect(queued).toHaveLength(before + 1);
    expect((await deliveredLink(queued[before])).pathname).toBe(`/account/${secondId}`);

    const resend = async () => {
      const resent = await api(
        secondSeller.admin,
        "POST",
        "/v1/licenses/lic_storefront1/resend-email",
      );
      expect(resent.status).toBe(200);
      return (await deliveredLink({ emailId: resent.body.id })).href;
    };
    expect(await resend()).toBe(`${hosted}/${secondId}`);
    for (const [configured, expected] of [
      [`${hosted}/${slug}?tab=keys`, `${hosted}/${secondId}?tab=keys`],
      [`${secondOrigin}/account`, `${secondOrigin}/account`],
    ]) {
      const updated = await api(secondSeller.admin, "PATCH", `/v1/brands/${secondId}`, {
        account_url: configured,
      });
      expect(updated.status).toBe(200);
      expect(await resend()).toBe(expected);
    }
  });
});
