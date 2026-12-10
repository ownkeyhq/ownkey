import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, it, vi } from "vitest";
import { sellerDataTables } from "../../../packages/core/src/exports/seller-data";
import worker from "../src/index";
import { api, type Json, seedCatalog, seedSeller } from "./helpers";

const bindings = { ...env, EMAIL_FROM: "noreply@example.test" } as Env;
let seq = 0;

afterEach(() => vi.restoreAllMocks());

type Outcome = { status: string; at: string; reason?: string; recipient?: string };

function event(messageId: string, { status, at, reason, recipient }: Outcome) {
  return {
    type: `cf.email.sending.message.${status}`,
    source: { type: "email.sending", zoneId: "zone", domain: "example.test" },
    payload: {
      eventId: `${status}-${at}`,
      messageId,
      sender: "noreply@example.test",
      recipient: recipient ?? "reader@example.test",
      subject: "Private subject",
      terminal: status !== "deferred",
      delivery: { status, ...(reason ? { smtpResponse: reason } : {}) },
      ...(reason ? { bounce: { type: "soft", classification: "x", reason } } : {}),
    },
    metadata: {
      accountId: "a",
      eventSubscriptionId: "s",
      eventSchemaVersion: 1,
      eventTimestamp: at,
    },
  };
}

async function consume(queue: string, bodies: unknown[]) {
  const ctx = createExecutionContext();
  const batch = createMessageBatch(
    `${queue}-staging`,
    bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })),
  );
  await worker.queue(batch, bindings, ctx);
  await waitOnExecutionContext(ctx);
  return getQueueResult(batch, ctx);
}
const events = (...bodies: unknown[]) => consume("ownkey-email-events", bodies);

async function customerWithEmail() {
  seq += 1;
  const seller = await seedSeller(`Delivery ${seq}`);
  const { brand, product, plan } = await seedCatalog(seller, `-delivery-${seq}`);
  const customer = `cus_delivery${seq}`;
  await env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)")
    .bind(customer, seller.sellerId, `reader${seq}@example.test`)
    .run();
  const license = `lic_delivery${seq}`;
  const email = `eml_delivery${seq}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'manual')`,
    ).bind(license, seller.sellerId, `KEY-${seq}`, `KEY-${seq}`, product.id, plan.id, customer),
    env.DB.prepare(
      `INSERT INTO emails (id, seller_id, customer_id, brand_id, license_id, template, "to", status)
       VALUES (?, ?, ?, ?, ?, 'license_issued', ?, 'queued')`,
    ).bind(email, seller.sellerId, customer, brand.id, license, `reader${seq}@example.test`),
  ]);
  return { seller, customer, email };
}

async function send(email: string, messageId: string) {
  vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId });
  return consume("ownkey-email", [{ emailId: email }]);
}

async function shown({ seller, customer }: { seller: { read: string }; customer: string }) {
  const { status, body } = await api(seller.read, "GET", `/v1/customers/${customer}/emails`);
  expect(status).toBe(200);
  return body.emails[0] as Json;
}

async function exportedEmails(sellerId: string) {
  for await (const { name, columns, pages } of sellerDataTables({
    db: drizzle(env.DB),
    auth: { sellerId } as never,
  })) {
    if (name !== "emails") continue;
    const rows: Record<string, unknown>[] = [];
    for await (const page of pages) rows.push(...page);
    return { columns, rows };
  }
  throw new Error("emails are not exported");
}

const row = (messageId: string) =>
  env.DB.prepare(
    "SELECT status, status_at, delivered_at, error, error_at FROM email_deliveries WHERE message_id = ?",
  )
    .bind(messageId)
    .first();

