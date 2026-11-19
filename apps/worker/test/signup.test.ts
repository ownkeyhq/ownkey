import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  env,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { type MailMessage, newId } from "@ownkey/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { clientIp } from "./helpers";

const app = "https://app-staging.ownkey.dev";
const requestPath = "/app/sign-up";
const exchangePath = "/app/sign-up/session";
const dayMs = 24 * 60 * 60 * 1000;
const enabled = {
  ...env,
  SELLER_SIGNUP_ENABLED: "true",
  DOWNLOAD_HMAC_KEY: "",
  EMAIL_FROM: "shared@mailer.example",
};
const queued: MailMessage[] = [];

beforeEach(() => {
  queued.length = 0;
  vi.spyOn(env.EMAIL_QUEUE, "send").mockImplementation(async (message) => {
    queued.push(message as MailMessage);
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
  });
  vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "synthetic-message" });
});
afterEach(() => vi.restoreAllMocks());

async function request(
  path: string,
  body?: string,
  bindings = enabled,
  headers: Record<string, string> = {},
  host = app,
) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${host}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: host,
        "CF-Connecting-IP": clientIp(),
        ...headers,
      },
      body: body ?? null,
    }),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function submit(email: string, seller_name = "Example Seller") {
  return request(requestPath, JSON.stringify({ email, seller_name }));
}

function exchange(code: string, bindings = enabled) {
  return request(exchangePath, JSON.stringify({ code }), bindings);
}

async function deliver(message: MailMessage, bindings = enabled) {
  const ctx = createExecutionContext();
  const batch = createMessageBatch(`ownkey-email-${bindings.ENVIRONMENT}`, [
    { id: "signup-mail", timestamp: new Date(), attempts: 1, body: message },
  ]);
  await worker.queue(batch, bindings, ctx);
  return getQueueResult(batch, ctx);
}

async function linkFor(email: string, name?: string) {
  expect(await (await submit(email, name)).json()).toEqual({ sent: true });
  const message = queued.at(-1);
  if (!message || !("signupId" in message)) throw new Error("Expected signup mail");
  await deliver(message);
  const mail = vi.mocked(env.EMAIL.send).mock.calls.at(-1)?.[0];
  if (!mail || !("text" in mail)) throw new Error("Expected rendered signup mail");
  expect(mail.from).toEqual({ email: enabled.EMAIL_FROM, name: "Ownkey" });
  expect(mail.replyTo).toBeUndefined();
  const url = new URL(/https:\/\/\S+/.exec(mail.text ?? "")?.[0] ?? "");
  const code = new URLSearchParams(url.hash.slice(1)).get("ownkey_code") ?? "";
  return { url, code, id: message.signupId, message };
}

async function account(email: string) {
  return env.DB.prepare(
    `SELECT u.id AS user_id, s.id AS seller_id, su.role, s.name, s.plan, s.created_at, s.trial_ends_at
     FROM users u JOIN seller_users su ON su.user_id = u.id JOIN sellers s ON s.id = su.seller_id
     WHERE u.email = ?`,
  )
    .bind(email)
    .first<{
      user_id: string;
      seller_id: string;
      role: string;
      name: string;
      plan: string | null;
      created_at: string;
      trial_ends_at: string;
    }>();
}

