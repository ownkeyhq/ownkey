import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backupCron } from "../src/backup";
import { emailQuota } from "../src/email-budget";
import worker from "../src/index";

const minute = 60_000;
const to = "operators@example.test";
const from = "worker@example.test";
const secret = "opaque-private-value";
const apiKey = "ok_test_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const license = "LZB-7K2M-9XQ4-T8VN-3HRA";
const privateUrl = `https://example.test/download/${secret}?code=${apiKey}`;
const privateData = `${privateUrl} ${license}`;
const sender = () =>
  vi
    .fn<(message: EmailMessage | EmailMessageBuilder) => Promise<EmailSendResult>>()
    .mockResolvedValue({ messageId: "synthetic-message" });

const cloudflare = {
  ALERTS_CF_ACCOUNT_ID: "a".repeat(32),
  ALERTS_CF_WORKER_NAME: "ownkey-synthetic",
  ALERTS_CF_ANALYTICS_TOKEN: "synthetic-test-token",
};

const bindings = (send: SendEmail["send"] = sender()) => ({
  ...env,
  ...cloudflare,
  EMAIL: { send },
  EMAIL_FROM: from,
  ALERTS_EMAIL_TO: to,
});

const run = <T extends Env>(testEnv: T, scheduledTime = Date.now()) =>
  worker.scheduled({ cron: "*/10 * * * *", scheduledTime, noRetry() {} }, testEnv);

function analytics(requests: number, errors: number) {
  return Response.json({
    errors: null,
    data: {
      viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests, errors } }] }] },
    },
  });
}

function backlog(queue: Queue, backlogCount: number) {
  return vi.spyOn(queue, "metrics").mockResolvedValue({ backlogCount, backlogBytes: 0 });
}

async function seedProvider(provider: "polar" | "lemonsqueezy" = "polar") {
  const suffix = crypto.randomUUID();
  const seller = `sel_${suffix}`;
  const brand = `bra_${suffix}`;
  const connection = `con_${suffix}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sellers (id, name) VALUES (?, 'Test')").bind(seller),
    env.DB.prepare("INSERT INTO brands (id, seller_id, slug, name) VALUES (?, ?, ?, 'Test')").bind(
      brand,
      seller,
      suffix,
    ),
    env.DB.prepare(
      "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES (?, ?, ?, ?, 'sandbox', ?)",
    ).bind(connection, seller, brand, provider, secret),
  ]);
  return async (status: string, updatedAt: number) => {
    const id = `evt_ops_${crypto.randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO provider_events
        (id, seller_id, connection_id, external_event_id, status, type, received_at, updated_at, body, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        seller,
        connection,
        secret + id,
        status,
        apiKey,
        new Date(updatedAt - 2 * minute).toISOString(),
        new Date(updatedAt).toISOString(),
        privateData,
        privateData,
      )
      .run();
    return id;
  };
}

