import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  env,
  getQueueResult,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { type MailMessage, newId, newLicenseKey } from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emailQuota } from "../src/email-budget";
import worker from "../src/index";
import { explore } from "./explore";
import { api, createFixtureConnection, origin } from "./helpers";
import {
  drain,
  subscription as lemonSubscription,
  post,
  webhookBody,
  webhookSecret,
} from "./lemonsqueezy";
import {
  deliverPolar,
  event,
  type PolarWorld,
  seedPolarWorld,
  sharedEmailFrom,
  subscription,
} from "./polar";

const runAt = Date.parse("2030-12-02T03:00:00.000Z");
const day = 86_400_000;
const paidUntil = "2031-01-01T00:00:00.000Z";
const expiredOn = "2030-12-01T23:59:59.999Z";
const cutoff = "2030-12-31T00:00:00.000Z";
const cron = "0 3 * * *";

beforeEach(() => vi.setSystemTime(runAt));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function seedLicense(
  world: PolarWorld,
  options: { until?: string | null; disabled?: boolean; plan?: string; edd?: string } = {},
) {
  const { sellerId } = world.seller;
  const license = newId("lic");
  const customer = newId("cus");
  const key = newLicenseKey("TST");
  const to = `${customer}@example.test`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customer,
      sellerId,
      to,
    ),
    env.DB.prepare(
      `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id,
         paid_until, disabled_at, locked_renewal_amount, locked_renewal_currency, source, activation_limit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 3900, 'USD', ?, 1)`,
    ).bind(
      license,
      sellerId,
      key,
      key,
      world.product.id,
      options.plan ?? world.plan.id,
      customer,
      options.until === undefined ? paidUntil : options.until,
      options.disabled ? new Date(runAt).toISOString() : null,
      options.edd ? "edd" : "manual",
    ),
    ...(options.edd
      ? [
          env.DB.prepare(
            `INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id)
         VALUES (?, ?, ?, 'edd-license', '123', ?)`,
          ).bind(newId("xrf"), sellerId, options.edd, license),
        ]
      : []),
  ]);
  return { license, key, to, customer };
}

