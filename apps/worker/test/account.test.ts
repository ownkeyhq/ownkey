import { createExecutionContext, createMessageBatch, env, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  api,
  clientIp,
  createFixtureConnection,
  type Json,
  origin,
  seedCatalog,
  seedSeller,
  upload,
} from "./helpers";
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
const sent: Json[] = [];
const cutoff = "2027-03-31T00:00:00.000Z";

async function embedToken(customer: string): Promise<string> {
  const result = await api(world.seller.admin, "POST", `/v1/customers/${customer}/sessions`);
  expect(result.status).toBe(200);
  return result.body.token;
}

beforeAll(async () => {
  world = await seedPolarWorld();
  fakeProviders();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "send").mockImplementation((async (body: unknown) => {
    queued.push(body);
  }) as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL, "send").mockImplementation((async (mail: Json) => {
    sent.push(mail);
    return { messageId: "x" };
  }) as never);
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
  const before = sent.length;
  const res = await post("/v1/account/sign-in-links", {
    brand,
    email,
    ...(returnUrl ? { return_url: returnUrl } : {}),
  });
  expect(res).toMatchObject({ status: 200, body: { sent: true } });
  return linkIn(await sentAfter(before)).href;
}

async function sentAfter(before: number): Promise<Json> {
  await vi.waitFor(() => expect(sent.length).toBe(before + 1));
  return sent[before];
}

async function deliveredLink(message: Json): Promise<URL> {
  const before = sent.length;
  const batch = createMessageBatch("ownkey-email-staging", [
    { id: "m", timestamp: new Date(), attempts: 1, body: message },
  ]);
  await worker.queue(batch, { ...env, EMAIL_FROM: sharedEmailFrom }, createExecutionContext());
  return linkIn(await sentAfter(before));
}