async function seedPaidCheckout(createdAt: number) {
  const suffix = crypto.randomUUID();
  const seller = `sel_${suffix}`;
  const brand = `bra_${suffix}`;
  const connection = `con_${suffix}`;
  const product = `prd_${suffix}`;
  const plan = `pln_${suffix}`;
  const checkout = `chk_${suffix}`;
  const payment = `pay_${suffix}`;
  const created = new Date(createdAt).toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sellers (id, name) VALUES (?, 'Test')").bind(seller),
    env.DB.prepare("INSERT INTO brands (id, seller_id, slug, name) VALUES (?, ?, ?, 'Test')").bind(
      brand,
      seller,
      suffix,
    ),
    env.DB.prepare(
      "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials) VALUES (?, ?, ?, 'polar', 'sandbox', ?)",
    ).bind(connection, seller, brand, secret),
    env.DB.prepare(
      "INSERT INTO products (id, seller_id, brand_id, slug, name) VALUES (?, ?, ?, ?, 'Test')",
    ).bind(product, seller, brand, suffix),
    env.DB.prepare(
      "INSERT INTO plans (id, seller_id, product_id, name) VALUES (?, ?, ?, 'Test')",
    ).bind(plan, seller, product),
    env.DB.prepare(
      "INSERT INTO checkouts (id, seller_id, brand_id, connection_id, plan_id, kind, amount, currency, status) VALUES (?, ?, ?, ?, ?, 'new', 100, 'USD', 'paid')",
    ).bind(checkout, seller, brand, connection, plan),
    env.DB.prepare(
      "INSERT INTO payments (id, seller_id, connection_id, checkout_id, external_payment_id, kind, amount, currency, paid_at, created_at) VALUES (?, ?, ?, ?, ?, 'new', 100, 'USD', ?, ?)",
    ).bind(payment, seller, connection, checkout, privateData, created, created),
  ]);

  const refund = async (amount: number) => {
    const id = `ref_${crypto.randomUUID()}`;
    await env.DB.prepare(
      "INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id, kind, amount, currency, refunded_at) VALUES (?, ?, ?, ?, ?, 'refund', ?, 'USD', ?)",
    )
      .bind(id, seller, payment, connection, id, amount, created)
      .run();
  };
  return { refund, checkout, connection, seller, payment };
}

async function seedUnprocessedPaidCheckout(receivedAt: number) {
  const pending = await seedPaidCheckout(receivedAt);
  const { checkout, connection, seller, payment } = pending;
  const event = `evt_paid_${crypto.randomUUID()}`;
  const order = `synthetic-paid-${crypto.randomUUID()}`;
  const received = new Date(receivedAt).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM payments WHERE id = ?").bind(payment),
    env.DB.prepare("UPDATE checkouts SET status = 'open' WHERE id = ?").bind(checkout),
    env.DB.prepare(
      "INSERT INTO provider_events (id, seller_id, connection_id, external_event_id, status, type, received_at, body) VALUES (?, ?, ?, ?, 'pending', 'order.paid', ?, ?)",
    ).bind(
      event,
      seller,
      connection,
      event,
      received,
      JSON.stringify({
        type: "order.paid",
        data: {
          id: order,
          paid: true,
          billing_reason: "purchase",
          metadata: { ownkey_checkout_id: checkout },
        },
      }),
    ),
  ]);
  return { ...pending, event, order };
}

