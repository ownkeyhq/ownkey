import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  env,
  getQueueResult,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { type MailMessage, newId } from "@ownkey/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emailQuota } from "../src/email-budget";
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

function countRateLimitedRequests(binding: RateLimit, limit: number) {
  const counts = new Map<string, number>();
  return vi.spyOn(binding, "limit").mockImplementation(async ({ key }) => {
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return { success: count <= limit };
  });
}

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
  return request(exchangePath, JSON.stringify({ code, confirmed: true }), bindings);
}

async function deliver(message: MailMessage, bindings: Env = enabled, attempts = 1) {
  const ctx = createExecutionContext();
  const batch = createMessageBatch(`ownkey-email-${bindings.ENVIRONMENT}`, [
    { id: "signup-mail", timestamp: new Date(), attempts, body: message },
  ]);
  const retry = vi.spyOn(batch.messages[0]!, "retry");
  await worker.queue(batch, bindings, ctx);
  return { ...(await getQueueResult(batch, ctx)), delay: retry.mock.calls[0]?.[0]?.delaySeconds };
}

it("discards a queued synthetic signup email when the Worker cannot send mail", async () => {
  expect((await submit("staging-isolation@example.test")).status).toBe(200);
  const message = queued.at(-1);
  if (!message) throw new Error("signup did not enqueue a message");
  const { EMAIL: _mailer, ...bindings } = enabled;
  const result = await deliver(message, bindings);
  expect(result.explicitAcks).toEqual(["signup-mail"]);
  expect(result.retryMessages).toEqual([]);
  expect(vi.mocked(env.EMAIL.send)).not.toHaveBeenCalled();
});