describe("rule-17: seller signup links", () => {
  it("uses a fragment and starts a 14-day trial with one owner and a dashboard cookie", async () => {
    const email = "short-trial@example.test";
    const sellerName = "商".repeat(120);
    const { url, id, code, message } = await linkFor(email.toUpperCase(), sellerName);
    expect(url.origin).toBe(app);
    expect(url.pathname).toBe("/signup/confirm");
    expect(url.search).toBe("");
    expect(code).toMatch(/^okr_[0-9a-hjkmnp-tv-z]{32}$/);
    expect(message).toEqual({ signupId: id, sealedLink: expect.stringMatching(/^v1\./) });
    expect(JSON.stringify(message)).not.toContain(code);
    const pending = await env.DB.prepare(
      "SELECT email, hash, used_at, sent_at FROM seller_signup_links WHERE id = ?",
    )
      .bind(id)
      .first();
    expect(pending).toMatchObject({
      email,
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      used_at: null,
      sent_at: expect.any(String),
    });
    expect((await request("/app/session", JSON.stringify({ code }), env)).status).toBe(401);
    expect(await account(email)).toBeNull();
    const page = await request(url.pathname);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('"signup_enabled":true');

    const result = await exchange(code, { ...enabled, CREDENTIALS_KEY: "" });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual({ signed_in: true });
    const setCookie = result.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(
      /^ownkey_session=oku_[0-9a-z]{32}; HttpOnly; Secure; SameSite=Lax; Path=\/app; Max-Age=\d+$/,
    );
    const row = await account(email);
    expect(row).toMatchObject({ name: sellerName, role: "owner", plan: null });
    expect(Date.parse(row?.trial_ends_at ?? "") - Date.parse(row?.created_at ?? "")).toBe(
      14 * dayMs,
    );
    const cookie = setCookie.split(";")[0] ?? "";
    expect(await (await request("/app/me", undefined, enabled, { Cookie: cookie })).json()).toEqual(
      { email, role: "owner", seller_id: row?.seller_id },
    );

    const brand = await request(
      "/app/ops/brands.create",
      JSON.stringify({
        slug: "first-brand",
        name: "First Brand",
      }),
      env,
      { Cookie: cookie },
    );
    expect(brand.status).toBe(200);
    expect(
      await env.DB.prepare("SELECT slug, seller_id FROM brands WHERE slug = 'first-brand'").first(),
    ).toEqual({ slug: "first-brand", seller_id: row?.seller_id });
    expect(
      await env.DB.prepare("SELECT id FROM api_keys WHERE seller_id = ?")
        .bind(row?.seller_id)
        .first(),
    ).toBeNull();
    const firstKey = await request(
      "/app/ops/apiKeys.create",
      JSON.stringify({ name: "First key", scope: "read" }),
      env,
      { Cookie: cookie },
    );
    expect(firstKey.status).toBe(200);
    expect(firstKey.headers.get("cache-control")).toBe("no-store");
    expect(await firstKey.json()).toMatchObject({
      name: "First key",
      scope: "read",
      key: expect.stringMatching(/^ok_test_/),
    });
    expect((await exchange(code)).status).toBe(401);
  });

  it("gives the same response for existing users and cannot add a trial to a user created after a link was sent", async () => {
    const email = "already-a-member@example.test";
    const { code } = await linkFor(email);
    const sellerId = newId("sel");
    const userId = newId("usr");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(userId, email),
      env.DB.prepare("INSERT INTO sellers (id, name) VALUES (?, 'Existing')").bind(sellerId),
      env.DB.prepare(
        "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'support')",
      ).bind(newId("sus"), sellerId, userId),
    ]);
    const existing = await submit(email.toUpperCase());
    expect(existing.status).toBe(200);
    expect(await existing.json()).toEqual({ sent: true });
    expect(queued).toHaveLength(1);
    expect((await exchange(code)).status).toBe(401);
    expect(await account(email)).toMatchObject({
      seller_id: sellerId,
      role: "support",
      trial_ends_at: null,
    });
    expect(
      await env.DB.prepare("SELECT id FROM sessions WHERE subject_id = ?").bind(userId).first(),
    ).toBeNull();
  });

  it("refuses a code at expiry, uses no GET exchange, and prunes the expired link", async () => {
    const email = "expired-trial@example.test";
    const { code, id } = await linkFor(email);
    const ttl = await env.DB.prepare(
      "SELECT (unixepoch(expires_at) - unixepoch(created_at)) AS seconds FROM seller_signup_links WHERE id = ?",
    )
      .bind(id)
      .first();
    expect(ttl).toEqual({ seconds: 900 });
    await env.DB.prepare("UPDATE seller_signup_links SET expires_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), id)
      .run();
    expect((await request(`${exchangePath}?code=${code}`)).status).toBe(404);
    expect((await exchange(code)).status).toBe(401);
    expect(await account(email)).toBeNull();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "*/10 * * * *" }), env, ctx);
    expect(
      await env.DB.prepare("SELECT id FROM seller_signup_links WHERE id = ?").bind(id).first(),
    ).toBeNull();
  });
});

