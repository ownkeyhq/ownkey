import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import type { MailMessage } from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emailQuota } from "../src/email-budget";
import worker from "../src/index";
import { clientIp, type Json, origin, seedCatalog, seedSeller } from "./helpers";

const app = "https://app-staging.ownkey.dev";
const bindings = { ...env, EMAIL_FROM: "noreply@example.test" } as Env;
let queued: { message: MailMessage; delaySeconds: number }[];
let email: string;
let buyerRequest: Json;
let seq = 0;

beforeEach(async () => {
  queued = [];
  vi.spyOn(env.EMAIL_QUEUE, "send").mockImplementation(async (message, options) => {
    queued.push({ message: message as MailMessage, delaySeconds: options?.delaySeconds ?? 0 });
    return undefined as never;
  });
  vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "synthetic" });
  seq += 1;
  email = `reader${seq}@example.test`;
  const seller = await seedSeller(`Login links ${seq}`);
  const { brand } = await seedCatalog(seller, `-login-${seq}`);
  buyerRequest = { brand: brand.id, email };
  await env.DB.batch([
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      `cus_login${seq}`,
      seller.sellerId,
      email,
    ),
    env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(`usr_login${seq}`, email),
    env.DB.prepare(
      "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
    ).bind(`sus_login${seq}`, seller.sellerId, `usr_login${seq}`),
  ]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function request(url: string, body: Json) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": clientIp(),
        ...(url.startsWith(app) ? { Origin: app } : {}),
      },
      body: JSON.stringify(body),
    }),
    bindings,
    ctx,
  );
  expect(await response.json()).toEqual({ sent: true });
  return ctx;
}
const askAsBuyer = () => request(`${origin}/v1/account/sign-in-links`, buyerRequest);
const askAsSeller = () => request(`${app}/app/sign-in`, { email });

async function consume(messages: MailMessage[]) {
  const ctx = createExecutionContext();
  const batch = createMessageBatch(
    `ownkey-email-${env.ENVIRONMENT}`,
    messages.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })),
  );
  await worker.queue(batch, bindings, ctx);
  return getQueueResult(batch, ctx);
}

const links = () =>
  vi
    .mocked(env.EMAIL.send)
    .mock.calls.map(([mail]) => ("text" in mail ? /https:\/\/\S+/.exec(mail.text ?? "")?.[0] : ""));

async function rows() {
  const { results } = await env.DB.prepare(
    "SELECT status, attempts, error FROM emails WHERE template = 'login_link' AND \"to\" = ?",
  )
    .bind(email)
    .all<Json>();
  return results;
}

function hangOnce() {
  vi.mocked(env.EMAIL.send).mockImplementationOnce(() => new Promise(() => undefined));
}
const fakeTimeouts = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

it.each([
  ["buyer", askAsBuyer],
  ["seller", askAsSeller],
])(
  "sends a %s login link without the queue and leaves the queued copy nothing to do",
  async (_, ask) => {
    await waitOnExecutionContext(await ask());
    expect(links()).toEqual([expect.stringContaining("ownkey_code=okc_")]);
    expect(await rows()).toEqual([{ status: "sent", attempts: 1, error: null }]);
    expect(queued).toEqual([
      {
        message: { emailId: expect.any(String), sealedLink: expect.any(String) },
        delaySeconds: 20,
      },
    ]);
    expect((await consume(queued.map((q) => q.message))).explicitAcks).toEqual(["m0"]);
    expect(links()).toHaveLength(1);
  },
);

it("delivers the same link through the queue when the direct send fails", async () => {
  const quota = emailQuota(env);
  await runInDurableObject(quota, async (counter, state) => {
    await state.storage.deleteAll();
    for (let i = 0; i < 98; i++) counter.reserve("fantasma");
  });
  vi.mocked(env.EMAIL.send).mockRejectedValueOnce(new Error("synthetic refusal"));
  await waitOnExecutionContext(await askAsBuyer());
  expect(await rows()).toEqual([{ status: "failed", attempts: 1, error: "synthetic refusal" }]);
  expect((await quota.crossings()).email_spike).toBeUndefined();
  expect((await consume(queued.map((q) => q.message))).explicitAcks).toEqual(["m0"]);
  expect((await quota.crossings()).email_spike).toBeDefined();
  expect(links()).toHaveLength(2);
  expect(links()[1]).toBe(links()[0]);
  expect(await rows()).toEqual([{ status: "sent", attempts: 2, error: null }]);
});

it("rule-17: stays neutral during a quota outage and delivers via the queued copy after recovery", async () => {
  vi.spyOn(env.EMAIL_QUOTA, "getByName").mockImplementationOnce(() => {
    throw new Error("synthetic outage");
  });
  await waitOnExecutionContext(await askAsBuyer());
  expect(links()).toEqual([]);
  expect((await consume(queued.map((q) => q.message))).explicitAcks).toEqual(["m0"]);
  expect(links()).toHaveLength(1);
});