it("refuses a seller name reserved for Ownkey", async () => {
  const before = queued.length;
  const response = await submit("reserved-name@example.test", "OwnKey Billing");
  expect(response.status).toBe(400);
  expect(queued).toHaveLength(before);
});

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
      { email, role: "owner", seller_id: row?.seller_id, seller_name: sellerName },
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

  it("names the trial before a link starts it in a browser that did not ask for it", async () => {
    const email = "other-browser@example.test";
    const { code } = await linkFor(email, "Other Browser");
    const open = (cookie: string) =>
      request(exchangePath, JSON.stringify({ code }), enabled, { Cookie: cookie });
    const asked = async (address: string) =>
      (await submit(address)).headers.get("set-cookie")?.split(";")[0] ?? "";
    const named = await open(await asked("someone-else@example.test"));
    expect(await named.json()).toEqual({ signed_in: false, email, seller_name: "Other Browser" });
    expect(named.headers.get("set-cookie")).toBeNull();
    vi.spyOn(env.PUBLIC_IP_LIMIT, "limit").mockResolvedValueOnce({ success: false });
    expect((await open("")).status).toBe(429);
    expect(await account(email)).toBeNull();
    expect(await (await open(await asked(` ${email.toUpperCase()} `))).json()).toEqual({
      signed_in: true,
    });
    expect(await account(email)).toMatchObject({ name: "Other Browser" });
  });

  it("gives the same response for existing users and cannot add a trial to a user created after a link was sent", async () => {
    countRateLimitedRequests(env.SIGNUP_EMAIL_LIMIT, 3);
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
    expect(await (await submit(email)).json()).toEqual({ sent: true });
    expect((await submit(email)).status).toBe(429);
    expect(queued).toHaveLength(1);
    expect((await exchange(code)).status).toBe(401);
    expect((await request(exchangePath, JSON.stringify({ code }))).status).toBe(401);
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

describe("dashboard URLs", () => {
  it.each(["/", "/customers", "/settings/api-keys?id=x"])(
    "serves the dashboard with config at %s with signup disabled",
    async (path) => {
      const response = await request(path, undefined, env);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
      expect(await response.text()).toContain(
        '<script id="ownkey-config" type="application/json">',
      );
    },
  );

  it("keeps the signed-out response as JSON", async () => {
    const response = await request("/app/me", undefined, env);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: "signed_out", message: "Sign in" } });
  });

  it("does not serve the dashboard on the API origin", async () => {
    const response = await request("/customers", undefined, env, {}, env.API_ORIGIN);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it.each(["/health", "/v1/products", "/openapi.json"])(
    "keeps %s on the app origin out of the dashboard",
    async (path) => {
      const response = await request(path, undefined, env);
      expect(response.headers.get("content-type") ?? "").toContain("application/json");
    },
  );

  it("leaves missing assets as 404", async () => {
    const response = await request("/assets/missing.js", undefined, env);
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type") ?? "").not.toContain("text/html");
  });

  it.each(["/signup/", "/signup/confirm/", "/favicon.ico", "/robots.txt", "/x.php"])(
    "returns a JSON 404 at %s with signup disabled",
    async (path) => {
      const response = await request(path, undefined, env);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
    },
  );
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

  it("requires a fresh signup proof for this dashboard before spending the email allowance", async () => {
    const bindings = {
      ...enabled,
      TURNSTILE_SITE_KEY: "public-test",
      TURNSTILE_SECRET: "synthetic",
    };
    const page = await request("/signup", undefined, bindings);
    expect(page.headers.get("Content-Security-Policy")).not.toContain("challenges.cloudflare.com");
    const frame = await request("/link-verification", undefined, bindings);
    expect(frame.headers.get("Content-Security-Policy")).toContain(
      "script-src https://challenges.cloudflare.com",
    );
    expect(frame.headers.get("Content-Security-Policy")).toContain(
      "frame-src https://challenges.cloudflare.com",
    );
    const html = await page.text();
    expect(html).toContain('"turnstile_site_key":"public-test"');
    expect(html).not.toContain(bindings.TURNSTILE_SECRET);
    const email = "new-seller@example.test";
    const ip = clientIp();
    const send = (token: string) =>
      request(requestPath, JSON.stringify({ email, seller_name: "Studio" }), bindings, {
        "CF-Connecting-IP": ip,
        "X-Ownkey-Turnstile": token,
      });
    const valid = { success: true, action: "seller_signup", hostname: new URL(app).hostname };
    const verify = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ ...valid, hostname: "other.example.test" }))
      .mockResolvedValueOnce(Response.json({ ...valid, action: "seller_signin" }))
      .mockResolvedValueOnce(Response.json(valid, { status: 503 }))
      .mockRejectedValueOnce(new DOMException("Timeout", "TimeoutError"))
      .mockResolvedValueOnce(new Response("invalid json"))
      .mockResolvedValueOnce(Response.json(valid))
      .mockResolvedValueOnce(
        Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] }),
      );
    const allowance = countRateLimitedRequests(env.SIGNUP_EMAIL_LIMIT, 1);
    const db = vi.spyOn(env.DB, "prepare");
    vi.spyOn(env.SIGNUP_IP_LIMIT, "limit")
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValue({ success: true });
    expect((await send("limited")).status).toBe(429);
    expect(await (await send("")).json()).toMatchObject({
      error: { code: "verification_required" },
    });
    expect((await send("x".repeat(2049))).status).toBe(403);
    expect(verify).not.toHaveBeenCalled();
    for (const token of ["foreign", "signin", "unavailable", "timeout", "malformed"]) {
      expect(await (await send(token)).json()).toMatchObject({
        error: { code: "verification_failed" },
      });
    }
    expect(db).not.toHaveBeenCalled();
    expect(allowance).not.toHaveBeenCalled();
    expect(await (await send("proof")).json()).toEqual({ sent: true });
    const [url, init] = verify.mock.calls.at(-1) ?? [];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(init?.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      secret: bindings.TURNSTILE_SECRET,
      response: "proof",
      remoteip: ip,
    });
    expect((await send("proof")).status).toBe(403);
    expect(queued).toHaveLength(1);
    expect((await exchange("invalid", bindings)).status).toBe(401);
  });

  it("limits link requests independently by connection IP and canonical email", async () => {
    const ipLimit = countRateLimitedRequests(env.SIGNUP_IP_LIMIT, 10);
    const emailLimit = countRateLimitedRequests(env.SIGNUP_EMAIL_LIMIT, 3);
    vi.spyOn(env.PUBLIC_IP_LIMIT, "limit").mockResolvedValue({ success: false });
    vi.spyOn(env.PUBLIC_KEY_LIMIT, "limit").mockResolvedValue({ success: false });
    const send = (ip: string, email: string) =>
      request(requestPath, JSON.stringify({ email, seller_name: "Limit test" }), enabled, {
        "CF-Connecting-IP": ip,
        "X-Forwarded-For": clientIp(),
      });
    const firstIp = clientIp();
    const secondIp = clientIp();
    const email = "limited@example.test";
    expect((await send(firstIp, email)).status).toBe(200);
    expect((await send(secondIp, email)).status).toBe(200);
    expect((await send(clientIp(), email)).status).toBe(200);
    const refused = await send(clientIp(), `  ${email.toUpperCase()}  `);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: "rate_limited" } });
    const emailKeys = emailLimit.mock.calls.map(([input]) => input.key);
    expect(emailKeys).toEqual(Array(4).fill(expect.stringMatching(/^[0-9a-f]{32}$/)));
    expect(new Set(emailKeys).size).toBe(1);
    expect(ipLimit.mock.calls[0]?.[0].key).toMatch(/^[0-9a-f]{32}$/);
    expect(ipLimit.mock.calls[0]?.[0].key).not.toBe(ipLimit.mock.calls[1]?.[0].key);
    for (let i = 0; i < 9; i++) {
      expect((await send(firstIp, `other-${i}@example.test`)).status).toBe(200);
    }
    expect((await send(firstIp, "fresh@example.test")).status).toBe(429);
    expect((await send(secondIp, "fresh@example.test")).status).toBe(200);
    expect(queued).toHaveLength(13);
  });

  it.each(["SIGNUP_IP_LIMIT", "SIGNUP_EMAIL_LIMIT"] as const)(
    "refuses a link without %s even when signup is enabled",
    async (binding) => {
      const bindings = { ...enabled };
      Reflect.deleteProperty(bindings, binding);
      const response = await request(
        requestPath,
        JSON.stringify({ email: "unconfigured@example.test", seller_name: "Limit test" }),
        bindings,
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: { code: "misconfigured" } });
      expect(queued).toHaveLength(0);
    },
  );

  it("continues to rate-limit confirmation through the public IP bucket", async () => {
    vi.spyOn(env.PUBLIC_IP_LIMIT, "limit").mockResolvedValueOnce({ success: false });
    expect((await exchange("invalid")).status).toBe(429);
    expect((await exchange("invalid")).status).toBe(401);
    expect(queued).toHaveLength(0);
  });

  it.each([0, 185])(
    "retries signup after the burst with a %s-second initial queue delay",
    async (lag) => {
      let now = Date.now();
      const start = now;
      vi.setSystemTime(now);
      await submit(`busy-${lag}@example.test`);
      const message = queued[0];
      if (!message) throw new Error("Expected signup mail");
      const quota = emailQuota(env);
      await runInDurableObject(quota, (counter) => {
        for (let i = 0; i < 30; i++) counter.reserve("signup");
      });
      try {
        expect(await quota.reserve("critical")).toBe(true);
        now += lag * 1000;
        for (let attempt = 1; attempt <= 6; attempt++) {
          // A queue stall starts just after the previous seven-minute retry would have run.
          if (lag && now > start + 615_000) now = start + 905_000;
          vi.setSystemTime(now);
          const result = await deliver(message, enabled, attempt);
          if (result.explicitAcks.length) break;
          expect(env.EMAIL.send).not.toHaveBeenCalled();
          if (!result.delay) throw new Error("Missing retry delay");
          now += result.delay * 1000;
        }
        expect(env.EMAIL.send).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        await runInDurableObject(quota, (_, state) => state.storage.deleteAll());
      }
    },
  );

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
    const name = "Concurrent trial test";
    const first = await linkFor(email, name);
    const second = await linkFor(email, name);
    await env.DB.prepare("UPDATE seller_signup_links SET email = ? WHERE id = ?")
      .bind(`  ${email.toUpperCase()}  `, second.id)
      .run();
    const attempts = await Promise.all([first, second, first].map(({ code }) => exchange(code)));
    expect(attempts.map((res) => res.status).sort()).toEqual([200, 401, 401]);
    const row = await account(email);
    expect(row?.role).toBe("owner");
    expect(
      await env.DB.prepare("SELECT count(*) AS total FROM sessions WHERE subject_id = ?")
        .bind(row?.user_id)
        .first(),
    ).toEqual({ total: 1 });
    expect(
      await env.DB.prepare("SELECT count(*) AS total FROM sellers WHERE name = ?")
        .bind(name)
        .first(),
    ).toEqual({ total: 1 });
  });
});