it("shows when the recipient's server accepted a sent email, and why it was late", async () => {
  const world = await customerWithEmail();
  const id = "<late@example.test>";
  expect((await send(world.email, id)).explicitAcks).toEqual(["m0"]);
  expect(await shown(world)).toMatchObject({
    status: "sent",
    delivery_status: null,
    delivered_at: null,
    delivery_error: null,
  });
  await events(
    event(id, {
      status: "deferred",
      at: "2026-12-10T10:00:00.000Z",
      reason: "451 4.7.1 Greylisted",
    }),
  );
  expect(await shown(world)).toMatchObject({
    delivery_status: "deferred",
    delivered_at: null,
    delivery_error: "451 4.7.1 Greylisted",
  });
  await events(event(id, { status: "delivered", at: "2026-12-10T10:10:00.000Z" }));
  expect(await shown(world)).toMatchObject({
    status: "sent",
    delivery_status: "delivered",
    delivered_at: "2026-12-10T10:10:00.000Z",
    delivery_error: "451 4.7.1 Greylisted",
  });
});

it("keeps an event that arrives before the message id is stored", async () => {
  const world = await customerWithEmail();
  const id = "<early@example.test>";
  await events(event(id, { status: "delivered", at: "2026-12-10T10:00:00.000Z" }));
  expect(await shown(world)).toMatchObject({ delivery_status: null });
  await send(world.email, id);
  expect(await shown(world)).toMatchObject({
    delivery_status: "delivered",
    delivered_at: "2026-12-10T10:00:00.000Z",
  });
});

it("ends in the same state for every order of repeated events", async () => {
  const outcomes: Outcome[] = [
    { status: "deferred", at: "2026-12-10T10:00:00.000Z", reason: "451 first" },
    { status: "deferred", at: "2026-12-10T10:01:00.000Z", reason: "451 second" },
    { status: "delivered", at: "2026-12-10T10:02:00.000Z" },
    { status: "bounced", at: "2026-12-10T10:02:01.000Z", reason: "550 mailbox is gone" },
  ];
  const orders = (left: Outcome[]): Outcome[][] =>
    left.length === 0
      ? [[]]
      : left.flatMap((next) =>
          orders(left.filter((other) => other !== next)).map((rest) => [next, ...rest]),
        );
  for (const [subset, expected] of [
    [
      outcomes.slice(0, 3),
      {
        status: "delivered",
        status_at: "2026-12-10T10:02:00.000Z",
        delivered_at: "2026-12-10T10:02:00.000Z",
        error: "451 second",
        error_at: "2026-12-10T10:01:00.000Z",
      },
    ],
    [
      outcomes,
      {
        status: "bounced",
        status_at: "2026-12-10T10:02:01.000Z",
        delivered_at: "2026-12-10T10:02:00.000Z",
        error: "550 mailbox is gone",
        error_at: "2026-12-10T10:02:01.000Z",
      },
    ],
  ] as const) {
    for (const [i, order] of orders([...subset]).entries()) {
      const id = `<order-${subset.length}-${i}@example.test>`;
      await events(...[...order, ...order.slice(0, 2)].map((outcome) => event(id, outcome)));
      expect(await row(id), order.map(({ status }) => status).join()).toEqual(expected);
    }
  }
});

it("stores no addresses or subject from an event", async () => {
  const id = "<private@example.test>";
  const recipient = "jane.doe+shop@mail.example.test";
  await events(
    event(id, {
      status: "bounced",
      at: "2026-12-10T10:00:00.000Z",
      recipient,
      reason: `550 5.1.1 <${recipient.toUpperCase()}>: jane.doe+shop not found,\r\n forwarded to "Jane \\"JR\\" Roe"@example.test and other@example.test https://help.example.test/?user=jane%40mail.example.test`,
    }),
  );
  const stored = await env.DB.prepare("SELECT * FROM email_deliveries WHERE message_id = ?")
    .bind(id)
    .first<{ error: string }>();
  expect(stored?.error).toBe(
    "550 5.1.1 <[address]>: [address] not found, forwarded to [address] and [address] https://help.example.test/?user=[redacted]",
  );
  expect(JSON.stringify(stored)).not.toMatch(/jane|roe|shop|other@|noreply|Private subject/i);
});

