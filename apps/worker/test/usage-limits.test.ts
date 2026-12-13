import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  env,
  getQueueResult,
} from "cloudflare:test";
import { applyUsageLimits, newId } from "@ownkey/core";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { seedCatalog, seedSeller } from "./helpers";

const start = Date.parse("2030-01-01T03:00:00Z");
const day = 86_400_000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function fixture(plan: string | null = "start", name = "Fixture", count = 501) {
  const seller = await seedSeller(name);
  const { sellerId } = seller;
  const { plan: productPlan, product } = await seedCatalog(
    seller,
    `-${sellerId.replaceAll("_", "-")}`,
  );
  const ownerId = newId("usr");
  const owner = `${ownerId}@example.test`;
  const customer = newId("cus");
  await env.DB.batch([
    env.DB.prepare("UPDATE sellers SET plan = ? WHERE id = ?").bind(plan, sellerId),
    env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(ownerId, owner),
    env.DB.prepare(
      "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
    ).bind(newId("sus"), sellerId, ownerId),
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customer,
      sellerId,
      `${customer}@example.test`,
    ),
    env.DB.prepare(`
      WITH RECURSIVE keys(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM keys WHERE n < ?)
      INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
      SELECT ? || '_' || n, ?, 'TST-' || n, 'TST-' || n, ?, ?, ?, 'manual' FROM keys
    `).bind(count, newId("lic"), sellerId, product.id, productPlan.id, customer),
  ]);
  return {
    sellerId,
    owner,
    plan: () =>
      env.DB.prepare("SELECT plan FROM sellers WHERE id = ?").bind(sellerId).first("plan"),
    notices: async () =>
      (
        await env.DB.prepare(
          "SELECT id, status FROM emails WHERE seller_id = ? AND template = 'usage_limit' ORDER BY created_at, id",
        )
          .bind(sellerId)
          .all<{ id: string; status: string }>()
      ).results,
    setExpiry: (paidUntil: string | null) =>
      env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE seller_id = ? AND key = 'TST-501'")
        .bind(paidUntil, sellerId)
        .run(),
  };
}

function tick(days: number) {
  const time = start + days * day;
  vi.setSystemTime(time);
  return worker.scheduled(
    createScheduledController({ cron: "0 3 * * *", scheduledTime: time }),
    env,
    createExecutionContext(),
  );
}

async function deliver(emailId: string) {
  const batch = createMessageBatch("ownkey-email-staging", [
    { id: newId("eml"), timestamp: Date.now(), attempts: 1, body: { emailId } },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  return getQueueResult(batch, ctx);
}

it("sends one notice per crossing and advances after the full grace period", async () => {
  const seller = await fixture("start", "Fixture", 1_001);
  const queue = vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  const mail = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "synthetic-email" });
  await Promise.all([tick(0), tick(0)]);
  const notices = await seller.notices();
  expect(notices).toEqual([{ id: expect.any(String), status: "queued" }]);
  const first = notices[0]!;
  expect(
    queue.mock.calls.flatMap(([messages]) => Array.from(messages, ({ body }) => body)),
  ).toEqual([{ emailId: first.id }]);

  await tick(32);
  expect(await seller.plan()).toBe("start");
  const delayed = vi.spyOn(env.EMAIL_QUEUE, "send").mockResolvedValue(undefined as never);
  vi.setSystemTime(start + 32 * day - 1_000);
  await deliver(first.id);
  expect(mail).not.toHaveBeenCalled();
  expect(delayed).toHaveBeenCalledWith({ emailId: first.id }, { delaySeconds: 1 });
  vi.setSystemTime(start + 32 * day);
  await deliver(first.id);
  expect(mail).not.toHaveBeenCalled();
  expect(delayed).toHaveBeenLastCalledWith({ emailId: first.id }, { delaySeconds: 1 });
  vi.setSystemTime(start + 32 * day + 1_000);
  await deliver(first.id);
  await deliver(first.id);
  expect(mail).toHaveBeenCalledTimes(1);
  expect(mail).toHaveBeenCalledWith(
    expect.objectContaining({
      to: seller.owner,
      replyTo: "support@ownkey.dev",
      subject: "Your Ownkey account is over the Start plan limit",
      text: expect.stringContaining(
        "Your account has 1,001 valid license keys. The Start plan includes up to 500. Nothing stops working.\n\nIf you are still over the limit on Mar 5, 2030, your plan moves to Indie, which includes up to 1,000 keys for $15 a month. Questions: reply to this email.",
      ),
    }),
  );
  await tick(62);
  expect(await seller.plan()).toBe("start");
  await Promise.all([tick(63), tick(63)]);
  expect(await seller.plan()).toBe("indie");
  expect(await seller.notices()).toHaveLength(1);
  await tick(64);
  expect(await seller.plan()).toBe("indie");
  expect(await seller.notices()).toHaveLength(2);
  await tick(0);
  expect(await seller.plan()).toBe("indie");
  expect(await seller.notices()).toHaveLength(2);
});

