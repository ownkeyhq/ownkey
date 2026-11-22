import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  env,
} from "cloudflare:test";
import { type MailMessage, newId, newLicenseKey } from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { explore } from "./explore";
import { origin } from "./helpers";
import { type PolarWorld, seedPolarWorld, sharedEmailFrom } from "./polar";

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
  return { license, key, to };
}

async function subscribe(
  world: PolarWorld,
  license: string,
  options: {
    connection?: string;
    status?: string;
    cancel?: boolean;
    end?: string;
    method?: string;
  } = {},
) {
  const id = newId("sub");
  await env.DB.prepare(
    `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id,
       status, cancel_at_period_end, current_period_end, payment_method)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      world.seller.sellerId,
      license,
      options.connection ?? world.connection,
      id,
      options.status ?? "active",
      options.cancel ? 1 : 0,
      options.end ?? paidUntil,
      options.method ?? null,
    )
    .run();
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

async function deliver(body: MailMessage, attempts = 1) {
  const batch = createMessageBatch("ownkey-email-staging", [
    {
      id: "synthetic-message",
      timestamp: Date.now(),
      attempts,
      body,
    },
  ]);
  await worker.queue(batch, { ...env, EMAIL_FROM: sharedEmailFrom }, createExecutionContext());
}

it("selects the UTC windows and skips licenses the buyer cannot renew", async () => {
  const world = await seedPolarWorld();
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
    ["renew_reminder", paidUntil],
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
    await subscribe(world, await add(), {
      connection: world.lsConnection,
      end: cutoff,
      method: "paypal",
    });

    await seedLicense(world, { until, disabled: true });
    await seedLicense(world, { until, plan: lifetime });
    if (template === "renew_reminder") await seedLicense(world, { until, edd });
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
    "2030-11-28T23:59:59Z",
    "2030-12-02T00:00:00Z",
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
  expect(notices.map(({ dedupe_key }) => dedupe_key)).toEqual(expected.sort());
  expect(queue.mock.calls.flatMap(([batch]) => Array.from(batch).map(({ body }) => body))).toEqual(
    expect.arrayContaining(notices.map(({ id }) => ({ emailId: id }))),
  );
  expect(queue.mock.calls.flatMap(([batch]) => Array.from(batch))).toHaveLength(notices.length);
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
          : [expect.objectContaining({ license_id: license, template: "renew_reminder" })],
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
  { days: 1, templates: ["license_expired", "renew_reminder"] },
  { days: 2, templates: ["license_expired", "renew_reminder"] },
  { days: 3, templates: ["renew_reminder"] },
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
      renew_reminder: `renew_reminder:${reminder.license}:${paidUntil}`,
    };
    const late = runAt + days * day;

    vi.setSystemTime(late);
    await tick(late);
    const queued = await rows(world);
    expect(queued.map(({ dedupe_key }) => dedupe_key)).toEqual(
      templates.map((template) => keys[template]),
    );
    const ids = queued.map(({ id }) => id).sort();
    const publishedIds = () =>
      queue.mock.calls
        .flatMap(([batch]) => Array.from(batch, ({ body }) => body as MailMessage))
        .flatMap((body) => ("emailId" in body && ids.includes(body.emailId) ? [body.emailId] : []))
        .sort();
    expect(publishedIds()).toEqual(ids);

    queue.mockClear();
    await tick(late);
    vi.setSystemTime(late + day);
    await tick(late + day);
    expect(await rows(world)).toEqual(queued);
    expect(publishedIds()).toEqual([]);
  },
);

it("delivers both notices through the shared outbox with a price, masked key and license link", async () => {
  const world = await seedPolarWorld();
  publish();
  const send = outbox();
  const reminder = await seedLicense(world);
  const expired = await seedLicense(world, { until: expiredOn });
  await env.DB.prepare("UPDATE connections SET closes_at = ? WHERE id = ?")
    .bind(cutoff, world.lsConnection)
    .run();
  await subscribe(world, reminder.license, { connection: world.lsConnection });
  await tick();
  for (const row of await rows(world)) {
    await deliver({ emailId: row.id });
    await deliver({ emailId: row.id }, 2);
  }
  expect(send).toHaveBeenCalledTimes(2);
  for (const [fixture, subject, fact] of [
    [
      reminder,
      "Lazy Blocks Pro stops getting updates on Jan 1, 2031",
      "Updates until: Jan 1, 2031",
    ],
    [expired, "Your Lazy Blocks Pro license expired", "Expired: Dec 1, 2030"],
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
    expect(mail.text).toContain(`Key: •••• ${fixture.key.slice(-4)}`);
    expect(mail.text).toContain(fact);
    expect(mail.text).not.toContain(fixture.key);
    if (fixture === reminder) expect(mail.text).toContain("Lemon Squeezy, closes on Dec 31, 2030");
  }
  expect((await rows(world)).map(({ status }) => status)).toEqual(["sent", "sent"]);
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
  await tick();
  expect(queue).toHaveBeenCalledTimes(1);

  vi.setSystemTime(runAt + 11 * 60_000);
  await tick(runAt + 11 * 60_000, "*/10 * * * *");
  const recovered = [...(queue.mock.calls[1]?.[0] ?? [])]
    .map(({ body }) => body as MailMessage)
    .filter((body) => "emailId" in body && pending.some(({ id }) => id === body.emailId));
  expect(recovered).toHaveLength(2);
  for (const body of recovered) await deliver(body);
  expect(send).toHaveBeenCalledTimes(2);
  expect((await rows(world)).map(({ status }) => status)).toEqual(["sent", "sent"]);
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
          notices.length <= 1 && queue.mock.calls.length <= 1 && send.mock.calls.length <= 1,
        "an old notice cannot send after renewal": () =>
          !renewed || send.mock.calls.length === sentBeforeRenewal,
      },
      fingerprint: () => JSON.stringify(state()),
    };
  }, 4);
  expect(result).toMatchObject({ ok: true, states: 7, paths: 22 });
});