it("acknowledges an event it cannot read and retries one it cannot store", async () => {
  const id = "<retry@example.test>";
  const delivered = event(id, { status: "delivered", at: "2026-12-10T10:00:00.000Z" });
  expect((await events({ type: "cf.email.sending.message.delivered" })).explicitAcks).toEqual([
    "m0",
  ]);
  const prepare = vi.spyOn(env.DB, "prepare").mockImplementation(() => {
    throw new Error("D1 is down");
  });
  const failed = await events(delivered);
  expect(failed.explicitAcks).toEqual([]);
  expect(failed.retryMessages).toEqual([{ msgId: "m0" }]);
  prepare.mockRestore();
  await events(delivered);
  expect(await row(id)).toMatchObject({ status: "delivered" });
});

it("shows the last message of an email that was sent twice", async () => {
  const world = await customerWithEmail();
  await send(world.email, "<first@example.test>");
  await events(
    event("<first@example.test>", {
      status: "bounced",
      at: "2026-12-10T10:00:00.000Z",
      reason: "550 no",
    }),
  );
  // The first attempt's row can be created last when that attempt stalled before recording it.
  await env.DB.batch([
    env.DB.prepare("UPDATE emails SET status = 'failed' WHERE id = ?").bind(world.email),
    env.DB.prepare(
      "UPDATE email_deliveries SET created_at = '2099-01-01T00:00:00.000Z' WHERE email_id = ?",
    ).bind(world.email),
  ]);
  await send(world.email, "<second@example.test>");
  await events(
    event("<second@example.test>", { status: "delivered", at: "2026-12-10T11:00:00.000Z" }),
  );
  expect(await shown(world)).toMatchObject({ delivery_status: "delivered", delivery_error: null });
  const { columns, rows } = await exportedEmails(world.seller.sellerId);
  expect([columns[0], ...columns.slice(-2)]).toEqual(["id", "delivery_status", "delivered_at"]);
  expect(rows).toEqual([
    expect.objectContaining({
      id: world.email,
      status: "sent",
      delivery_status: "delivered",
      delivered_at: "2026-12-10T11:00:00.000Z",
    }),
  ]);
});

it("acknowledges a sent email without waiting for its message id to be stored", async () => {
  const world = await customerWithEmail();
  vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "<slow@example.test>" });
  const prepare = env.DB.prepare.bind(env.DB);
  let store = () => {};
  const stalled = new Promise<void>((resolve) => {
    store = resolve;
  });
  vi.spyOn(env.DB, "prepare").mockImplementation((query) => {
    const prepared = prepare(query);
    if (!query.includes("INSERT INTO email_deliveries")) return prepared;
    const bind = prepared.bind.bind(prepared);
    prepared.bind = (...values) => {
      const bound = bind(...values);
      const run = bound.run.bind(bound);
      bound.run = (async () => {
        await stalled;
        return run();
      }) as typeof bound.run;
      return bound;
    };
    return prepared;
  });
  const ctx = createExecutionContext();
  const batch = createMessageBatch("ownkey-email-staging", [
    { id: "m0", timestamp: new Date(), attempts: 1, body: { emailId: world.email } },
  ]);
  await worker.queue(batch, bindings, ctx);
  expect(await row("<slow@example.test>")).toBeNull();
  store();
  expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["m0"]);
  await waitOnExecutionContext(ctx);
  expect(await row("<slow@example.test>")).toMatchObject({ status: null });
});

it("sends once, lists and exports emails before the delivery table exists", async () => {
  const world = await customerWithEmail();
  await env.DB.prepare("DROP TABLE email_deliveries").run();
  const result = await send(world.email, "<before@example.test>");
  expect(result.explicitAcks).toEqual(["m0"]);
  expect(env.EMAIL.send).toHaveBeenCalledTimes(1);
  expect(await shown(world)).toMatchObject({ status: "sent", delivery_status: null });
  expect((await exportedEmails(world.seller.sellerId)).rows).toEqual([
    expect.objectContaining({ id: world.email, delivery_status: null, delivered_at: null }),
  ]);
});