it.each([false, true])(
  "resets the clock at the inclusive limit (notice sent: %s)",
  async (sent) => {
    const seller = await fixture();
    vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
    const mail = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "synthetic-email" });
    await tick(0);
    const first = (await seller.notices())[0]!;
    if (sent) {
      vi.setSystemTime(start + 1_000);
      await deliver(first.id);
    }
    const expiry = new Date(start + day).toISOString();
    await seller.setExpiry(expiry);
    await tick(1);
    await deliver(first.id);
    expect(mail).toHaveBeenCalledTimes(sent ? 1 : 0);
    await seller.setExpiry(null);
    await tick(2);
    const second = (await seller.notices())[1]!;
    expect(second).toEqual({ id: expect.any(String), status: "queued" });
    vi.setSystemTime(start + 2 * day + 1_000);
    await deliver(second.id);
    await tick(32);
    expect(await seller.plan()).toBe("start");
    await tick(33);
    expect(await seller.plan()).toBe("indie");
  },
);

it.each([
  ["nK", "start"],
  ["Operator-managed", null],
  ["Trial", null],
] as const)("records usage but does not notify %s", async (name, plan) => {
  const seller = await fixture(plan, name);
  if (name === "Trial") {
    await env.DB.prepare("UPDATE sellers SET trial_ends_at = ? WHERE id = ?")
      .bind(new Date(start + 14 * day).toISOString(), seller.sellerId)
      .run();
  }
  await tick(0);
  expect(await seller.notices()).toEqual([]);
  expect(await seller.plan()).toBe(plan);
  expect(
    await env.DB.prepare("SELECT valid_licenses FROM usage_daily WHERE seller_id = ?")
      .bind(seller.sellerId)
      .first("valid_licenses"),
  ).toBe(501);
});

it("leaves Scale 100K in place and tells the owner to reply", async () => {
  const seller = await fixture("scale_100k", "Scale fixture", 1);
  const mail = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "synthetic-email" });
  async function observe(days: number) {
    const time = start + days * day;
    const date = new Date(time).toISOString().slice(0, 10);
    vi.setSystemTime(time);
    await env.DB.prepare(
      "INSERT INTO usage_daily (id, seller_id, date, valid_licenses) VALUES (?, ?, ?, 100001)",
    )
      .bind(newId("usd"), seller.sellerId, date)
      .run();
    await applyUsageLimits(env.DB, time);
  }
  await observe(0);
  const [notice] = await seller.notices();
  expect(notice).toBeDefined();
  await deliver(notice!.id);
  expect(mail).toHaveBeenCalledWith(
    expect.objectContaining({
      to: seller.owner,
      replyTo: "support@ownkey.dev",
      subject: "Your Ownkey account is over the Scale 100K plan limit",
      text: expect.stringContaining(
        "Accounts above 100,000 keys are priced by agreement. Reply to this email and we will set up a plan.",
      ),
    }),
  );
  await observe(31);
  expect(await seller.plan()).toBe("scale_100k");
  expect(await seller.notices()).toEqual([{ id: notice!.id, status: "sent" }]);
});