describe("seller signup failure paths", () => {
  it.each(["", "{", "null", JSON.stringify({ email: "wrong", seller_name: " " })])(
    "refuses an invalid request body %#",
    async (body) => {
      expect((await request(requestPath, body)).status).toBe(400);
      expect(queued).toHaveLength(0);
    },
  );

  it("refuses a body over one megabyte without queuing an email", async () => {
    expect(
      (await request(requestPath, JSON.stringify({ seller_name: "x".repeat(1_000_000) }))).status,
    ).toBe(413);
    expect(queued).toHaveLength(0);
  });

  it("rejects wrong hosts and origins and leaves production disabled", async () => {
    const production = {
      ...env,
      ENVIRONMENT: "production",
      API_ORIGIN: "https://api.ownkey.dev",
      APP_ORIGIN: "https://app.ownkey.dev",
    };
    const body = JSON.stringify({ email: "closed@example.test", seller_name: "Closed" });
    expect(
      (await request("/signup", undefined, production, {}, production.APP_ORIGIN)).status,
    ).toBe(404);
    expect(
      (await request("/signup/confirm", undefined, production, {}, production.APP_ORIGIN)).status,
    ).toBe(404);
    expect((await request(requestPath, body, production, {}, production.APP_ORIGIN)).status).toBe(
      404,
    );
    expect((await request(exchangePath, body, production, {}, production.APP_ORIGIN)).status).toBe(
      404,
    );
    expect(
      (await request(requestPath, body, enabled, { Origin: "https://other.example" })).status,
    ).toBe(404);
    expect(
      (await request(requestPath, body, enabled, { Origin: app }, env.API_ORIGIN)).status,
    ).toBe(404);
    expect((await request(exchangePath, body, enabled, { Origin: "null" })).status).toBe(404);
    expect(
      (await request("/signup", undefined, { ...enabled, SELLER_SIGNUP_ENABLED: "TRUE" })).status,
    ).toBe(404);
    expect(
      await (await request("/", undefined, production, {}, production.APP_ORIGIN)).text(),
    ).toContain('"signup_enabled":false');
    expect(queued).toHaveLength(0);
    expect(
      (await deliver({ signupId: newId("sgn"), sealedLink: "unused" }, production)).explicitAcks,
    ).toEqual(["signup-mail"]);
    expect(vi.mocked(env.EMAIL.send)).not.toHaveBeenCalled();
  });

  it("uses the existing limiter for the signup address and client IP", async () => {
    vi.spyOn(env.PUBLIC_IP_LIMIT, "limit").mockResolvedValueOnce({ success: false });
    expect((await submit("limited@example.test")).status).toBe(429);
    vi.spyOn(env.PUBLIC_KEY_LIMIT, "limit").mockResolvedValueOnce({ success: false });
    expect((await submit("limited@example.test")).status).toBe(429);
    expect(queued).toHaveLength(0);
  });

  it("recovers from a failed enqueue and retries a temporary email delivery failure", async () => {
    const email = "queue-retry@example.test";
    vi.mocked(env.EMAIL_QUEUE.send).mockRejectedValueOnce(new Error("synthetic queue failure"));
    const result = await submit(email);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ sent: true });
    expect(
      await env.DB.prepare("SELECT id FROM seller_signup_links WHERE email = ?")
        .bind(email)
        .first(),
    ).toBeNull();
    expect((await submit(email)).status).toBe(200);
    const message = queued[0];
    if (!message || !("signupId" in message)) throw new Error("Expected signup mail");
    vi.mocked(env.EMAIL.send).mockRejectedValueOnce(new Error("synthetic send failure"));
    expect((await deliver(message)).retryMessages).toHaveLength(1);
    expect((await deliver(message)).explicitAcks).toEqual(["signup-mail"]);
    expect((await deliver(message)).explicitAcks).toEqual(["signup-mail"]);
    expect(vi.mocked(env.EMAIL.send)).toHaveBeenCalledTimes(2);
    expect(
      await env.DB.prepare("SELECT sent_at, sending_at FROM seller_signup_links WHERE id = ?")
        .bind(message.signupId)
        .first(),
    ).toEqual({ sent_at: expect.any(String), sending_at: null });
  });

  it("leaves no partial signup when session insertion fails and lets the same link retry", async () => {
    const email = "rolled-back@example.test";
    const { code, id } = await linkFor(email, "Rollback Seller");
    await env.DB.prepare(
      "CREATE TRIGGER reject_signup_test_session BEFORE INSERT ON sessions WHEN NEW.kind = 'user' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END",
    ).run();
    try {
      const failed = await exchange(code);
      expect(failed.status).toBe(500);
      expect(failed.headers.get("set-cookie")).toBeNull();
      expect(
        await env.DB.batch([
          env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email),
          env.DB.prepare("SELECT id FROM sellers WHERE name = 'Rollback Seller'"),
        ]).then((results) => results.map((item) => item.results)),
      ).toEqual([[], []]);
      expect(
        await env.DB.prepare("SELECT used_at FROM seller_signup_links WHERE id = ?")
          .bind(id)
          .first(),
      ).toEqual({ used_at: null });
    } finally {
      await env.DB.prepare("DROP TRIGGER reject_signup_test_session").run();
    }
    expect((await exchange(code)).status).toBe(200);
  });

  it("creates one session when two links for the same email and a replay arrive together", async () => {
    const email = "concurrent-trial@example.test";
    const first = await linkFor(email);
    const second = await linkFor(email.toUpperCase());
    const attempts = await Promise.all([first, second, first].map(({ code }) => exchange(code)));
    expect(attempts.map((res) => res.status).sort()).toEqual([200, 401, 401]);
    const row = await account(email);
    expect(row?.role).toBe("owner");
    expect(
      await env.DB.prepare("SELECT count(*) AS total FROM sessions WHERE subject_id = ?")
        .bind(row?.user_id)
        .first(),
    ).toEqual({ total: 1 });
  });
});