it("answers before a hung direct send and gives the link up to the queue after ten seconds", async () => {
  hangOnce();
  fakeTimeouts();
  const ctx = await askAsBuyer();
  await vi.waitFor(() => expect(links()).toHaveLength(1), { interval: 1 });
  await vi.advanceTimersByTimeAsync(10_000);
  await waitOnExecutionContext(ctx);
  expect(await rows()).toEqual([{ status: "failed", attempts: 1, error: "email send timed out" }]);
  expect((await consume(queued.map((q) => q.message))).explicitAcks).toEqual(["m0"]);
  expect(await rows()).toEqual([{ status: "sent", attempts: 2, error: null }]);
});

it("takes over a link whose Worker died mid-send by the time the queued copy arrives", async () => {
  await waitOnExecutionContext(await askAsBuyer());
  const claimedAgo = (ms: number) =>
    env.DB.prepare("UPDATE emails SET status = 'sending', updated_at = ? WHERE \"to\" = ?")
      .bind(new Date(Date.now() - ms).toISOString(), email)
      .run();
  const messages = queued.map((q) => q.message);
  await claimedAgo(5_000);
  expect((await consume(messages)).retryMessages).toHaveLength(1);
  expect(links()).toHaveLength(1);
  await claimedAgo(queued[0]!.delaySeconds * 1000);
  expect((await consume(messages)).explicitAcks).toEqual(["m0"]);
  expect(links()).toHaveLength(2);
  expect(await rows()).toEqual([{ status: "sent", attempts: 2, error: null }]);
});

it("keeps a link sent when the attempt it replaced fails afterwards", async () => {
  let fail = (_: Error) => {};
  vi.mocked(env.EMAIL.send).mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const ctx = await askAsBuyer();
  await vi.waitFor(() => expect(links()).toHaveLength(1));
  await env.DB.prepare('UPDATE emails SET updated_at = ? WHERE "to" = ?')
    .bind(new Date(Date.now() - 20_000).toISOString(), email)
    .run();
  await consume(queued.map((q) => q.message));
  fail(new Error("synthetic late refusal"));
  await waitOnExecutionContext(ctx);
  expect(await rows()).toEqual([{ status: "sent", attempts: 2, error: null }]);
});

it("sends the link when the queue refuses the fallback copy or never answers", async () => {
  vi.mocked(env.EMAIL_QUEUE.send).mockRejectedValueOnce(new Error("synthetic queue outage"));
  await waitOnExecutionContext(await askAsBuyer());
  expect(links()).toHaveLength(1);
  vi.mocked(env.EMAIL_QUEUE.send).mockImplementationOnce(() => new Promise(() => undefined));
  fakeTimeouts();
  const ctx = await askAsSeller();
  await vi.waitFor(() => expect(env.EMAIL_QUEUE.send).toHaveBeenCalledTimes(2), { interval: 1 });
  await vi.advanceTimersByTimeAsync(3_000);
  await waitOnExecutionContext(ctx);
  expect(links()).toHaveLength(2);
});

it("a link that neither the queue nor the mail service took is marked failed", async () => {
  vi.mocked(env.EMAIL_QUEUE.send).mockRejectedValue(new Error("synthetic queue outage"));
  vi.mocked(env.EMAIL.send).mockRejectedValue(new Error("synthetic mail outage"));
  await waitOnExecutionContext(await askAsBuyer());
  expect(await rows()).toEqual([{ status: "failed", attempts: 1, error: "synthetic mail outage" }]);
});

it("gives up on a hung send in the email queue and delivers the messages behind it", async () => {
  vi.mocked(env.EMAIL.send).mockRejectedValue(new Error("synthetic outage"));
  await waitOnExecutionContext(await askAsBuyer());
  await waitOnExecutionContext(await askAsSeller());
  vi.mocked(env.EMAIL.send).mockReset();
  vi.mocked(env.EMAIL.send).mockResolvedValue({ messageId: "synthetic" });
  hangOnce();
  fakeTimeouts();
  const batch = consume(queued.map((q) => q.message));
  await vi.waitFor(() => expect(links()).toHaveLength(1), { interval: 1 });
  await vi.advanceTimersByTimeAsync(59_000);
  expect(await rows()).toContainEqual(expect.objectContaining({ status: "sending" }));
  await vi.advanceTimersByTimeAsync(1_000);
  const result = await batch;
  expect(result.retryMessages).toEqual([{ msgId: "m0" }]);
  expect(result.explicitAcks).toEqual(["m1"]);
  expect(links()).toHaveLength(2);
});

it("sends a person's other sellers their links when the queue is down and one send fails", async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sellers (id, name) VALUES (?, 'Second')").bind(`sel_second${seq}`),
    env.DB.prepare(
      "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
    ).bind(`sus_second${seq}`, `sel_second${seq}`, `usr_login${seq}`),
  ]);
  vi.mocked(env.EMAIL_QUEUE.send).mockRejectedValue(new Error("synthetic queue outage"));
  vi.mocked(env.EMAIL.send).mockRejectedValueOnce(new Error("synthetic refusal"));
  await waitOnExecutionContext(await askAsSeller());
  expect((await rows()).map((row) => row.status).sort()).toEqual(["failed", "sent"]);
});