describe("operational alert job", () => {
  beforeEach(async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async () => analytics(0, 0)),
    );
    await env.DB.prepare("DELETE FROM provider_events WHERE id GLOB 'evt_ops_*'").run();
    await runInDurableObject(emailQuota(env), (_, state) => state.storage.deleteAll());
    await runInDurableObject(env.EMAIL_QUOTA.getByName("operators"), (_, state) =>
      state.storage.deleteAll(),
    );
    await env.FILES.delete(
      (await env.FILES.list({ prefix: "ops/alerts/" })).objects.map(({ key }) => key),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("can still report a dead letter when the shared account counter is offline", async () => {
    backlog(env.ALERTS_EMAIL_DLQ, 1);
    const get = env.EMAIL_QUOTA.getByName.bind(env.EMAIL_QUOTA);
    vi.spyOn(env.EMAIL_QUOTA, "getByName").mockImplementation((name) => {
      if (name === "account") throw new Error("account counter offline");
      return get(name);
    });
    const send = sender();
    await run(bindings(send));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps room for new incidents during a persistent delivery failure", async () => {
    const start = Date.UTC(2030, 0, 1, 8);
    const send = sender().mockRejectedValue(new Error("delivery unavailable"));
    const testEnv = bindings(send);
    backlog(env.ALERTS_EMAIL_DLQ, 1);
    for (let i = 0; i < 50; i++) {
      vi.setSystemTime(start + i * 10 * minute);
      await run(testEnv);
    }
    send.mockReset().mockResolvedValue({ messageId: "recovered" });
    backlog(env.ALERTS_PROVIDER_DLQ, 1);
    vi.setSystemTime(start + 9 * 60 * minute);
    await run(testEnv);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("provider event dead-letter") }),
    );
  });

  it("retries a spike alert and reports each crossed threshold once, even with the ordinary pool full", async () => {
    const send = sender().mockRejectedValueOnce(new Error("synthetic refusal"));
    const testEnv = bindings(send);
    const tick = Date.now() - minute;
    const quota = emailQuota(env);
    await runInDurableObject(quota, (counter) => {
      for (let i = 0; i < 100; i++) counter.reserve("oner");
    });
    await run(testEnv, tick);
    expect(send).toHaveBeenCalledTimes(1);
    await runInDurableObject(quota, (counter) => {
      for (let i = 0; i < 1800; i++) counter.reserve("critical");
    });
    const before = await quota.crossings();
    await Promise.all([run(testEnv, tick + 10 * minute), run(testEnv, tick + 10 * minute)]);
    await run(testEnv, tick + 90 * minute);
    expect(send.mock.calls.map(([mail]) => (mail as EmailMessageBuilder).text).sort()).toEqual([
      expect.stringContaining("70%"),
      expect.stringContaining("90%"),
      expect.stringContaining("100 reservations in ten minutes"),
      expect.stringContaining("100 reservations in ten minutes"),
    ]);
    expect(await quota.crossings()).toEqual(before);
  });

  it("emails once for a paid checkout past the grace period and once when it clears", async () => {
    const tick = Date.UTC(2026, 11, 1, 13);
    const { refund } = await seedPaidCheckout(tick - 10 * minute);
    const send = sender();
    const testEnv = bindings(send);
    await run(testEnv, tick);
    expect(send).not.toHaveBeenCalled();

    await run(testEnv, tick + 10 * minute);
    await refund(40);
    await run(testEnv, tick + 120 * minute);
    expect(send.mock.calls).toEqual([
      [
        {
          to,
          from,
          subject: "Ownkey staging alert",
          text: "A confirmed Ownkey checkout still has no license. Review paid checkouts and provider events.",
        },
      ],
    ]);

    await refund(60);
    await run(testEnv, tick + 130 * minute);
    await run(testEnv, tick + 140 * minute);
    expect(send.mock.calls).toHaveLength(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      text: "No confirmed Ownkey checkouts are waiting for a license past the grace period.",
    });
    expect(JSON.stringify(send.mock.calls)).not.toContain(secret);
  });

  it("includes a signed paid event that could not record the payment and keeps the opening cooldown", async () => {
    const tick = Date.UTC(2026, 11, 2, 13);
    const { checkout, connection, seller, payment, event, order } =
      await seedUnprocessedPaidCheckout(tick - 30 * minute);

    const send = sender();
    const testEnv = bindings(send);
    await run(testEnv, tick);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      text: "A confirmed Ownkey checkout still has no license. Review paid checkouts and provider events.",
    });
    await env.DB.batch([
      env.DB.prepare("UPDATE provider_events SET status = 'processed' WHERE id = ?").bind(event),
      env.DB.prepare("UPDATE checkouts SET status = 'paid' WHERE id = ?").bind(checkout),
      env.DB.prepare(
        "INSERT INTO payments (id, seller_id, connection_id, checkout_id, external_payment_id, kind, amount, currency, paid_at, created_at) VALUES (?, ?, ?, ?, ?, 'new', 100, 'USD', ?, ?)",
      ).bind(
        payment,
        seller,
        connection,
        checkout,
        order,
        new Date(tick - 30 * minute).toISOString(),
        new Date(tick + minute).toISOString(),
      ),
    ]);
    await run(testEnv, tick + 5 * minute);
    expect(send).toHaveBeenCalledTimes(1);

    await env.DB.prepare("DELETE FROM payments WHERE id = ?").bind(payment).run();
    await run(testEnv, tick + 10 * minute);
    expect(send).toHaveBeenCalledTimes(2);

    const { refund } = await seedPaidCheckout(tick);
    await run(testEnv, tick + 20 * minute);
    expect(send).toHaveBeenCalledTimes(2);
    await run(testEnv, tick + 60 * minute);
    expect(send).toHaveBeenCalledTimes(3);
    await refund(100);
    await run(testEnv, tick + 70 * minute);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("clears an event-only incident after a signed full refund", async () => {
    const tick = Date.UTC(2026, 11, 2, 15);
    const { connection, seller, order } = await seedUnprocessedPaidCheckout(tick - 30 * minute);
    const send = sender();
    const testEnv = bindings(send);
    await run(testEnv, tick);
    expect(send).toHaveBeenCalledTimes(1);

    for (const [offset, amount, deliveries] of [
      [10, 40, 1],
      [20, 100, 2],
    ] as const) {
      const refund = `evt_ref_${crypto.randomUUID()}`;
      const received = new Date(tick + offset * minute).toISOString();
      await env.DB.prepare(
        "INSERT INTO provider_events (id, seller_id, connection_id, external_event_id, status, type, received_at, body) VALUES (?, ?, ?, ?, 'pending', 'order.refunded', ?, ?)",
      )
        .bind(
          refund,
          seller,
          connection,
          refund,
          received,
          JSON.stringify({
            type: "order.refunded",
            data: { id: order, refunded_amount: amount, net_amount: 100 },
          }),
        )
        .run();
      await run(testEnv, tick + offset * minute);
      expect(send).toHaveBeenCalledTimes(deliveries);
    }
    await env.DB.prepare("DELETE FROM provider_events WHERE connection_id = ?")
      .bind(connection)
      .run();
  });

  it("emails a delivery threshold alert without including seller data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        if (!String(input).endsWith("/analytics_engine/sql")) return analytics(0, 0);
        const sql = String(init?.body);
        if (/GROUP BY [^\n]*\(/.test(sql) || /double1 IN \(\d+,/.test(sql)) {
          return new Response("Unsupported Analytics Engine SQL", { status: 422 });
        }
        return Response.json({ data: [{ exceeded: 1 }] });
      }),
    );
    const send = sender();
    const tick = Date.UTC(2026, 10, 23, 0, 20);
    await run(bindings(send), tick);
    expect(send.mock.calls).toEqual([
      [
        {
          to,
          from,
          subject: "Ownkey staging alert",
          text: "A hosted seller reached the monthly download request alert threshold. Review release delivery usage in Cloudflare.",
        },
      ],
    ]);
  });

  it.each([
    ["operator inbox", { ALERTS_EMAIL_TO: undefined }],
    ["analytics token", { ALERTS_CF_ANALYTICS_TOKEN: undefined }],
    ["nonblank analytics token", { ALERTS_CF_ANALYTICS_TOKEN: " " }],
    ["analytics account", { ALERTS_CF_ACCOUNT_ID: undefined }],
    ["Worker name", { ALERTS_CF_WORKER_NAME: undefined }],
    ["provider DLQ binding", { ALERTS_PROVIDER_DLQ: undefined }],
    ["email DLQ binding", { ALERTS_EMAIL_DLQ: undefined }],
  ])("leaves all alerts dormant without the %s", async (_, missing) => {
    const tick = Date.now();
    const seed = await seedProvider();
    await seed("failed", tick - minute);
    const pending = await seed("pending", tick - minute);
    const send = sender();
    const fetchMetrics = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected fetch"));
    const providerMetrics = backlog(env.ALERTS_PROVIDER_DLQ, 1);
    const emailMetrics = backlog(env.ALERTS_EMAIL_DLQ, 1);
    const readCheckpoint = vi.spyOn(env.FILES, "get");
    vi.stubGlobal("fetch", fetchMetrics);
    const testEnv = { ...bindings(send), ...missing } as Env;

    await run(testEnv, tick);
    for (const [queue, body] of [
      ["ownkey-events-dlq-staging", { eventId: pending }],
      ["ownkey-email-dlq-staging", { emailId: "synthetic-email" }],
    ] as const) {
      const batch = createMessageBatch(queue, [
        { id: queue, timestamp: new Date(), attempts: 1, body },
      ]);
      const ctx = createExecutionContext();
      await worker.queue(batch, testEnv, ctx);
      expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual([queue]);
    }
    expect(
      await env.DB.prepare("SELECT status FROM provider_events WHERE id = ?").bind(pending).first(),
    ).toEqual({ status: "failed" });
    expect(send).not.toHaveBeenCalled();
    expect(fetchMetrics).not.toHaveBeenCalled();
    expect(providerMetrics).not.toHaveBeenCalled();
    expect(emailMetrics).not.toHaveBeenCalled();
    expect(readCheckpoint.mock.calls.filter(([key]) => key.startsWith("ops/alerts/"))).toEqual([]);
    expect((await env.FILES.list({ prefix: "ops/alerts/" })).objects).toEqual([]);
  });

  it("alerts when the provider queue marks a synthetic payment event terminally failed", async () => {
    const id = await (await seedProvider())("pending", Date.now() - minute);
    await env.DB.prepare("UPDATE provider_events SET type = ?, body = ? WHERE id = ?")
      .bind("order.paid", "null", id)
      .run();
    const batch = createMessageBatch("ownkey-events-staging", [
      { id: "payment-alert-test", timestamp: new Date(), attempts: 1, body: { eventId: id } },
    ]);
    const ctx = createExecutionContext();
    const send = sender();
    const testEnv = bindings(send);
    await worker.queue(batch, testEnv, ctx);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["payment-alert-test"]);
    expect(
      await env.DB.prepare("SELECT status, attempts FROM provider_events WHERE id = ?")
        .bind(id)
        .first(),
    ).toEqual({ status: "failed", attempts: 1 });

    await run(testEnv, Date.now() + minute);
    expect(send.mock.calls.map(([message]) => (message as EmailMessageBuilder).text)).toEqual([
      "Found 1 failed provider event. Review Events in Ownkey.",
    ]);
  });

  it.each(["schedule", "errored", "terminated"] as const)(
    "groups daily backup %s failures in the reconciliation cron",
    async (failure) => {
      const planned = new Date("2026-11-20T03:05:00Z").getTime();
      const tick = planned + 5 * minute;
      const send = sender();
      const testEnv = { ...bindings(send), D1_BACKUP_MODE: "synthetic" };
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      if (failure === "schedule") {
        vi.spyOn(env.D1_BACKUP_WORKFLOW, "createBatch").mockRejectedValue(new Error(privateData));
        vi.spyOn(env.D1_BACKUP_WORKFLOW, "get").mockResolvedValue({
          status: async () => ({ status: "complete" }),
        } as WorkflowInstance);
        await expect(
          worker.scheduled({ cron: backupCron, scheduledTime: planned, noRetry() {} }, testEnv),
        ).rejects.toThrow("D1 backup scheduling failed");
        const firstCheck = Date.now() + minute;
        await run(testEnv, firstCheck);
        await run(testEnv, firstCheck + 60 * minute);
      } else {
        const status = vi
          .fn<WorkflowInstance["status"]>()
          .mockResolvedValueOnce({ status: "running" })
          .mockResolvedValue({ status: failure, error: { name: "Error", message: privateData } });
        const get = vi.spyOn(env.D1_BACKUP_WORKFLOW, "get").mockImplementation(async (id) => {
          if (id !== "d1-backup-2026-11-20") throw new Error("Unexpected instance ID");
          return { status } as unknown as WorkflowInstance;
        });
        await run(testEnv, tick);
        expect(send).not.toHaveBeenCalled();
        await Promise.all([run(testEnv, tick + minute), run(testEnv, tick + minute)]);
        await run(testEnv, tick + 62 * minute);
        expect(get).toHaveBeenCalledWith("d1-backup-2026-11-20");
      }
      expect(send).toHaveBeenCalledExactlyOnceWith({
        to,
        from,
        subject: "Ownkey staging alert",
        text: "The daily D1 backup failed. Review the backup Workflow and private R2 bucket.",
      });
      expect(JSON.stringify([send.mock.calls, errors.mock.calls])).not.toContain(privateData);
    },
  );

  it("alerts on a missed backup after the deployed schedule has had time to run", async () => {
    const planned = new Date("2026-11-20T03:05:00Z").getTime();
    const send = sender();
    const testEnv = {
      ...bindings(send),
      D1_BACKUP_MODE: "synthetic",
      D1_BACKUP_VERSION: { id: "synthetic", tag: "", timestamp: "2026-11-20T02:30:00Z" },
    };
    vi.spyOn(env.D1_BACKUP_WORKFLOW, "get").mockRejectedValue(new Error("instance.not_found"));

    await run(testEnv, planned + 5 * minute);
    await run(
      {
        ...testEnv,
        D1_BACKUP_VERSION: { id: "new-release", tag: "", timestamp: "2026-11-20T03:00:00Z" },
      },
      planned + 25 * minute,
    );
    expect(send).not.toHaveBeenCalled();
    await run(testEnv, planned + 25 * minute);
    await run(testEnv, planned + 90 * minute);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      to,
      from,
      subject: "Ownkey staging alert",
      text: "The daily D1 backup failed. Review the backup Workflow and private R2 bucket.",
    });
  });

  it("keeps a scheduled backup due when the Worker deploys again after the scheduled time", async () => {
    const planned = new Date("2026-11-20T03:05:00Z").getTime();
    const send = sender();
    const testEnv = { ...bindings(send), D1_BACKUP_MODE: "synthetic" };
    vi.spyOn(env.D1_BACKUP_WORKFLOW, "get").mockRejectedValue(new Error("instance.not_found"));

    await run(
      {
        ...testEnv,
        D1_BACKUP_VERSION: { id: "old-release", tag: "", timestamp: "2026-11-20T02:30:00Z" },
      },
      planned - 5 * minute,
    );
    expect(send).not.toHaveBeenCalled();
    const replacement = {
      ...testEnv,
      D1_BACKUP_VERSION: { id: "new-release", tag: "", timestamp: "2026-11-20T03:12:00Z" },
    };
    await run(replacement, planned + 25 * minute);
    await run(replacement, planned + 90 * minute);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      to,
      from,
      subject: "Ownkey staging alert",
      text: "The daily D1 backup failed. Review the backup Workflow and private R2 bucket.",
    });
  });

  it("alerts on an email DLQ arrival after acknowledgement empties the queue", async () => {
    const send = sender();
    const testEnv = bindings(send);
    backlog(env.ALERTS_EMAIL_DLQ, 0);
    const batch = createMessageBatch("ownkey-email-dlq-staging", [
      {
        id: "email-alert-test",
        timestamp: new Date(),
        attempts: 1,
        body: { emailId: "synthetic" },
      },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, testEnv, ctx);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["email-alert-test"]);

    await run(testEnv, Date.now() + minute);
    expect(send.mock.calls.map(([message]) => (message as EmailMessageBuilder).text)).toEqual([
      "The email dead-letter queue contains or recently received messages. Review Queues in Cloudflare.",
    ]);
  });

  it("groups failed rows across providers and alerts again only for later failures", async () => {
    const [one, two] = await Promise.all([seedProvider(), seedProvider("lemonsqueezy")]);
    const tick = Date.now();
    await Promise.all([
      one("failed", tick - minute),
      two("failed", tick - 2 * minute),
      two("processed", tick - minute),
      two("failed", tick - 25 * 60 * minute),
    ]);
    const send = sender();
    const testEnv = bindings(send);
    await run(testEnv, tick);
    await run(testEnv, tick);
    await run(testEnv, tick + 60 * minute);
    await one("failed", tick + 60 * minute);
    await run(testEnv, tick + 70 * minute);

    expect(send.mock.calls.map(([message]) => message)).toEqual([
      {
        to,
        from,
        subject: "Ownkey staging alert",
        text: "Found 2 failed provider events. Review Events in Ownkey.",
      },
      {
        to,
        from,
        subject: "Ownkey staging alert",
        text: "Found 1 failed provider event. Review Events in Ownkey.",
      },
    ]);
  });

  it("rule-14: emits only fixed alert text and counts when stored data and dependency errors contain secrets", async () => {
    const tick = Date.now();
    const id = await (await seedProvider())("failed", tick - minute);
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = sender().mockRejectedValueOnce(new Error(privateData));
    const testEnv = { ...bindings(send), CREDENTIALS_KEY: "", DOWNLOAD_HMAC_KEY: "" };

    await expect(run(testEnv, tick)).rejects.toThrow("missing a required secret");
    await expect(run(testEnv, tick + 10 * minute)).rejects.toThrow("missing a required secret");
    const messages = send.mock.calls.map(([message]) => message);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual({
      to,
      from,
      subject: "Ownkey staging alert",
      text: "Found 1 failed provider event. Review Events in Ownkey.",
    });
    expect(logged.mock.calls.map(([line]) => JSON.parse(line).text)).toEqual([
      "Found 1 failed provider event. Review Events in Ownkey.",
      "Found 1 failed provider event. Review Events in Ownkey.",
    ]);
    expect(JSON.parse(failed.mock.calls[0]![0])).toMatchObject({
      msg: "operational_alert_delivery_failed",
      source: "provider_events_failed",
    });
    const output = JSON.stringify([messages, logged.mock.calls, failed.mock.calls]);
    for (const privateValue of [id, apiKey, license, secret, privateUrl]) {
      expect(output).not.toContain(privateValue);
    }
  });

  it("alerts on a provider DLQ arrival after the consumer acknowledged it and kept the event failure", async () => {
    const send = sender();
    const testEnv = bindings(send);
    backlog(env.ALERTS_PROVIDER_DLQ, 0);
    const id = await (await seedProvider())("pending", Date.now() - minute);
    const batch = createMessageBatch("ownkey-events-dlq-staging", [
      { id: "dlq-alert-test", timestamp: new Date(), attempts: 1, body: { eventId: id } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, testEnv, ctx);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["dlq-alert-test"]);
    expect(
      await env.DB.prepare("SELECT status, error FROM provider_events WHERE id = ?")
        .bind(id)
        .first(),
    ).toEqual({ status: "failed", error: privateData });
    await run(testEnv, Date.now() + minute);

    expect(send.mock.calls.map(([message]) => (message as EmailMessageBuilder).text)).toEqual(
      expect.arrayContaining([
        "Found 1 failed provider event. Review Events in Ownkey.",
        "The provider event dead-letter queue contains or recently received messages. Review Queues in Cloudflare.",
      ]),
    );
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("uses native email DLQ backlog when the observation fails, even if analytics is unavailable", async () => {
    backlog(env.ALERTS_EMAIL_DLQ, 1);
    vi.spyOn(env.FILES, "head").mockRejectedValue(new Error(privateData));
    const fetchMetrics = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ errors: [privateData] }, { status: 403 }));
    vi.stubGlobal("fetch", fetchMetrics);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = sender();
    await run(bindings(send));
    expect(send).toHaveBeenCalledExactlyOnceWith({
      to,
      from,
      subject: "Ownkey staging alert",
      text: "The email dead-letter queue contains or recently received messages. Review Queues in Cloudflare.",
    });
    expect(errors.mock.calls.map(([line]) => JSON.parse(line).source)).toEqual(
      expect.arrayContaining(["email_dlq", "worker_errors"]),
    );
    expect(JSON.stringify(errors.mock.calls)).not.toContain(secret);
  });

  it("rechecks runtime errors before a new spike ages out during delivery backoff", async () => {
    const start = Date.UTC(2030, 0, 2, 12);
    const send = sender().mockRejectedValue(new Error("delivery unavailable"));
    vi.stubGlobal("fetch", async () => analytics(100, 5));
    for (const offset of [10, 20, 30]) {
      vi.setSystemTime(start + offset * minute);
      await run(bindings(send));
    }
    send.mockReset().mockResolvedValue({ messageId: "recovered" });
    vi.setSystemTime(start + 60 * minute);
    await run(bindings(send));
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("Worker runtime errors") }),
    );
  });

  it("queries the configured Worker and alerts only when both error thresholds are met", async () => {
    const tick = Date.now();
    const fetchMetrics = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValueOnce(analytics(80, 4))
      .mockResolvedValueOnce(analytics(101, 5))
      .mockResolvedValueOnce(analytics(100, 5));
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      fetchMetrics(new Request(input, init)),
    );
    const send = sender();
    const testEnv = bindings(send);
    await run(testEnv, tick);
    await run(testEnv, tick + 10 * minute);
    expect(send).not.toHaveBeenCalled();
    await run(testEnv, tick + 20 * minute);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      to,
      from,
      subject: "Ownkey staging alert",
      text: "Cloudflare reported 5 Worker runtime errors across 100 invocations in 30 minutes.",
    });
    const request = fetchMetrics.mock.calls[0]?.[0];
    expect(request?.url).toBe("https://api.cloudflare.com/client/v4/graphql");
    expect(request?.redirect).toBe("manual");
    expect(request?.headers.get("Authorization")).toBe("Bearer synthetic-test-token");
    expect(await request?.json()).toEqual({
      query: expect.stringContaining("sum { requests errors }"),
      variables: {
        accountTag: cloudflare.ALERTS_CF_ACCOUNT_ID,
        scriptName: cloudflare.ALERTS_CF_WORKER_NAME,
        start: new Date(tick - 35 * minute).toISOString(),
        end: new Date(tick - 5 * minute).toISOString(),
      },
    });
  });

  it("rejects a GraphQL error even with apparently usable data and checks again next tick", async () => {
    const fetchMetrics = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ ...((await analytics(10, 5).json()) as object), errors: [privateData] }),
      )
      .mockResolvedValueOnce(analytics(10, 5));
    vi.stubGlobal("fetch", fetchMetrics);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = sender();
    const testEnv = bindings(send);
    await run(testEnv);
    expect(send).not.toHaveBeenCalled();
    expect(JSON.parse(errors.mock.calls[0]![0])).toMatchObject({
      msg: "operational_alert_check_failed",
      source: "worker_errors",
    });
    expect(JSON.stringify(errors.mock.calls)).not.toContain(secret);
    await run(testEnv);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("fails closed on an unavailable deduplication store and leaves queue recovery running", async () => {
    const tick = Date.now();
    const seed = await seedProvider();
    await seed("failed", tick - minute);
    const pending = await seed("pending", tick - 20 * minute);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const puts = vi.spyOn(env.FILES, "put").mockRejectedValueOnce(new Error(privateData));
    const requeued = vi.spyOn(env.EVENTS, "sendBatch");
    const send = sender();
    await run(bindings(send), tick);
    expect(requeued).toHaveBeenCalledWith([{ body: { eventId: pending } }]);
    expect(send).not.toHaveBeenCalled();
    expect(JSON.parse(errors.mock.calls[0]![0])).toMatchObject({
      msg: "operational_alert_check_failed",
      source: "provider_events_failed",
    });
    puts.mockRestore();
    await run(bindings(send), tick + 10 * minute);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("reports a provider source failure while delivering the email DLQ alert", async () => {
    backlog(env.ALERTS_EMAIL_DLQ, 1);
    vi.spyOn(env.DB, "prepare").mockImplementation(() => {
      throw new Error(privateData);
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = sender();
    await expect(run(bindings(send))).rejects.toThrow(privateData);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      to,
      from,
      subject: "Ownkey staging alert",
      text: "The email dead-letter queue contains or recently received messages. Review Queues in Cloudflare.",
    });
    expect(JSON.parse(errors.mock.calls[0]![0])).toMatchObject({
      msg: "operational_alert_check_failed",
      source: "provider_events_failed",
    });
    expect(JSON.stringify(errors.mock.calls)).not.toContain(secret);
  });
});