it("recovers a notice when publishing to the email queue fails", async () => {
  const seller = await fixture();
  const queue = vi
    .spyOn(env.EMAIL_QUEUE, "sendBatch")
    .mockRejectedValueOnce(new Error("queue down"));
  await expect(tick(0)).rejects.toThrow("queue down");
  const [notice] = await seller.notices();
  expect(notice).toEqual({ id: expect.any(String), status: "queued" });
  await tick(0);
  queue.mockClear().mockResolvedValue(undefined as never);
  vi.setSystemTime(start + 11 * 60_000);
  await worker.scheduled(
    createScheduledController({ cron: "*/10 * * * *", scheduledTime: Date.now() }),
    env,
    createExecutionContext(),
  );
  expect(
    queue.mock.calls.flatMap(([messages]) => Array.from(messages, ({ body }) => body)),
  ).toContainEqual({ emailId: notice!.id });
  expect(await seller.notices()).toEqual([notice]);
});

it("applies hosted limits to signups with the same name as the internal seller", async () => {
  const seller = await fixture("start", "nK");
  await env.DB.prepare("UPDATE sellers SET trial_ends_at = ? WHERE id = ?")
    .bind(new Date(start - day).toISOString(), seller.sellerId)
    .run();
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  const mail = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "synthetic-email" });
  await tick(0);
  const [notice] = await seller.notices();
  expect(notice).toEqual({ id: expect.any(String), status: "queued" });
  vi.setSystemTime(start + 1_000);
  await deliver(notice!.id);
  expect(mail).toHaveBeenCalledWith(expect.objectContaining({ to: seller.owner }));
  await tick(31);
  expect(await seller.plan()).toBe("indie");
});

it("retries the same notice after a lasting email outage", async () => {
  const seller = await fixture("start", "Fixture", 502);
  const queue = vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  const mail = vi.spyOn(env.EMAIL, "send").mockRejectedValueOnce(new Error("email service down"));
  await tick(0);
  const [notice] = await seller.notices();
  expect(notice).toBeDefined();
  vi.setSystemTime(start + 1_000);
  await deliver(notice!.id);
  expect(await seller.notices()).toEqual([{ id: notice!.id, status: "failed" }]);
  await seller.setExpiry(new Date(start + day).toISOString());
  queue.mockClear();
  await tick(1);
  await tick(1);
  expect(
    queue.mock.calls.flatMap(([messages]) => Array.from(messages, ({ body }) => body)),
  ).toEqual([{ emailId: notice!.id }]);
  mail.mockResolvedValue({ messageId: "synthetic-email" });
  vi.setSystemTime(start + day + 1_000);
  await deliver(notice!.id);
  expect(await seller.notices()).toEqual([{ id: notice!.id, status: "sent" }]);
  expect(mail).toHaveBeenLastCalledWith(
    expect.objectContaining({
      text: expect.stringContaining("Your account has 501 valid license keys."),
    }),
  );
  await tick(31);
  expect(await seller.plan()).toBe("start");
  await tick(32);
  expect(await seller.plan()).toBe("indie");
});

it("skips a notice when a newer daily count is already back at the limit", async () => {
  const seller = await fixture();
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  const mail = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "synthetic-email" });
  await tick(0);
  const [notice] = await seller.notices();
  expect(notice).toBeDefined();
  const tomorrow = new Date(start + day).toISOString().slice(0, 10);
  await env.DB.prepare(
    "INSERT INTO usage_daily (id, seller_id, date, valid_licenses) VALUES (?, ?, ?, 500)",
  )
    .bind(newId("usd"), seller.sellerId, tomorrow)
    .run();
  vi.setSystemTime(start + day + 1_000);
  await deliver(notice!.id);
  expect(mail).not.toHaveBeenCalled();
});