function linkIn({ text }: Json): URL {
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
    const before = sent.length;
    expect(
      await post("/v1/account/sign-in-links", { brand: world.brand.slug, email: buyer }),
    ).toMatchObject({ status: 200, body: { sent: true } });
    expect(await sentAfter(before)).toMatchObject({
      from: { email: env.EMAIL_FROM, name: "Custom sender name" },
      replyTo: "support@lazyblocks.example",
      to: buyer,
      subject: "Sign in to Lazy Blocks",
    });
  });

  it("answers the same whether the email exists or not", async () => {
    const before = sent.length;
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
    await sentAfter(before);
  });

  it("carries its code in the URL fragment and stores only its hash, for one hour", async () => {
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
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(60 * 60 * 1000);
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

  it("stops working once it expires", async () => {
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

  it("retains the hosted license and renewal checkout through sign-in and drops other URL fields", async () => {
    const path = `/account/${world.brand.slug}`;
    const target = new URL(
      await linkFor(buyer, `${origin}${path}?license=${license.id}&next=other#old`),
    );
    expect(target.origin).toBe(origin);
    expect(target.pathname).toBe(path);
    expect(target.search).toBe(`?license=${license.id}`);
    const checkout = "chk_0123456789abcdefghjk";
    const renewal = new URL(
      await linkFor(buyer, `${origin}${path}?license=${license.id}&checkout=${checkout}`),
    );
    expect(renewal.search).toBe(`?license=${license.id}&checkout=${checkout}`);
    const malformed = new URL(
      await linkFor(buyer, `${origin}${path}?license=${license.id}&checkout=../x`),
    );
    expect(malformed.search).toBe(`?license=${license.id}`);
    expect(new URLSearchParams(target.hash.slice(1)).has("ownkey_code")).toBe(true);
    const foreign = new URL(
      await linkFor(buyer, `https://evil.example${path}?license=${license.id}`),
    );
    expect(foreign.origin).toBe(origin);
    expect(foreign.search).toBe("");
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
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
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
  it("hides the existing key only in the opted-in buyer view and restores it with one setting", async () => {
    const token = await embedToken(license.customer_id);
    const productPath = `/v1/products/${world.product.id}`;
    const legacy = () => api(token, "GET", `/v1/account?brand=${world.brand.slug}`);
    const buyer = () => api(token, "GET", `/app/account/${world.brand.slug}/view`);
    const toggle = (visible: boolean) =>
      api(world.seller.admin, "PATCH", productPath, { key_visible: visible });
    await api(world.seller.admin, "PATCH", productPath, {
      activate_instructions: "Paste the key",
    });
    try {
      const before = await legacy();
      expect(before.status).toBe(200);
      expect(before.body.licenses[0].key).toBe(license.key);
      expect((await toggle(false)).body.key_visible).toBe(false);
      const hidden = await buyer();
      expect(hidden.status).toBe(200);
      expect(hidden.body.licenses).toEqual([
        expect.objectContaining({
          id: license.id,
          key_visible: false,
          support_until: before.body.licenses[0].support_until,
          payments: before.body.licenses[0].payments,
          sites: before.body.licenses[0].sites,
          product: expect.objectContaining({ activate_instructions: null, activate_html: null }),
        }),
      ]);
      expect(hidden.body.licenses[0]).not.toHaveProperty("key");
      expect(JSON.stringify(hidden.body)).not.toContain(license.key);
      expect((await legacy()).body).toEqual(before.body);
      const sellerLicense = `/v1/licenses/${license.id}`;
      const sellerProduct = await api(world.seller.admin, "GET", productPath);
      expect(sellerProduct.body).not.toHaveProperty("key_visible");
      expect((await api(world.seller.admin, "GET", sellerLicense)).body).not.toHaveProperty(
        "key_visible",
      );
      const headers = { "X-Ownkey-Key-Visibility": "1" };
      expect(
        (await api(world.seller.admin, "GET", productPath, undefined, headers)).body.key_visible,
      ).toBe(false);
      expect(
        (await api(world.seller.admin, "GET", sellerLicense, undefined, headers)).body,
      ).toMatchObject({ key: license.key, key_visible: false });
      expect(
        (await api(null, "POST", `${productPath}/licenses/validate`, { key: license.key })).body
          .valid,
      ).toBe(true);

      expect((await toggle(true)).body.key_visible).toBe(true);
      expect((await buyer()).body.licenses[0]).toMatchObject({
        id: license.id,
        key: license.key,
        key_visible: true,
        product: { activate_instructions: "Paste the key" },
      });
    } finally {
      await api(world.seller.admin, "PATCH", productPath, {
        key_visible: true,
        activate_instructions: null,
      });
    }
  });

  it("shows the customer's keys and sites, and deactivates a site", async () => {
    const token = await signIn();
    const res = await api(token, "GET", `/v1/account?brand=${world.brand.slug}`);
    expect(res.body.customer.email).toBe(buyer);
    expect(res.body.licenses).toEqual([
      expect.objectContaining({
        id: license.id,
        key: license.key,
        status: "valid",
        product: {
          id: world.product.id,
          name: "Lazy Blocks Pro",
          logo_url: null,
          install_instructions: null,
          activate_instructions: null,
          install_html: null,
          activate_html: null,
        },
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

  it("lists only owned payment history with refunded amounts and the subscription provider", async () => {
    const token = await embedToken(license.customer_id);
    const payment = await env.DB.prepare(
      "SELECT id, paid_at, amount, currency FROM payments WHERE license_id = ?",
    )
      .bind(license.id)
      .first<Json>();
    if (payment === null) throw new Error("Missing buyer payment fixture");
    await env.DB.prepare(
      `INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id, kind, amount, currency, refunded_at)
       VALUES ('ref_buyer_partial', ?, ?, ?, 'partial', 'refund', 123, ?, ?)`,
    )
      .bind(world.seller.sellerId, payment.id, world.connection, payment.currency, payment.paid_at)
      .run();
    try {
      const res = await api(token, "GET", `/v1/account?brand=${world.brand.id}`);
      expect(res.status).toBe(200);
      expect(res.body.licenses[0]).toMatchObject({
        subscription: { provider: "polar" },
        payments: [
          {
            ...payment,
            kind: "new",
            provider: "polar",
            refunded_amount: 123,
            receipt: "on_request",
          },
        ],
      });
      expect(res.body.licenses[0].payments).toHaveLength(1);
      await env.DB.prepare(
        "ALTER TABLE historical_paddle_adjustments RENAME TO account_test_archive",
      ).run();
      try {
        const beforeArchive = await api(token, "GET", `/v1/account?brand=${world.brand.id}`);
        expect(beforeArchive.status).toBe(200);
        expect(beforeArchive.body).toEqual(res.body);
      } finally {
        await env.DB.prepare(
          "ALTER TABLE account_test_archive RENAME TO historical_paddle_adjustments",
        ).run();
      }
    } finally {
      await env.DB.prepare("DELETE FROM refunds WHERE id = 'ref_buyer_partial'").run();
    }
  });

  it("returns a Polar receipt on retry and gives other customers no receipt access", async () => {
    const token = await embedToken(license.customer_id);
    const foreignToken = await embedToken(other.customer_id);
    const payment = await env.DB.prepare("SELECT id FROM payments WHERE license_id = ?")
      .bind(license.id)
      .first<string>("id");
    const path = `/v1/account/payments/${payment}/receipt-link`;
    const fetcher = vi.mocked(fetch);
    const before = fetcher.mock.calls.length;
    expect((await api(null, "POST", path)).status).toBe(401);
    expect((await api(foreignToken, "POST", path)).status).toBe(404);
    expect(fetcher.mock.calls).toHaveLength(before);

    const url = "https://example.test/polar/receipt.pdf?signature=test";
    fetcher
      .mockImplementationOnce(async (input, init) => {
        expect(input).toBe("https://sandbox-api.polar.sh/v1/orders/ord_acc1/receipt");
        expect(new Headers(init?.headers).get("Polar-Version")).toBe("2026-10");
        return new Response(null, { status: 202 });
      })
      .mockImplementationOnce(async () => Response.json({ url }));
    expect(await api(token, "POST", path)).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "receipt_pending",
          message: "The receipt is being prepared. Try again in a minute.",
        },
      },
    });
    expect(await api(token, "POST", path)).toMatchObject({ status: 200, body: { url } });

    fetcher.mockImplementationOnce(async () =>
      Response.json({ url: "http://example.test/unsafe" }),
    );
    expect(await api(token, "POST", path)).toMatchObject({
      status: 502,
      body: { error: { code: "provider_error" } },
    });
  });

  it("generates an invoice for a Polar order that predates receipts", async () => {
    const token = await embedToken(license.customer_id);
    const payment = await env.DB.prepare("SELECT id FROM payments WHERE license_id = ?")
      .bind(license.id)
      .first<string>("id");
    const path = `/v1/account/payments/${payment}/receipt-link`;
    const invoice = "https://example.test/polar/invoice.pdf";
    const fetcher = vi.mocked(fetch);
    const before = fetcher.mock.calls.length;
    fetcher
      .mockImplementationOnce(async () => new Response(null, { status: 404 }))
      .mockImplementationOnce(async () => new Response(null, { status: 404 }))
      .mockImplementationOnce(async () => new Response(null, { status: 202 }))
      .mockImplementationOnce(async () => new Response(null, { status: 404 }))
      .mockImplementationOnce(async () => Response.json({ url: invoice }));
    expect(await api(token, "POST", path)).toMatchObject({
      status: 409,
      body: { error: { code: "receipt_pending" } },
    });
    expect(await api(token, "POST", path)).toMatchObject({ status: 200, body: { url: invoice } });
    expect(
      fetcher.mock.calls
        .slice(before)
        .map(([url, init]) => [init?.method, new URL(String(url)).pathname]),
    ).toEqual([
      ["GET", "/v1/orders/ord_acc1/receipt"],
      ["GET", "/v1/orders/ord_acc1/invoice"],
      ["POST", "/v1/orders/ord_acc1/invoice"],
      ["GET", "/v1/orders/ord_acc1/receipt"],
      ["GET", "/v1/orders/ord_acc1/invoice"],
    ]);
  });

  it("returns the stored URL without calling the provider and still lists payments before migration", async () => {
    const token = await embedToken(license.customer_id);
    const payment = await env.DB.prepare("SELECT id FROM payments WHERE license_id = ?")
      .bind(license.id)
      .first<string>("id");
    const list = () => api(token, "GET", `/v1/account?brand=${world.brand.id}`);
    const receipt = () => api(token, "POST", `/v1/account/payments/${payment}/receipt-link`);
    const url = "https://example.test/stored-receipt?signature=test";
    const fetcher = vi.mocked(fetch);
    await env.DB.prepare("UPDATE payments SET receipt_url = ? WHERE id = ?")
      .bind(url, payment)
      .run();
    try {
      const before = fetcher.mock.calls.length;
      expect((await list()).body.licenses[0].payments).toMatchObject([
        { id: payment, receipt: "stored", receipt_url: url },
      ]);
      expect(await receipt()).toMatchObject({ status: 200, body: { url } });
      expect(fetcher.mock.calls).toHaveLength(before);
    } finally {
      await env.DB.prepare("UPDATE payments SET receipt_url = NULL WHERE id = ?")
        .bind(payment)
        .run();
    }

    await env.DB.prepare("ALTER TABLE payments DROP COLUMN receipt_url").run();
    try {
      const result = await list();
      expect(result.status).toBe(200);
      expect(result.body.licenses[0].payments).toMatchObject([
        { id: payment, receipt: "on_request" },
      ]);
      expect(result.body.licenses[0].payments[0]).not.toHaveProperty("receipt_url");
    } finally {
      await env.DB.prepare("ALTER TABLE payments ADD COLUMN receipt_url TEXT").run();
    }
  });

  it("copies Lemon order and renewal receipts once and opens them after the connection closes", async () => {
    const connection = await createFixtureConnection(world.seller.admin, {
      brand: world.brand.id,
      provider: "lemonsqueezy",
      mode: "sandbox",
      api_key: "lsq_synthetic_receipt_archive",
      store_id: "431",
    });
    expect(connection.status).toBe(200);
    const connectionId = connection.body.id;
    const orderId = "pay_lemonorder";
    const renewalId = "pay_lemonrenewal";
    const legacy = "https://app.lemonsqueezy.com/my-orders/fixture/receipt?signature=test";
    const renewal = "https://app.lemonsqueezy.com/my-orders/fixture/subscription-invoice/302";
    const orderPdf = "%PDF-1.7\nSynthetic order receipt\n%%EOF";
    const renewalPdf = `%PDF-1.7\nSynthetic renewal receipt\n${" ".repeat(1_000_000)}\n%%EOF`;
    const insert = env.DB.prepare(
      `INSERT INTO payments (id, seller_id, connection_id, customer_id, license_id,
        external_payment_id, kind, amount, currency, paid_at, receipt_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1200, 'USD', '2026-11-18T00:00:00Z', ?)`,
    );
    await env.DB.batch([
      insert.bind(
        orderId,
        world.seller.sellerId,
        connectionId,
        license.customer_id,
        license.id,
        "301",
        "new",
        legacy,
      ),
      insert.bind(
        renewalId,
        world.seller.sellerId,
        connectionId,
        license.customer_id,
        license.id,
        "invoice:302",
        "renewal",
        renewal,
      ),
    ]);

    const token = await embedToken(license.customer_id);
    const foreignToken = await embedToken(other.customer_id);
    const receipt = (customerToken: string | null, payment: string) =>
      api(customerToken, "POST", `/v1/account/payments/${payment}/receipt-link`);
    const path = `/v1/connections/${connectionId}/lemon-receipts`;
    const list = (include_sources = false) =>
      api(world.seller.admin, "POST", `${path}/scan`, { include_sources });
    const uploadReceipt = async (payment: string, pdf = "", key = world.seller.admin) => {
      const response = await SELF.fetch(`${origin}${path}/${payment}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/pdf" },
        body: new TextEncoder().encode(pdf),
      });
      return { status: response.status, body: await response.json() };
    };
    const fetcher = vi.mocked(fetch);
    const previous = fetcher.getMockImplementation();
    fetcher.mockImplementation(async (input, init) => {
      const request = String(input);
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer lsq_synthetic_receipt_archive",
      );
      if (request.startsWith("https://api.lemonsqueezy.com/v1/orders/50")) {
        return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
      }
      if (request === "https://api.lemonsqueezy.com/v1/orders/301") {
        return Response.json({
          data: {
            id: "301",
            type: "orders",
            attributes: {
              store_id: 431,
              test_mode: true,
              order_number: 1234,
              urls: { receipt: legacy },
            },
          },
        });
      }
      expect(request).toBe("https://api.lemonsqueezy.com/v1/subscription-invoices/302");
      return Response.json({
        data: {
          id: "302",
          type: "subscription-invoices",
          attributes: {
            store_id: 431,
            test_mode: true,
            total_formatted: "$12.00",
            urls: { invoice_url: renewal },
          },
        },
      });
    });
    try {
      const before = fetcher.mock.calls.length;
      expect((await api(world.seller.admin, "POST", path, { dry_run: false })).status).toBe(404);
      expect((await api(world.seller.read, "POST", `${path}/scan`, {})).status).toBe(403);
      expect((await uploadReceipt(orderId, orderPdf, world.seller.read)).status).toBe(403);
      expect(await list()).toMatchObject({
        status: 200,
        body: {
          checked: 2,
          missing: [
            { payment: orderId, source: null },
            { payment: renewalId, source: null },
          ],
          already_copied: 0,
          failed: [],
          next_after: null,
        },
      });
      expect((await receipt(token, orderId)).body).toEqual({ url: legacy });
      expect(fetcher.mock.calls).toHaveLength(before);

      expect(await list(true)).toMatchObject({
        status: 200,
        body: {
          missing: [
            { payment: orderId, source: { url: legacy, kind: "order", text: "1234" } },
            { payment: renewalId, source: { url: renewal, kind: "invoice", text: "$12.00" } },
          ],
          failed: [],
        },
      });
      expect((await uploadReceipt("pay_absent", orderPdf)).status).toBe(404);
      expect(await uploadReceipt(orderId, "<html>Download unavailable</html>")).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_receipt_pdf" } },
      });

      const storage = vi
        .spyOn(env.FILES, "put")
        .mockRejectedValueOnce(new Error("Fixture failure"));
      try {
        expect(await uploadReceipt(orderId, orderPdf)).toMatchObject({
          status: 503,
          body: { error: { code: "storage_error" } },
        });
      } finally {
        storage.mockRestore();
      }

      expect(await uploadReceipt(renewalId, renewalPdf)).toMatchObject({
        status: 200,
        body: { copied: true },
      });
      expect(await uploadReceipt(orderId, orderPdf)).toMatchObject({
        status: 200,
        body: { copied: true },
      });
      const archived = fetcher.mock.calls.length;
      expect(await uploadReceipt(orderId, renewalPdf)).toMatchObject({
        status: 200,
        body: { copied: false },
      });
      expect(await list(true)).toMatchObject({
        status: 200,
        body: { already_copied: 2, missing: [], failed: [] },
      });
      await env.DB.prepare(
        "DELETE FROM external_refs WHERE connection_id = ? AND kind = 'payment-receipt' AND target_id = ?",
      )
        .bind(connectionId, orderId)
        .run();
      expect(await list(true)).toMatchObject({
        status: 200,
        body: { missing: [{ payment: orderId, source: null }], already_copied: 1, failed: [] },
      });
      expect(await uploadReceipt(orderId)).toMatchObject({ status: 200, body: { copied: false } });
      await env.DB.prepare("UPDATE connections SET state = 'closed' WHERE id = ?")
        .bind(connectionId)
        .run();

      const readStorage = vi.spyOn(env.FILES, "head");
      const account = await api(token, "GET", `/v1/account?brand=${world.brand.id}`).finally(() => {
        const receiptReads = readStorage.mock.calls.filter(([key]) => key.startsWith("receipts/"));
        readStorage.mockRestore();
        expect(receiptReads).toEqual([]);
      });
      expect(account.status).toBe(200);
      for (const [payment, pdf] of [
        [orderId, orderPdf],
        [renewalId, renewalPdf],
      ] as const) {
        expect(
          account.body.licenses[0].payments.find((row: Json) => row.id === payment),
        ).toMatchObject({ provider: "lemonsqueezy", receipt: "on_request" });
        expect((await receipt(null, payment)).status).toBe(401);
        expect((await receipt(foreignToken, payment)).status).toBe(404);
        const link = await receipt(token, payment);
        expect(link.status).toBe(200);
        expect(new URL(link.body.url).origin).toBe(origin);
        expect(new URL(link.body.url).pathname).toMatch(/^\/download\/receipt\//);
        const response = await SELF.fetch(link.body.url);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("application/pdf");
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(pdf);
        expect((await SELF.fetch(`${link.body.url}x`)).status).toBe(403);
      }
      expect(account.text).not.toContain("lemonsqueezy.com");
      expect(fetcher.mock.calls).toHaveLength(archived);

      const localOrigin = "http://api.localhost:3705";
      const localReceipt = await worker.fetch(
        new Request(`${localOrigin}/v1/account/payments/${orderId}/receipt-link`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "CF-Connecting-IP": clientIp() },
        }),
        { ...env, API_ORIGIN: localOrigin },
        createExecutionContext(),
      );
      expect(localReceipt.status).toBe(200);
      expect(new URL(((await localReceipt.json()) as { url: string }).url).origin).toBe(
        localOrigin,
      );

      await env.DB.batch(
        Array.from({ length: 9 }, (_, i) =>
          insert.bind(
            `pay_page${i}`,
            world.seller.sellerId,
            connectionId,
            license.customer_id,
            license.id,
            String(400 + i),
            "new",
            null,
          ),
        ),
      );
      const firstPage = await list();
      expect(firstPage).toMatchObject({
        status: 200,
        body: { checked: 10, already_copied: 2, next_after: "pay_page7" },
      });
      expect(firstPage.body.missing).toHaveLength(8);
      expect(
        await api(world.seller.admin, "POST", `${path}/scan`, { after: "pay_page7" }),
      ).toMatchObject({
        status: 200,
        body: { checked: 1, missing: [{ payment: "pay_page8", source: null }], next_after: null },
      });
      const updatedAccount = await api(token, "GET", `/v1/account?brand=${world.brand.id}`);
      expect(updatedAccount.body.licenses[0].payments).toContainEqual(
        expect.objectContaining({ id: "pay_page8", provider: "lemonsqueezy", receipt: null }),
      );
      expect(fetcher.mock.calls).toHaveLength(archived);

      const erase = (customer: string, key = world.seller.admin) =>
        api(key, "DELETE", `/v1/customers/${customer}/lemon-receipts`);
      expect((await erase(license.customer_id, world.seller.read)).status).toBe(403);
      expect((await erase("cus_absent")).status).toBe(404);
      expect(await erase(other.customer_id)).toMatchObject({ status: 200, body: { deleted: 0 } });
      expect(await erase(license.customer_id)).toMatchObject({ status: 200, body: { deleted: 2 } });
      expect(await env.FILES.head(`receipts/${orderId}.pdf`)).toBeNull();
      expect(await env.FILES.head(`receipts/${renewalId}.pdf`)).toBeNull();
      const erasedAccount = await api(token, "GET", `/v1/account?brand=${world.brand.id}`);
      for (const payment of [orderId, renewalId]) {
        expect(
          erasedAccount.body.licenses[0].payments.find((row: Json) => row.id === payment),
        ).toMatchObject({ receipt: null });
        expect((await receipt(token, payment)).status).toBe(404);
      }
      expect(await list()).toMatchObject({
        status: 200,
        body: { checked: 0, already_copied: 0, missing: [], next_after: null },
      });
      expect(await uploadReceipt(orderId, orderPdf)).toMatchObject({
        status: 409,
        body: { error: { code: "receipt_deleted" } },
      });
      expect(await env.FILES.head(`receipts/${orderId}.pdf`)).toBeNull();
      expect(await erase(license.customer_id)).toMatchObject({ status: 200, body: { deleted: 0 } });

      const insertOther = (payment: string, external: string) =>
        insert
          .bind(
            payment,
            world.seller.sellerId,
            connectionId,
            other.customer_id,
            other.id,
            external,
            "new",
            null,
          )
          .run();
      await insertOther("pay_limited1", "501");
      await insertOther("pay_limited2", "502");
      const beforeLimit = fetcher.mock.calls.length;
      expect(await list(true)).toMatchObject({
        status: 200,
        body: {
          missing: [],
          failed: [
            { payment: "pay_limited1", code: "provider_rate_limited" },
            { payment: "pay_limited2", code: "provider_rate_limited" },
          ],
        },
      });
      expect(fetcher.mock.calls.slice(beforeLimit).map(([url]) => String(url))).toEqual(
        Array(3).fill("https://api.lemonsqueezy.com/v1/orders/501"),
      );

      const put = env.FILES.put.bind(env.FILES);
      const racing = vi.spyOn(env.FILES, "put").mockImplementationOnce(async (...args) => {
        expect(await erase(other.customer_id)).toMatchObject({ status: 200, body: { deleted: 0 } });
        return put(...args);
      });
      try {
        expect(await uploadReceipt("pay_limited1", orderPdf)).toMatchObject({
          status: 409,
          body: { error: { code: "receipt_deleted" } },
        });
      } finally {
        racing.mockRestore();
      }
      expect(await env.FILES.head("receipts/pay_limited1.pdf")).toBeNull();
      expect(
        await env.DB.prepare(
          "SELECT count(*) AS n FROM external_refs WHERE kind = 'payment-receipt' AND target_id = ?",
        )
          .bind("pay_limited1")
          .first<number>("n"),
      ).toBe(0);

      await insertOther("pay_orphan", "503");
      await env.FILES.put("receipts/pay_orphan.pdf", orderPdf);
      expect(await erase(other.customer_id)).toMatchObject({ status: 200, body: { deleted: 1 } });
      expect(await env.FILES.head("receipts/pay_orphan.pdf")).toBeNull();
    } finally {
      if (previous) fetcher.mockImplementation(previous);
      await env.FILES.delete([`receipts/${orderId}.pdf`, `receipts/${renewalId}.pdf`]);
      await env.DB.prepare("DELETE FROM external_refs WHERE connection_id = ?")
        .bind(connectionId)
        .run();
      await env.DB.prepare("DELETE FROM payments WHERE connection_id = ?").bind(connectionId).run();
      await env.DB.prepare("DELETE FROM connections WHERE id = ?").bind(connectionId).run();
    }
  });

  it("lists stable plan releases and issues only a selected version that the buyer may download", async () => {
    const token = await embedToken(license.customer_id);
    async function release(version: string, channel: "stable" | "beta" = "stable") {
      const published = await api(world.seller.admin, "POST", "/v1/releases", {
        product: world.product.id,
        version,
        channel,
        notes: "First line\nSecond line",
      });
      expect(published.status).toBe(200);
      expect(
        (
          await upload(
            world.seller.admin,
            published.body.id,
            "plugin.zip",
            new TextEncoder().encode(version),
            [],
          )
        ).status,
      ).toBe(200);
      return published.body;
    }
    const old = await release("4.1.0");
    const latest = await release("4.2.0");
    const yanked = await release("4.3.0");
    const beta = await release("5.0.0-beta.1", "beta");
    expect((await api(world.seller.admin, "POST", `/v1/releases/${yanked.id}/yank`)).status).toBe(
      200,
    );

    const account = await api(token, "GET", `/v1/account?brand=${world.brand.id}`);
    expect(account.body.licenses[0].latest_release).toEqual({
      version: latest.version,
      released_at: latest.released_at,
    });
    const path = (id: string) => `/v1/account/licenses/${id}`;
    expect((await api(token, "GET", `${path(license.id)}/releases`)).body.releases).toEqual(
      [latest, old].map(({ version, released_at }) => ({
        version,
        released_at,
        notes_summary: "First line",
      })),
    );
    const download = (id: string, version: string) =>
      api(token, "POST", `${path(id)}/download-link`, { version });
    const selected = await download(license.id, old.version);
    expect(selected.status).toBe(200);
    expect(selected.body.version).toBe(old.version);
    expect(
      new TextDecoder().decode(await (await SELF.fetch(selected.body.url)).arrayBuffer()),
    ).toBe(old.version);
    expect((await download(license.id, yanked.version)).status).toBe(404);
    expect((await download(license.id, beta.version)).status).toBe(404);
    expect((await download(other.id, old.version)).status).toBe(404);
    expect((await api(token, "GET", `${path(other.id)}/releases`)).status).toBe(404);

    try {
      await env.DB.prepare(
        "UPDATE licenses SET paid_until = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      )
        .bind(license.id)
        .run();
      expect((await api(token, "GET", `${path(license.id)}/releases`)).status).toBe(403);
      expect((await download(license.id, old.version)).status).toBe(403);
    } finally {
      await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
        .bind(license.paid_until, license.id)
        .run();
    }
  });

  it("deactivates an owned device without widening the site operation", async () => {
    const token = await embedToken(license.customer_id);
    const endpoint = `/v1/products/${world.product.id}/licenses/machines/activate`;
    const own = await api(null, "POST", endpoint, {
      key: license.key,
      fingerprint: "buyer-machine",
    });
    await env.DB.prepare("UPDATE licenses SET activation_limit = 2 WHERE id = ?")
      .bind(other.id)
      .run();
    const foreign = await api(null, "POST", endpoint, {
      key: other.key,
      fingerprint: "foreign-machine",
    });
    await env.DB.prepare("UPDATE licenses SET activation_limit = ? WHERE id = ?")
      .bind(other.activation_limit, other.id)
      .run();
    expect([own.status, foreign.status]).toEqual([200, 200]);
    const lookup = (instance: string) =>
      env.DB.prepare(
        "SELECT id, fingerprint_hash, first_seen_at, last_seen_at FROM activations WHERE instance_id = ?",
      )
        .bind(instance)
        .first<Json>();
    const device = await lookup(own.body.instance_id);
    const otherDevice = await lookup(foreign.body.instance_id);
    const accountPath = `/v1/account?brand=${world.brand.id}`;
    const listed = await api(token, "GET", accountPath);
    expect(listed.body.licenses[0].devices).toEqual([
      {
        id: device?.id,
        label: `Device ${device?.fingerprint_hash.slice(-8).toUpperCase()}`,
        platform: null,
        first_seen_at: device?.first_seen_at,
        last_seen_at: device?.last_seen_at,
      },
    ]);
    const deactivate = (id: string) => api(token, "POST", `/v1/account/devices/${id}/deactivate`);
    expect((await deactivate(otherDevice?.id)).status).toBe(404);
    expect(
      (await api(token, "POST", `/v1/account/activations/${device?.id}/deactivate`)).status,
    ).toBe(404);
    expect((await deactivate(device?.id)).body).toEqual({ deactivated: true });
    expect((await deactivate(device?.id)).body).toEqual({ deactivated: true });
    expect((await api(token, "GET", accountPath)).body.licenses[0].devices).toEqual([]);
  });

  it("gives a portal link for a Polar subscription and refuses Renew while it charges", async () => {
    const token = await signIn();
    const manage = await api(token, "POST", `/v1/account/licenses/${license.id}/manage`);
    expect(manage.body).toEqual({ url: "https://sandbox.polar.sh/portal/session_1" });
    const renew = await api(token, "POST", `/v1/account/licenses/${license.id}/renew`);
    expect(renew.status).toBe(409);
  });

  it("limits how often one buyer makes Ownkey call the payment provider", async () => {
    const token = await embedToken(license.customer_id);
    const payment = await env.DB.prepare("SELECT id FROM payments WHERE license_id = ?")
      .bind(license.id)
      .first<string>("id");
    const used = new Map<string, number>();
    const limiter = vi.spyOn(env.PUBLIC_KEY_LIMIT, "limit").mockImplementation(async ({ key }) => {
      used.set(key, (used.get(key) ?? 0) + 1);
      return { success: (used.get(key) ?? 0) <= 2 };
    });
    const requests = () => vi.mocked(fetch).mock.calls.length;
    try {
      const manage = () => api(token, "POST", `/v1/account/licenses/${license.id}/manage`);
      expect([(await manage()).status, (await manage()).status]).toEqual([200, 200]);
      const before = requests();
      expect((await manage()).body.error?.code).toBe("rate_limited");
      expect(
        (await api(token, "POST", `/v1/account/payments/${payment}/receipt-link`)).body.error?.code,
      ).toBe("rate_limited");
      expect(requests()).toBe(before);
    } finally {
      limiter.mockRestore();
    }
  });
});

describe("renewal eligibility in the customer account", () => {
  afterEach(async () => {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE subscriptions SET status = 'active', current_period_end = ? WHERE external_subscription_id = 'sub_acc1' AND license_id = ?",
      ).bind(new Date(subscription("sub_acc1", {}).current_period_end).toISOString(), license.id),
      env.DB.prepare("UPDATE connections SET state = 'active', closes_at = NULL WHERE id = ?").bind(
        world.connection,
      ),
      env.DB.prepare("DELETE FROM subscriptions WHERE id = 'sub_paymentmethod'"),
    ]);
  });

  it("blocks both account and seller renewals while the closing provider retries", async () => {
    const token = await embedToken(license.customer_id);
    const connection = await api(
      world.seller.admin,
      "PUT",
      `/v1/connections/${world.connection}/state`,
      { state: "legacy", closes_at: cutoff },
    );
    expect(connection).toMatchObject({ status: 200, body: { closes_at: cutoff } });
    await env.DB.prepare(
      "UPDATE subscriptions SET status = 'past_due', current_period_end = ? WHERE license_id = ?",
    )
      .bind("2027-04-01T00:00:00.000Z", license.id)
      .run();
    const account = await api(token, "GET", `/v1/account?brand=${world.brand.slug}`);
    expect(account.body.licenses[0]).toMatchObject({
      renewable: false,
      renew_blocked_by: "past_due",
    });
    for (const [key, path] of [
      [token, `/v1/account/licenses/${license.id}/renew`],
      [world.seller.admin, `/v1/licenses/${license.id}/renewal-checkout`],
    ] as const) {
      expect(await api(key, "POST", path)).toMatchObject({
        status: 409,
        body: {
          error: { code: "not_renewable", message: expect.stringContaining("still retrying") },
        },
      });
    }
  });

  it("only allows renewal after the strict cutoff, even with equivalent timestamp formats", async () => {
    const token = await embedToken(license.customer_id);
    const path = `/v1/account/licenses/${license.id}/renew`;
    const connection = await api(
      world.seller.admin,
      "PUT",
      `/v1/connections/${world.connection}/state`,
      { state: "active", closes_at: "2027-03-31T00:00:00.000000Z" },
    );
    expect(connection.status).toBe(200);
    for (const [end, renewable] of [
      ["2027-03-30T23:59:59.999Z", false],
      [cutoff, false],
      ["2027-03-31T00:00:00.001Z", true],
    ] as const) {
      await env.DB.prepare("UPDATE subscriptions SET current_period_end = ? WHERE license_id = ?")
        .bind(end, license.id)
        .run();
      const account = await api(token, "GET", `/v1/account?brand=${world.brand.slug}`);
      expect(account.body.licenses[0]).toMatchObject({
        renewable,
        renew_blocked_by: renewable ? null : "subscription_active",
      });
      const renewal = await api(token, "POST", path);
      expect(renewal.status, end).toBe(renewable ? 200 : 409);
      if (renewable) expect(renewal.body.url).toMatch(/^https:\/\/sandbox\.polar\.sh\/checkout\//);
      else expect(renewal.body.error.code).toBe("not_renewable");
    }
  });

  it("offers a fresh payment-method link for the Lemon Squeezy subscription that blocks renewal", async () => {
    const token = await embedToken(license.customer_id);
    const result = await createFixtureConnection(world.seller.admin, {
      brand: world.brand.id,
      provider: "lemonsqueezy",
      mode: "sandbox",
      api_key: "lsq_synthetic_payment_method",
      store_id: "123",
    });
    expect(result.status).toBe(200);
    const connectionId = result.body.id as string;
    await env.DB.prepare(
      `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id,
        status, cancel_at_period_end, payment_method, current_period_end)
       VALUES ('sub_paymentmethod', ?, ?, ?, '321', 'past_due', 1, 'paypal', ?)`,
    )
      .bind(world.seller.sellerId, license.id, connectionId, cutoff)
      .run();
    const accountPath = `/v1/account?brand=${world.brand.slug}`;
    const managePath = `/v1/account/licenses/${license.id}/manage`;
    const provider = vi.mocked(fetch);
    const updateUrl =
      "https://billing.example.com/subscription/321/payment-details?signature=fixture";
    const response = (url: string, id = "321") =>
      Response.json({
        data: { id, type: "subscriptions", attributes: { urls: { update_payment_method: url } } },
      });
    const initialCalls = provider.mock.calls.length;
    const account = await api(token, "GET", accountPath);
    expect(account.body.licenses[0]).toMatchObject({
      renewable: false,
      renew_blocked_by: "past_due",
      subscription: { status: "past_due", manageable: true },
    });
    expect(account.text).not.toContain(updateUrl);
    expect(await api(null, "POST", managePath)).toMatchObject({ status: 401 });
    expect(await api(await embedToken(other.customer_id), "POST", managePath)).toMatchObject({
      status: 404,
    });
    expect(provider.mock.calls).toHaveLength(initialCalls);

    const log = vi.spyOn(console, "log");
    const errorLog = vi.spyOn(console, "error");
    try {
      for (const link of [updateUrl, `${updateUrl}-new`]) {
        provider.mockImplementationOnce(async () => response(link));
        const managed = await api(token, "POST", managePath);
        expect(managed).toMatchObject({ status: 200, body: { url: link } });
        expect(managed.headers.get("Cache-Control")).toBe("no-store");
        expect(provider).toHaveBeenLastCalledWith(
          "https://api.lemonsqueezy.com/v1/subscriptions/321",
          expect.objectContaining({
            headers: expect.objectContaining({
              Authorization: "Bearer lsq_synthetic_payment_method",
            }),
          }),
        );
      }
      for (const badResponse of [
        () => new Response("{}", { status: 404 }),
        () => Response.json({ data: null }),
        () => response(updateUrl, "other"),
        () => response("javascript:void(0)"),
        () => new Response(`not-json ${updateUrl}`),
      ]) {
        provider.mockImplementationOnce(async () => badResponse());
        const failed = await api(token, "POST", managePath);
        expect(failed).toMatchObject({ status: 502, body: { error: { code: "provider_error" } } });
        expect(failed.text).not.toContain(updateUrl);
      }
      provider.mockRejectedValueOnce(new Error(`network error ${updateUrl}`));
      expect(await api(token, "POST", managePath)).toMatchObject({
        status: 502,
        body: { error: { code: "provider_error" } },
      });
      expect(JSON.stringify([log.mock.calls, errorLog.mock.calls])).not.toContain(
        "signature=fixture",
      );
    } finally {
      log.mockRestore();
      errorLog.mockRestore();
    }

    const portalUrl = "https://billing.example.com/billing?signature=portal-fixture";
    await env.DB.batch([
      env.DB.prepare("UPDATE subscriptions SET status = 'ended' WHERE connection_id = ?").bind(
        world.connection,
      ),
      env.DB.prepare(
        "UPDATE subscriptions SET status = 'active', cancel_at_period_end = 0 WHERE id = 'sub_paymentmethod'",
      ),
    ]);
    expect((await api(token, "GET", accountPath)).body.licenses[0]).toMatchObject({
      subscription: { status: "active", manageable: true },
    });
    provider.mockImplementationOnce(async () =>
      Response.json({
        data: {
          id: "321",
          type: "subscriptions",
          attributes: {
            urls: { customer_portal: portalUrl, update_payment_method: updateUrl },
          },
        },
      }),
    );
    expect(await api(token, "POST", managePath)).toMatchObject({
      status: 200,
      body: { url: portalUrl },
    });
    await env.DB.batch([
      env.DB.prepare("UPDATE subscriptions SET status = 'active' WHERE connection_id = ?").bind(
        world.connection,
      ),
      env.DB.prepare(
        "UPDATE subscriptions SET status = 'past_due', cancel_at_period_end = 1 WHERE id = 'sub_paymentmethod'",
      ),
    ]);

    await api(world.seller.admin, "PUT", `/v1/connections/${connectionId}/state`, {
      state: "closed",
    });
    expect((await api(token, "GET", accountPath)).body.licenses[0]).toMatchObject({
      renewable: false,
      renew_blocked_by: "past_due",
      subscription: { status: "active", manageable: true },
    });
    expect(await api(token, "POST", managePath)).toMatchObject({
      status: 200,
      body: { url: "https://sandbox.polar.sh/portal/session_1" },
    });

    expect(
      await api(world.seller.admin, "PUT", `/v1/connections/${connectionId}/state`, {
        state: "closed",
        closes_at: "2020-01-01T00:00:00Z",
      }),
    ).toMatchObject({ status: 200 });
    expect((await api(token, "GET", accountPath)).body.licenses[0]).toMatchObject({
      renewable: false,
      renew_blocked_by: "subscription_active",
    });
    await env.DB.prepare(
      "UPDATE subscriptions SET status = 'ended' WHERE external_subscription_id = 'sub_acc1' AND license_id = ?",
    )
      .bind(license.id)
      .run();
    expect((await api(token, "GET", accountPath)).body.licenses[0]).toMatchObject({
      renewable: true,
      renew_blocked_by: null,
    });
    expect(await api(token, "POST", `/v1/account/licenses/${license.id}/renew`)).toMatchObject({
      status: 200,
      body: { url: expect.stringMatching(/^https:\/\/sandbox\.polar\.sh\/checkout\//) },
    });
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
    const before = sent.length;
    const res = await post("/app/sign-in", { email }, { Origin: app }, app);
    expect(res.body).toEqual({ sent: true });
    const mail = await sentAfter(before);
    expect(mail.from).toEqual({ email: env.EMAIL_FROM, name: "Ownkey" });
    expect(mail.replyTo).toBeUndefined();
    const link = /https:\/\/\S+/.exec(mail.text ?? "")?.[0] as string;
    expect(new URL(link).origin).toBe(app);
    const asked = res.headers.get("set-cookie") ?? "";
    expect(asked).toMatch(
      /^ownkey_link=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Path=\/app; Max-Age=3600$/,
    );
    const headers = { Origin: app, Cookie: asked.split(";")[0] as string };
    const session = await post("/app/session", { code: codeOf(link) }, headers, app);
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

  it("rule-17: names the account before a link signs in a browser that did not ask for it", async () => {
    const [mine, other] = ["mine@example.com", "other@example.com"];
    await seedUser(mine, "owner");
    await seedUser(other, "support");
    const cookie = await cookieFor(mine);
    const linkTo = async (email: string) => {
      await forgetLinks(email);
      const before = sent.length;
      const asked = await post("/app/sign-in", { email }, { Origin: app }, app);
      return {
        code: codeOf(linkIn(await sentAfter(before)).href),
        cookie: asked.headers.get("set-cookie")?.split(";")[0] as string,
      };
    };
    const open = (body: Json, headers: Record<string, string> = {}) =>
      post("/app/session", body, { Origin: app, ...headers }, app);
    const askedForMine = (await linkTo(mine)).cookie;
    const { code } = await linkTo(other);
    const seller = await env.DB.prepare("SELECT name FROM sellers WHERE id = ?")
      .bind(world.seller.sellerId)
      .first<string>("name");
    for (const held of [{}, { Cookie: cookie }, { Cookie: askedForMine }]) {
      const named = await open({ code }, held);
      expect(named.body).toEqual({ signed_in: false, email: other, seller_name: seller });
      expect(named.headers.get("set-cookie")).toBeNull();
    }
    const confirmed = await open({ code, confirmed: true }, { Cookie: cookie });
    expect(confirmed.body).toEqual({ signed_in: true });
    expect(confirmed.headers.get("set-cookie")).toMatch(/^ownkey_session=oku_/);
    expect((await open({ code })).status).toBe(401);

    // A person signed in here with the same address needs no question.
    const again = await linkTo(mine);
    expect((await open({ code: again.code }, { Cookie: cookie })).body).toEqual({
      signed_in: true,
    });
  });

  it("answers the same to an unknown email and refuses a used code", async () => {
    const res = await post("/app/sign-in", { email: "stranger@example.com" }, { Origin: app }, app);
    expect(res.body).toEqual({ sent: true });
    expect(res.headers.get("set-cookie")).toMatch(/^ownkey_link=[0-9a-f]{64};/);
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

  it("a member who is also a customer gets a dashboard link after using up the account links", async () => {
    const email = "member-buyer@example.com";
    const { sellerId } = world.seller;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email) VALUES ('usr_memberbuyer', ?)").bind(email),
      env.DB.prepare(
        "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES ('sus_memberbuyer', ?, 'usr_memberbuyer', 'admin')",
      ).bind(sellerId),
      env.DB.prepare(
        "INSERT INTO customers (id, seller_id, email) VALUES ('cus_memberbuyer', ?, ?)",
      ).bind(sellerId, email),
    ]);
    const links = async () =>
      (
        await env.DB.prepare(
          "SELECT count(customer_id) AS account, count(*) - count(customer_id) AS dashboard FROM emails WHERE template = 'login_link' AND \"to\" = ?",
        )
          .bind(email)
          .all<Json>()
      ).results[0];
    for (let i = 1; i <= 3; i++) {
      await post("/v1/account/sign-in-links", { brand: world.brand.slug, email });
      await vi.waitFor(async () => expect(await links()).toEqual({ account: i, dashboard: 0 }));
    }
    for (let i = 1; i <= 4; i++) {
      await post("/app/sign-in", { email }, { Origin: app }, app);
      await vi.waitFor(async () =>
        expect(await links()).toEqual({ account: 3, dashboard: Math.min(i, 3) }),
      );
    }
    await post("/v1/account/sign-in-links", { brand: world.brand.slug, email });
    await new Promise((r) => setTimeout(r, 300));
    expect(await links()).toEqual({ account: 3, dashboard: 3 });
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

    const before = sent.length;
    const admin = await api(
      secondSeller.admin,
      "POST",
      "/v1/customers/cus_secondstorefront/sign-in-link",
      { brand: slug },
    );
    expect(admin).toMatchObject({ status: 200, body: { sent: true } });
    expect(linkIn(await sentAfter(before)).pathname).toBe(`/account/${secondId}`);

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
