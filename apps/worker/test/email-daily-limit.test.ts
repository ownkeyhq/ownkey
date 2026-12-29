import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, type Json, type Seller, seedCatalog, seedSeller } from "./helpers";

const bindings = { ...env, EMAIL_FROM: "noreply@example.test" } as Env;
const day = 86_400_000;
// D1 fills created_at from its own clock, so the test day is the real one.
const noon = new Date(Math.floor(Date.now() / day) * day + day / 2);
let seq = 0;
let sent: string[];
let delayed: { message: Json; delaySeconds: number }[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: noon });
  sent = [];
  delayed = [];
  vi.spyOn(env.EMAIL, "send").mockImplementation(async (mail) => {
    sent.push(String((mail as Json).to));
    return { messageId: `<limit-${crypto.randomUUID()}@example.test>` };
  });
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "send").mockImplementation(async (message, options) => {
    delayed.push({ message, delaySeconds: options?.delaySeconds ?? 0 });
    return undefined as never;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Plan = { trial?: string; plan?: string; subscription?: string };
const trial: Plan = { trial: "2099-01-01T00:00:00.000Z" };
const endedTrial: Plan = { trial: "2020-01-01T00:00:00.000Z" };

async function shop({ trial: endsAt, plan, subscription }: Plan) {
  seq += 1;
  const seller = await seedSeller(`Daily limit ${seq}`);
  const catalog = await seedCatalog(seller, `-limit-${seq}`);
  await env.DB.prepare("UPDATE sellers SET trial_ends_at = ?, plan = ? WHERE id = ?")
    .bind(endsAt ?? null, plan ?? null, seller.sellerId)
    .run();
  if (subscription) {
    await env.DB.prepare(
      `INSERT INTO seller_hosted_billing (id, seller_id, subscription_id, subscription_status)
        VALUES (?, ?, ?, ?)`,
    )
      .bind(`shb_limit${seq}`, seller.sellerId, `sub_limit${seq}`, subscription)
      .run();
  }
  const to = `reader${seq}@example.test`;
  const customer = `cus_limit${seq}`;
  const license = `lic_limit${seq}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customer,
      seller.sellerId,
      to,
    ),
    env.DB.prepare(
      `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'manual')`,
    ).bind(
      license,
      seller.sellerId,
      `KEY-LIMIT-${seq}`,
      `KEY-LIMIT-${seq}`,
      catalog.product.id,
      catalog.plan.id,
      customer,
    ),
  ]);
  return { seller, brand: catalog.brand.id as string, customer, license, to };
}
type Shop = Awaited<ReturnType<typeof shop>>;

async function sentEarlier(
  { seller, brand, customer, license, to }: Shop,
  count: number,
  at = noon,
) {
  seq += 1;
  await env.DB.prepare(
    `INSERT INTO emails (id, seller_id, customer_id, brand_id, license_id, template, "to", status, attempts, sent_at, created_at)
      SELECT 'eml_past${seq}_' || value, ?1, ?2, ?3, ?4, 'license_issued', ?5, 'sent', 1, ?6, ?6
      FROM json_each(?7)`,
  )
    .bind(
      seller.sellerId,
      customer,
      brand,
      license,
      to,
      at.toISOString(),
      JSON.stringify(Array.from({ length: count }, (_, i) => i)),
    )
    .run();
}

async function resend(seller: Seller, license: string): Promise<string> {
  const { status, body } = await api(seller.admin, "POST", `/v1/licenses/${license}/resend-email`);
  expect(status).toBe(200);
  return body.id;
}

async function deliver(...ids: string[]) {
  const ctx = createExecutionContext();
  const batch = createMessageBatch(
    "ownkey-email-staging",
    ids.map((emailId, i) => ({
      id: `m${i}`,
      timestamp: new Date(),
      attempts: 1,
      body: { emailId },
    })),
  );
  await worker.queue(batch, bindings, ctx);
  await waitOnExecutionContext(ctx);
  return getQueueResult(batch, ctx);
}

const emailRow = (id: string) =>
  env.DB.prepare("SELECT status, error, attempts FROM emails WHERE id = ?").bind(id).first();

it("holds the emails over a trial's daily limit until the next UTC day", async () => {
  const world = await shop(trial);
  const other = await shop(trial);
  await sentEarlier(world, 49);
  await sentEarlier(world, 30, new Date(noon.getTime() - day));
  const last = await resend(world.seller, world.license);
  const waiting = await resend(world.seller, world.license);
  const neighbor = await resend(other.seller, other.license);

  const result = await deliver(last, waiting, neighbor);
  expect(result.explicitAcks).toHaveLength(3);
  expect(sent).toEqual([world.to, other.to]);
  expect(delayed).toEqual([{ message: { emailId: waiting }, delaySeconds: 12 * 3600 }]);
  expect(await emailRow(waiting)).toEqual({
    status: "queued",
    error: "daily email limit reached",
    attempts: 1,
  });

  vi.setSystemTime(new Date(noon.getTime() + 12 * 3_600_000));
  await deliver(waiting);
  expect(sent).toEqual([world.to, other.to, world.to]);
  expect(await emailRow(waiting)).toMatchObject({ status: "sent", error: null });
});

it("lets only one of two deliveries take the last email of the day", async () => {
  const world = await shop(trial);
  await sentEarlier(world, 49);
  const ids = [
    await resend(world.seller, world.license),
    await resend(world.seller, world.license),
  ];
  await Promise.all(ids.map((id) => deliver(id)));
  expect(sent).toEqual([world.to]);
  expect(delayed).toHaveLength(1);
});

it("records a waiting email before it goes back to the queue", async () => {
  const world = await shop(trial);
  await sentEarlier(world, 50);
  const id = await resend(world.seller, world.license);
  let queued: unknown;
  vi.mocked(env.EMAIL_QUEUE.send).mockImplementation(async () => {
    queued = await emailRow(id);
    return undefined as never;
  });
  await deliver(id);
  expect(queued).toMatchObject({ status: "queued", attempts: 1 });
});

it("gives the place of a send that died to another email, and holds the dead one", async () => {
  const world = await shop(trial);
  await sentEarlier(world, 49);
  const dead = await resend(world.seller, world.license);
  await env.DB.prepare("UPDATE emails SET status = 'sending', updated_at = ? WHERE id = ?")
    .bind(new Date(noon.getTime() - 6 * 60_000).toISOString(), dead)
    .run();
  await deliver(await resend(world.seller, world.license));
  expect(sent).toEqual([world.to]);

  const result = await deliver(dead);
  expect(result.explicitAcks).toHaveLength(1);
  expect(delayed).toMatchObject([{ message: { emailId: dead } }]);
  expect(await emailRow(dead)).toMatchObject({ status: "queued" });
});

it("stops an email that found no free day in three days", async () => {
  const world = await shop(trial);
  const id = await resend(world.seller, world.license);
  vi.setSystemTime(new Date(noon.getTime() + 3 * day + 60_000 + day / 2));
  await sentEarlier(world, 50, new Date());
  await deliver(id);
  expect(sent).toEqual([]);
  expect(delayed).toEqual([]);
  expect(await emailRow(id)).toMatchObject({
    status: "failed",
    error: "daily email limit reached",
  });
});

it.each<[string, Plan, number, boolean]>([
  ["an ended trial", endedTrial, 50, false],
  ["Start", { plan: "start" }, 999, true],
  ["Start", { plan: "start" }, 1_000, false],
  ["Business", { plan: "business" }, 1_000, true],
  ["an ended subscription", { ...endedTrial, subscription: "canceled" }, 999, true],
  ["an unfinished subscription", { ...endedTrial, subscription: "incomplete" }, 50, false],
  ["an operator-managed seller", {}, 1_200, true],
])("applies the daily limit of %s (%#)", async (_, plan, count, sends) => {
  const world = await shop(plan);
  await sentEarlier(world, count);
  await deliver(await resend(world.seller, world.license));
  expect(sent).toEqual(sends ? [world.to] : []);
});

it("keeps sign-in links outside the limit, and limits the ones a seller sends", async () => {
  const world = await shop(trial);
  await sentEarlier(world, 60);
  const path = `/v1/customers/${world.customer}/sign-in-link`;
  const link = () => api(world.seller.admin, "POST", path, { brand: world.brand });
  const earlier = (kind: string, count: number) =>
    env.DB.prepare(
      `INSERT INTO emails (id, seller_id, brand_id, template, "to", status, dedupe_key, created_at)
        SELECT ?1 || value, ?2, ?3, 'login_link', 'x@example.test', 'sent', ?4 || value, ?5
        FROM json_each(?6)`,
    )
      .bind(
        `eml_${kind}${seq}_`,
        world.seller.sellerId,
        world.brand,
        kind === "seller" ? `seller_link:${noon.toISOString().slice(0, 10)}:` : null,
        noon.toISOString(),
        JSON.stringify(Array.from({ length: count }, (_, i) => i)),
      )
      .run();
  // Links that buyers request leave the seller's own ones alone.
  await earlier("buyer", 60);
  await earlier("seller", 48);
  expect((await link()).status).toBe(200);
  expect((await link()).status).toBe(200);
  const refused = await link();
  expect(refused.status).toBe(429);
  expect(refused.body.error.code).toBe("rate_limited");
});