async function subscribe(
  world: PolarWorld,
  license: string,
  options: {
    connection?: string;
    status?: string;
    cancel?: boolean;
    end?: string;
    externalId?: string;
  } = {},
) {
  const id = newId("sub");
  await env.DB.prepare(
    `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id,
       status, cancel_at_period_end, current_period_end)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      world.seller.sellerId,
      license,
      options.connection ?? world.connection,
      options.externalId ?? id,
      options.status ?? "active",
      options.cancel ? 1 : 0,
      options.end ?? paidUntil,
    )
    .run();
  return id;
}

async function tick(time = runAt, schedule = cron) {
  await worker.scheduled(
    createScheduledController({ cron: schedule, scheduledTime: time }),
    env,
    createExecutionContext(),
  );
}

async function rows(world: PolarWorld) {
  const { results } = await env.DB.prepare(
    "SELECT id, license_id, template, dedupe_key, status FROM emails WHERE seller_id = ? ORDER BY dedupe_key",
  )
    .bind(world.seller.sellerId)
    .all<{
      id: string;
      license_id: string;
      template: string;
      dedupe_key: string;
      status: string;
    }>();
  return results;
}

const publish = () => vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
const outbox = () =>
  vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "synthetic-email" });

function publishedIds(queue: ReturnType<typeof publish>, emails: readonly { id: string }[]) {
  const ids = new Set(emails.map(({ id }) => id));
  return queue.mock.calls
    .flatMap(([batch]) => Array.from(batch, ({ body }) => body as MailMessage))
    .flatMap((body) => ("emailId" in body && ids.has(body.emailId) ? [body.emailId] : []))
    .sort();
}

async function deliver(body: MailMessage, attempts = 1) {
  const batch = createMessageBatch("ownkey-email-staging", [
    {
      id: "synthetic-message",
      timestamp: Date.now(),
      attempts,
      body,
    },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(batch, { ...env, EMAIL_FROM: sharedEmailFrom }, ctx);
  return getQueueResult(batch, ctx);
}

it("selects the UTC windows and skips licenses the buyer cannot renew", async () => {
  const world = await seedPolarWorld();
  const otherSeller = await seedPolarWorld();
  const otherLicense = await seedLicense(otherSeller);
  const queue = publish();
  await env.DB.prepare("UPDATE connections SET closes_at = ? WHERE id = ?")
    .bind(cutoff, world.lsConnection)
    .run();
  const lifetime = newId("pln");
  await env.DB.prepare(
    "INSERT INTO plans (id, seller_id, product_id, name) VALUES (?, ?, ?, 'Lifetime')",
  )
    .bind(lifetime, world.seller.sellerId, world.product.id)
    .run();
  const edd = newId("con");
  await env.DB.prepare(
    `INSERT INTO connections (id, seller_id, brand_id, provider, mode, external_store_id, credentials)
     VALUES (?, ?, ?, 'edd', 'live', 'https://edd.example.test', 'synthetic-credentials')`,
  )
    .bind(edd, world.seller.sellerId, world.brand.id)
    .run();

  const expected: string[] = [];
  for (const [template, until] of [
    ["renew_reminder_30", paidUntil],
    ["license_expired", expiredOn],
  ] as const) {
    const add = async () => {
      const { license } = await seedLicense(world, { until });
      expected.push(`${template}:${license}:${until}`);
      return license;
    };
    await add();
    await subscribe(world, await add(), { cancel: true });
    await subscribe(world, await add(), { connection: world.lsConnection });

    await seedLicense(world, { until, disabled: true });
    await seedLicense(world, { until, plan: lifetime });
    if (template === "renew_reminder_30") await seedLicense(world, { until, edd });
    for (const status of ["active", "past_due", "paused"]) {
      const { license } = await seedLicense(world, { until });
      await subscribe(world, license, { status });
    }
    const { license: beforeCutoff } = await seedLicense(world, { until });
    await subscribe(world, beforeCutoff, { connection: world.lsConnection, end: cutoff });
    const { license: mixed } = await seedLicense(world, { until });
    await subscribe(world, mixed, { connection: world.lsConnection });
    await subscribe(world, mixed);
  }
  for (const until of [
    null,
    "2030-11-27T23:59:59Z",
    "2030-12-10T00:00:00Z",
    "2030-12-28T23:59:59Z",
    "2031-01-02T00:00:00Z",
  ]) {
    await seedLicense(world, { until });
  }
  await tick(runAt, "*/10 * * * *");
  expect(await rows(world)).toEqual([]);
  await Promise.all([tick(), tick()]);
  await tick();
  const notices = await rows(world);
  const otherNotices = await rows(otherSeller);
  expect(notices.map(({ dedupe_key }) => dedupe_key)).toEqual(expected.sort());
  expect(publishedIds(queue, notices)).toEqual(notices.map(({ id }) => id).sort());
  expect(otherNotices.map(({ dedupe_key }) => dedupe_key)).toEqual([
    `renew_reminder_30:${otherLicense.license}:${paidUntil}`,
  ]);
  expect(publishedIds(queue, otherNotices)).toEqual(otherNotices.map(({ id }) => id));
});

it.each(["usage_daily", "emails"])(
  "keeps the other daily job running when %s fails",
  async (table) => {
    const world = await seedPolarWorld();
    const { sellerId } = world.seller;
    const { license } = await seedLicense(world);
    publish();
    const message = "synthetic daily write failure";
    await env.DB.prepare(
      `CREATE TRIGGER fail_daily_job BEFORE INSERT ON ${table}
     BEGIN SELECT RAISE(ABORT, '${message}'); END`,
    ).run();
    try {
      await expect(tick()).rejects.toThrow(message);
      expect(await rows(world)).toEqual(
        table === "emails"
          ? []
          : [expect.objectContaining({ license_id: license, template: "renew_reminder_30" })],
      );
      const usage = await env.DB.prepare(
        "SELECT valid_licenses FROM usage_daily WHERE seller_id = ?",
      )
        .bind(sellerId)
        .first("valid_licenses");
      expect(usage).toBe(table === "usage_daily" ? null : 1);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_daily_job").run();
    }
  },
);

it("records daily usage when the notice job cannot build its context", async () => {
  const { sellerId } = (await seedPolarWorld()).seller;
  const controller = createScheduledController({ cron, scheduledTime: runAt });
  await expect(worker.scheduled(controller, { ...env, CREDENTIALS_KEY: "" })).rejects.toThrow(
    "The server is missing a required secret",
  );
  const usage = await env.DB.prepare("SELECT valid_licenses FROM usage_daily WHERE seller_id = ?")
    .bind(sellerId)
    .first("valid_licenses");
  expect(usage).toBe(0);
});

it.each([
  { days: 1, templates: ["license_expired", "renew_reminder_30"] },
  { days: 2, templates: ["license_expired", "renew_reminder_30"] },
  { days: 3, templates: ["license_expired", "renew_reminder_30"] },
  { days: 4, templates: [] },
] as const)(
  "catches up missed notices within the UTC windows (delay: $days days)",
  async ({ days, templates }) => {
    const world = await seedPolarWorld();
    const queue = publish();
    const reminder = await seedLicense(world);
    const expired = await seedLicense(world, { until: expiredOn });
    const keys = {
      license_expired: `license_expired:${expired.license}:${expiredOn}`,
      renew_reminder_30: `renew_reminder_30:${reminder.license}:${paidUntil}`,
    };
    const late = runAt + days * day;

    vi.setSystemTime(late);
    await tick(late);
    const queued = await rows(world);
    expect(queued.map(({ dedupe_key }) => dedupe_key)).toEqual(
      templates.map((template) => keys[template]),
    );
    expect(publishedIds(queue, queued)).toEqual(queued.map(({ id }) => id).sort());

    queue.mockClear();
    await tick(late);
    vi.setSystemTime(late + day);
    await tick(late + day);
    expect(await rows(world)).toEqual(queued);
    expect(publishedIds(queue, queued)).toEqual([]);
  },
);

it("delivers both notices through the shared outbox with a price, masked key and license link", async () => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  const reminder = await seedLicense(world);
  const expired = await seedLicense(world, { until: expiredOn });
  const brandLogo = "https://example.test/brand-logo.png";
  const productLogo = "https://example.test/product-logo.png";
  await env.DB.prepare("UPDATE brands SET logo_url = ? WHERE id = ?")
    .bind(brandLogo, world.brand.id)
    .run();
  await env.DB.prepare("UPDATE connections SET closes_at = ? WHERE id = ?")
    .bind(cutoff, world.lsConnection)
    .run();
  await subscribe(world, reminder.license, { connection: world.lsConnection });
  await tick();
  for (const row of await rows(world)) {
    await env.DB.prepare("UPDATE products SET logo_url = ? WHERE id = ?")
      .bind(row.license_id === reminder.license ? productLogo : null, world.product.id)
      .run();
    await deliver({ emailId: row.id });
    await deliver({ emailId: row.id }, 2);
  }
  expect(send).toHaveBeenCalledTimes(2);
  for (const [fixture, subject, date, fact] of [
    [
      reminder,
      "Renew your license",
      "Your paid period ends on Jan 1, 2031.",
      "Updates until: Jan 1, 2031",
    ],
    [
      expired,
      "Your license expired",
      "Your license ended on Dec 1, 2030.",
      "Updates until: Dec 1, 2030",
    ],
  ] as const) {
    const mail = send.mock.calls
      .map(([value]) => value)
      .find((value) => "to" in value && value.to === fixture.to);
    if (!mail || !("text" in mail)) throw new Error("missing synthetic notice");
    expect(mail).toMatchObject({
      from: { email: sharedEmailFrom, name: "Custom sender name" },
      replyTo: "support@lazyblocks.example",
      subject,
    });
    const accountUrl = `${origin}/account/${world.brand.slug}?license=${fixture.license}`;
    expect(mail.text).toContain(`Renew for $39.00/year\n${accountUrl}`);
    expect(mail.html).toContain(`href="${accountUrl}"`);
    expect(mail.html).toContain(`src="${fixture === reminder ? productLogo : brandLogo}"`);
    expect(mail.text).toContain(`Key: •••• ${fixture.key.slice(-4)}`);
    expect(mail.text).toContain(date);
    expect(mail.text).toContain(fact);
    expect(mail.text).not.toContain(fixture.key);
    if (fixture === reminder) expect(mail.text).toContain("Lemon Squeezy closes on Dec 31, 2030.");
  }
  expect((await rows(world)).map(({ status }) => status)).toEqual(["sent", "sent"]);
});

it.each([
  ["stripe", "Stripe"],
  ["paddle_billing", "Paddle Billing"],
])("names the closing %s provider in the renewal reminder", async (provider, name) => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  const reminder = await seedLicense(world);
  const connection = newId("con");
  await env.DB.prepare(
    `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials, closes_at)
     VALUES (?, ?, ?, ?, 'sandbox', 'fixture', ?)`,
  )
    .bind(connection, world.seller.sellerId, world.brand.id, provider, cutoff)
    .run();
  await subscribe(world, reminder.license, { connection });

  await tick();
  const [notice, ...extra] = await rows(world);
  if (!notice) throw new Error("missing renewal notice");
  expect(notice.template).toBe("renew_reminder_30");
  expect(extra).toEqual([]);
  await deliver({ emailId: notice.id });

  const closing = `${name} closes on Dec 31, 2030.`;
  expect(send).toHaveBeenCalledTimes(1);
  const mail = send.mock.calls[0]?.[0];
  if (!mail || !("text" in mail)) throw new Error("missing synthetic notice");
  expect(mail.to).toBe(reminder.to);
  expect(mail.text).toContain(closing);
  expect(mail.html).toContain(closing);
});

it("recovers both windows after queue publication fails", async () => {
  const world = await seedPolarWorld();
  const queue = publish().mockRejectedValueOnce(new Error("synthetic queue failure"));
  const send = outbox();
  await seedLicense(world);
  await seedLicense(world, { until: expiredOn });
  await expect(tick()).rejects.toThrow("synthetic queue failure");
  const pending = await rows(world);
  expect(pending.map(({ status }) => status)).toEqual(["queued", "queued"]);
  const ids = pending.map(({ id }) => id).sort();
  expect(publishedIds(queue, pending)).toEqual(ids);
  queue.mockClear();
  await tick();
  expect(publishedIds(queue, pending)).toEqual([]);

  vi.setSystemTime(runAt + 11 * 60_000);
  // This cron also polls Polar disputes for every connection the earlier tests created.
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
  await tick(runAt + 11 * 60_000, "*/10 * * * *");
  const recovered = publishedIds(queue, pending);
  expect(recovered).toEqual(ids);
  for (const emailId of recovered) await deliver({ emailId });
  expect(send).toHaveBeenCalledTimes(2);
  expect((await rows(world)).map(({ status }) => status)).toEqual(["sent", "sent"]);
});

it("keeps a throttled reminder through a failed requeue and repeated deferral, then sends once", async () => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  await seedLicense(world);
  await tick();
  const [notice] = await rows(world);
  if (!notice) throw new Error("missing scheduled reminder");
  const message = { emailId: notice.id };
  const quota = emailQuota(env);
  await runInDurableObject(quota, (counter) => {
    for (let i = 0; i < 50; i++) counter.reserve("critical");
  });
  const defer = vi
    .spyOn(env.EMAIL_QUEUE, "send")
    .mockRejectedValueOnce(new Error("synthetic queue failure"))
    .mockResolvedValue(undefined as never);
  expect((await deliver(message)).retryMessages).toHaveLength(1);
  for (const attempt of [2, 1]) {
    expect((await deliver(message, attempt)).explicitAcks).toEqual(["synthetic-message"]);
    expect(defer).toHaveBeenLastCalledWith(message, { delaySeconds: 900 });
    expect((await rows(world))[0]?.status).toBe("queued");
  }
  expect(send).not.toHaveBeenCalled();
  vi.setSystemTime(runAt + 900_000);
  await deliver(message);
  await deliver(message);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await rows(world))[0]?.status).toBe("sent");
  await runInDurableObject(quota, (_, state) => state.storage.deleteAll());
});

it("drops stale notices after a renewal and allows the same template for the new period", async () => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  const { license } = await seedLicense(world, { until: expiredOn });
  await tick();
  const [old] = await rows(world);
  if (!old) throw new Error("missing first period");

  await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
    .bind(paidUntil, license)
    .run();
  await deliver({ emailId: old.id });
  expect(send).not.toHaveBeenCalled();
  expect((await rows(world))[0]?.status).toBe("failed");

  const later = runAt + 31 * day;
  vi.setSystemTime(later);
  await tick(later);
  const next = (await rows(world)).find(({ id }) => id !== old.id);
  if (!next) throw new Error("missing next period");
  expect(next.dedupe_key).toBe(`license_expired:${license}:${paidUntil}`);
  await deliver({ emailId: next.id });
  expect(send).toHaveBeenCalledTimes(1);
});

it("keeps one notice across cron replays, delivery retries and period changes", async () => {
  const world = await seedPolarWorld();
  const { license } = await seedLicense(world);
  const queue = publish();
  const send = outbox();
  const seller = world.seller.sellerId;
  const result = await explore(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM emails WHERE seller_id = ?").bind(seller),
      env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?").bind(paidUntil, license),
    ]);
    queue.mockClear();
    send.mockClear();
    let renewed = false;
    let sentBeforeRenewal = 0;
    let notices: Awaited<ReturnType<typeof rows>> = [];
    const state = () => [renewed, notices.map(({ status }) => status), send.mock.calls.length];
    return {
      steps: {
        "run daily cron": async () => {
          await tick();
          notices = await rows(world);
        },
        "deliver or retry": async () => {
          const row = notices[0];
          if (!row) return;
          await deliver({ emailId: row.id });
          notices = await rows(world);
        },
        "renew the license": async () => {
          await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
            .bind("2032-01-01T00:00:00Z", license)
            .run();
          if (!renewed) sentBeforeRenewal = send.mock.calls.length;
          renewed = true;
        },
      },
      checks: {
        "one outbox row and at most one delivery for the period": () =>
          notices.length <= 1 &&
          publishedIds(queue, notices).length <= 1 &&
          send.mock.calls.length <= 1,
        "an old notice cannot send after renewal": () =>
          !renewed || send.mock.calls.length === sentBeforeRenewal,
      },
      fingerprint: () => JSON.stringify(state()),
    };
  }, 4);
  expect(result).toMatchObject({ ok: true, states: 7, paths: 22 });
});

it("sends each scheduled step once through the email queue", async () => {
  const world = await seedPolarWorld();
  const queue = publish();
  const send = outbox();
  const { license } = await seedLicense(world);
  const steps = [
    [-30, "renew_reminder_30"],
    [-7, "renew_reminder_7"],
    [-1, "renew_reminder_1"],
    [1, "license_expired"],
    [30, "license_expired_30"],
  ] as const;
  for (const [offset, template] of steps) {
    const time = Date.parse(paidUntil) + offset * day + 3 * 60 * 60_000;
    vi.setSystemTime(time);
    await Promise.all([tick(time), tick(time)]);
    const notice = (await rows(world)).find((row) => row.template === template);
    expect(notice?.dedupe_key).toBe(`${template}:${license}:${paidUntil}`);
    const message = queue.mock.calls
      .flatMap(([batch]) => Array.from(batch, ({ body }) => body as MailMessage))
      .find((body) => "emailId" in body && body.emailId === notice?.id);
    if (!message) throw new Error("notice was not queued");
    await deliver(message);
    await deliver(message, 2);
  }
  expect(await rows(world)).toHaveLength(5);
  expect(send).toHaveBeenCalledTimes(5);
  for (const [email] of send.mock.calls) {
    if (!("text" in email)) throw new Error("missing rendered email");
    expect(email.subject?.length).toBeLessThanOrEqual(40);
    expect(email.text).toContain("Stop reminders for this license");
  }
  expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
    text: expect.stringContaining("Renew for updates."),
  });
});

it("counts an existing legacy outbox row as the 30-day step", async () => {
  const world = await seedPolarWorld();
  publish();
  const { license, to } = await seedLicense(world);
  await env.DB.prepare(
    `INSERT INTO emails (id, seller_id, license_id, template, "to", status, dedupe_key, created_at)
     VALUES (?, ?, ?, 'renew_reminder', ?, 'sent', ?, ?)`,
  )
    .bind(
      newId("eml"),
      world.seller.sellerId,
      license,
      to,
      `renew_reminder:${license}:${paidUntil}`,
      new Date(runAt - day).toISOString(),
    )
    .run();
  await tick();
  expect((await rows(world)).map((row) => row.template)).toEqual(["renew_reminder"]);
});

it.each([20, 7, 5, 0])("starts the sequence on cancellation with %s days left", async (days) => {
  const world = await seedPolarWorld();
  const queue = publish();
  const send = outbox();
  const until = new Date(runAt + days * day + 12 * 60 * 60_000).toISOString();
  const { license } = await seedLicense(world, { until });
  const sub = await subscribe(world, license, { end: until });
  const modifiedAt = new Date(runAt).toISOString();
  if (days === 0) {
    await env.DB.prepare("UPDATE subscriptions SET provider_updated_at = ? WHERE id = ?")
      .bind(modifiedAt, sub)
      .run();
  }
  const snapshot = subscription(sub, {
    modifiedAt,
    periodEnd: until,
    ...(days === 0 ? { status: "canceled" } : { cancel: true }),
  });
  const cancellation = event("subscription.canceled", snapshot);
  await deliverPolar(world.connection, cancellation);
  await deliverPolar(world.connection, cancellation);
  await deliverPolar(world.connection, event("subscription.canceled", snapshot));
  await tick();
  const [notice, ...extra] = await rows(world);
  expect(notice?.dedupe_key).toBe(`subscription_canceled:${license}:${until}`);
  expect(extra).toEqual([]);
  const message = queue.mock.calls
    .flatMap(([batch]) => Array.from(batch, ({ body }) => body as MailMessage))
    .find((body) => "emailId" in body && body.emailId === notice?.id);
  if (!message) throw new Error("cancellation was not queued");
  await deliver(message);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toMatchObject({ subject: "Your subscription is canceled" });

  vi.setSystemTime(runAt + day);
  await tick(runAt + day);
  expect((await rows(world)).map((row) => row.template).sort()).toEqual(
    [
      "subscription_canceled",
      ...(days === 0 ? ["license_expired"] : days === 7 ? ["renew_reminder_7"] : []),
    ].sort(),
  );
});

it.each([
  "cancel first",
  "link first",
  "no link",
  "expires during hold",
  "expiry notice sent",
] as const)("handles a Lemon Squeezy switch or cancellation: %s", async (scenario) => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  const requeue = vi.spyOn(env.EMAIL_QUEUE, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  const connection = await createFixtureConnection(world.seller.admin, {
    brand: world.brand.id,
    provider: "lemonsqueezy",
    mode: "live",
    api_key: "lsq_fixture_api_key_switch",
    store_id: "22222",
    webhook_secret: webhookSecret,
  });
  expect(connection.status, connection.text).toBe(200);
  const canceledAt = runAt + 6 * 60 * 60_000;
  const hoursLeft =
    scenario === "expires during hold" || scenario === "expiry notice sent" ? 12 : 72;
  const until = new Date(canceledAt + hoursLeft * 60 * 60_000).toISOString();
  vi.setSystemTime(canceledAt);
  const { license, customer } = await seedLicense(world, { until });
  const lemonId = "900";
  await subscribe(world, license, {
    connection: connection.body.id,
    externalId: lemonId,
    end: until,
  });
  const migrated = event(
    "subscription.migrated",
    subscription(newId("sub"), {
      periodEnd: until,
      modifiedAt: new Date(canceledAt).toISOString(),
    }),
    { provider: "lemon_squeezy", provider_subscription_id: lemonId },
  );
  const link = async () => {
    expect((await deliverPolar(world.connection, migrated))?.retryMessages).toEqual([]);
  };
  const path = `/v1/licenses/${license}`;
  const assertRenewalBlocked = async () => {
    const session = await api(world.seller.admin, "POST", `/v1/customers/${customer}/sessions`);
    expect(session.status).toBe(200);
    const token = session.body.token;
    const account = await api(token, "GET", `/v1/account?brand=${world.brand.slug}`);
    expect(account.status).toBe(200);
    expect(account.body.licenses).toMatchObject([
      { id: license, renewable: false, renew_blocked_by: "subscription_active" },
    ]);
    expect(await api(token, "POST", `/v1/account/licenses/${license}/renew`)).toMatchObject({
      status: 409,
      body: { error: { code: "not_renewable" } },
    });
    const detail = await api(world.seller.read, "GET", path);
    expect(detail.body.renewal).toEqual({ renewable: false, reason: "subscription_active" });
    expect(await api(world.seller.admin, "POST", `${path}/renewal-checkout`)).toMatchObject({
      status: 409,
      body: { error: { code: "not_renewable" } },
    });
  };

  if (scenario === "link first") {
    await link();
    await assertRenewalBlocked();
  }
  const raw = webhookBody(
    "subscription_cancelled",
    "subscriptions",
    lemonId,
    lemonSubscription(lemonId, {
      status: "cancelled",
      endsAt: until,
      updatedAt: new Date(canceledAt).toISOString(),
    }),
  );
  expect((await post(connection.body.id, raw)).status).toBe(200);
  expect((await drain(connection.body.id)).retryMessages).toEqual([]);
  await assertRenewalBlocked();

  const cancellation = async () =>
    (await rows(world)).find((row) => row.template === "subscription_canceled");
  const notice = await cancellation();
  if (scenario === "link first") {
    expect(notice).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    return;
  }
  if (!notice) throw new Error("missing cancellation notice");
  const body = { emailId: notice.id };
  expect((await deliver(body)).retryMessages).toEqual([]);
  expect(requeue).toHaveBeenLastCalledWith(body, { delaySeconds: 86_400 });
  expect((await cancellation())?.status).toBe("queued");
  expect(send).not.toHaveBeenCalled();

  vi.setSystemTime(canceledAt + day / 2);
  if (scenario === "cancel first") {
    await link();
    await assertRenewalBlocked();
  } else {
    expect((await deliver(body)).retryMessages).toEqual([]);
    expect(requeue).toHaveBeenLastCalledWith(body, { delaySeconds: 43_200 });
  }

  if (scenario === "expiry notice sent") {
    vi.setSystemTime(runAt + day);
    await tick(runAt + day);
    const expiry = (await rows(world)).find((row) => row.template === "license_expired");
    if (!expiry) throw new Error("missing expiry notice");
    await deliver({ emailId: expiry.id });
    expect(send).toHaveBeenCalledTimes(1);
  }
  vi.setSystemTime(canceledAt + day);
  expect((await deliver(body)).retryMessages).toEqual([]);
  if (scenario === "cancel first") {
    expect(send).not.toHaveBeenCalled();
    await assertRenewalBlocked();
  } else if (scenario === "expiry notice sent") {
    expect(send).toHaveBeenCalledTimes(1);
    expect((await cancellation())?.status).toBe("skipped");
  } else {
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        subject: "Your subscription is canceled",
      }),
    );
    expect((await cancellation())?.status).toBe("sent");
    const detail = await api(world.seller.read, "GET", path);
    expect(detail.body.renewal).toEqual({ renewable: true, reason: null });
  }
});

it("keeps the expiry cutoff for a notice queued after an earlier Lemon Squeezy hold", async () => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  const until = new Date(runAt + day / 2).toISOString();
  const { license } = await seedLicense(world, { until });
  const lemon = await subscribe(world, license, {
    connection: world.lsConnection,
    status: "canceled",
    end: until,
  });
  await env.DB.prepare("UPDATE subscriptions SET provider_updated_at = ? WHERE id = ?")
    .bind(new Date(runAt - 2 * day).toISOString(), lemon)
    .run();
  const polar = await subscribe(world, license, { end: until });
  await deliverPolar(
    world.connection,
    event(
      "subscription.canceled",
      subscription(polar, {
        status: "canceled",
        periodEnd: until,
        modifiedAt: new Date(runAt).toISOString(),
      }),
    ),
  );
  const [notice] = await rows(world);
  if (!notice) throw new Error("missing cancellation notice");

  vi.setSystemTime(runAt + day);
  expect((await deliver({ emailId: notice.id })).retryMessages).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  expect((await rows(world))[0]?.status).toBe("failed");
});

it("accepts only the signed opt-out and cancels queued and future reminders for one license", async () => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  const optedOut = await seedLicense(world);
  const other = await seedLicense(world);
  await tick();
  const notices = await rows(world);
  const sent = notices.find((row) => row.license_id === optedOut.license);
  const queued = notices.find((row) => row.license_id === other.license);
  if (!sent || !queued) throw new Error("missing scheduled reminders");
  await deliver({ emailId: sent.id });
  const mail = send.mock.calls[0]?.[0];
  if (!mail || !("text" in mail)) throw new Error("missing rendered reminder");
  const link = mail.text?.split("\n").find((line) => line.includes("/app/reminders/stop?"));
  if (!link) throw new Error("missing opt-out link");
  const url = new URL(link);
  const tampered = new URL(url);
  tampered.searchParams.set("license", other.license);
  const request = (target: URL, init: RequestInit = {}) =>
    SELF.fetch(new URL(target.pathname + target.search, origin), init);
  const scan = await request(url);
  expect(scan.status).toBe(200);
  expect(scan.headers.get("Referrer-Policy")).toBe("no-referrer");
  const confirmation = await scan.text();
  expect(confirmation).toContain('method="post"');
  expect(confirmation).toContain("Stop reminders for this license");
  expect(confirmation).not.toContain("requestSubmit()");
  const navigation = await request(url, {
    headers: { "Sec-Fetch-User": "?1", "Sec-Fetch-Mode": "navigate" },
  });
  expect(await navigation.text()).toContain("requestSubmit()");
  expect((await request(url, { method: "HEAD" })).status).toBe(200);
  const refused = await request(tampered, { method: "POST" });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: { code: "invalid_signature" } });

  const next = runAt + 23 * day;
  vi.setSystemTime(next);
  await tick(next);
  const beforeOptOut = await rows(world);
  for (let click = 0; click < 2; click++) {
    const result = await request(url, { method: "POST" });
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
  }
  const pending = beforeOptOut.find(
    (row) => row.license_id === optedOut.license && row.template === "renew_reminder_7",
  );
  if (!pending) throw new Error("missing pending reminder");
  await deliver({ emailId: pending.id });
  await deliver({ emailId: queued.id });
  expect(send.mock.calls.map(([email]) => ("to" in email ? email.to : null))).toEqual([
    optedOut.to,
    other.to,
  ]);

  const last = runAt + 29 * day;
  vi.setSystemTime(last);
  await tick(last);
  expect(
    (await rows(world))
      .filter((row) => row.template === "renew_reminder_1")
      .map((row) => row.license_id),
  ).toEqual([other.license]);
});

it("withholds a queued notice when the subscription becomes active again", async () => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  const { license } = await seedLicense(world);
  await tick();
  const [notice] = await rows(world);
  if (!notice) throw new Error("missing scheduled reminder");
  await subscribe(world, license);
  await deliver({ emailId: notice.id });
  expect(send).not.toHaveBeenCalled();
  expect((await rows(world))[0]?.status).toBe("failed");
});

it("caps delivery at one notice per UTC day when an older message catches up", async () => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  await seedLicense(world);
  await tick();
  const [first] = await rows(world);
  if (!first) throw new Error("missing 30-day reminder");
  const week = runAt + 23 * day;
  vi.setSystemTime(week);
  await tick(week);
  const second = (await rows(world)).find((row) => row.template === "renew_reminder_7");
  if (!second) throw new Error("missing 7-day reminder");

  await Promise.all([deliver({ emailId: first.id }), deliver({ emailId: second.id })]);
  await deliver({ emailId: first.id }, 2);
  await deliver({ emailId: second.id }, 2);
  expect(send).toHaveBeenCalledTimes(1);
  const skipped = (await rows(world)).find((row) => row.status === "skipped");
  if (!skipped) throw new Error("missing suppressed notice");
  const dlq = createMessageBatch("ownkey-email-dlq-staging", [
    {
      id: "synthetic-dead-letter",
      timestamp: Date.now(),
      attempts: 5,
      body: { emailId: skipped.id },
    },
  ]);
  await worker.queue(dlq, env, createExecutionContext());
  expect((await rows(world)).map((row) => row.status).sort()).toEqual(["sent", "skipped"]);
});

it("renders the final notice for lifetime updates with a separate support date", async () => {
  const world = await seedPolarWorld();
  const send = outbox();
  publish();
  const { license } = await seedLicense(world);
  await env.DB.batch([
    env.DB.prepare("UPDATE plans SET downloads = 'lifetime' WHERE id = ?").bind(world.plan.id),
    env.DB.prepare("UPDATE licenses SET support_until = ? WHERE id = ?").bind(
      "2031-01-02T00:00:00.000Z",
      license,
    ),
  ]);
  const last = runAt + 60 * day;
  vi.setSystemTime(last);
  await tick(last);
  const [notice] = await rows(world);
  if (!notice) throw new Error("missing final notice");
  await deliver({ emailId: notice.id });
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    subject: "Renew for support",
    text: expect.stringContaining("Support until: Jan 2, 2031"),
  });
});

it("sends cancellation when an earlier notice failed the same day", async () => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  const { license } = await seedLicense(world);
  const today = runAt + day;
  vi.setSystemTime(today);
  await tick(today);
  const [reminder] = await rows(world);
  if (!reminder) throw new Error("missing catch-up reminder");
  const sub = await subscribe(world, license);
  await deliver({ emailId: reminder.id });
  expect((await rows(world))[0]?.status).toBe("failed");

  await deliverPolar(
    world.connection,
    event(
      "subscription.canceled",
      subscription(sub, {
        modifiedAt: new Date(today).toISOString(),
        periodEnd: paidUntil,
        cancel: true,
      }),
    ),
  );
  const notice = (await rows(world)).find((row) => row.template === "subscription_canceled");
  expect(notice?.status).toBe("queued");
  if (!notice) throw new Error("missing cancellation notice");
  await deliver({ emailId: notice.id });
  expect(send.mock.calls[0]?.[0]).toMatchObject({ subject: "Your subscription is canceled" });
});
