import { env } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { explore } from "./explore";
import { api, type Json, type Seller, seedCatalog, seedSeller, upload } from "./helpers";
import {
  drain,
  fakeLemonSqueezyApi,
  licenseKey,
  order,
  periods,
  post,
  seedLicense,
  seedWorld,
  variants,
  webhookBody,
} from "./lemonsqueezy";
import { consumeEmails } from "./polar";

let seller: Seller;
let catalog: Awaited<ReturnType<typeof seedCatalog>>;
let writeKey: string;
const now = "2028-03-01T12:00:00.000Z";
const email = "buyer@example.test";
const shop = { source: "Shopify", store_id: "Shop-1" };

async function keyFor(owner: Seller, scope = "automation_write") {
  const result = await api(owner.admin, "POST", "/v1/api-keys", { name: "Zapier", scope });
  expect(result.status).toBe(200);
  return result.body.key as string;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  seller = await seedSeller();
  catalog = await seedCatalog(seller);
  writeKey = await keyFor(seller);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function purchase(order_id = "Order-A") {
  return {
    ...shop,
    brand_id: catalog.brand.id,
    product_id: catalog.product.id,
    plan_id: catalog.plan.id,
    order_id,
    line_id: "1",
    subscription_id: `Sub-${order_id}`,
    email,
    occurred_at: "2028-02-29T11:00:00+02:00",
  };
}

function change(license_id: string, operation_id: string, seconds: number) {
  return {
    license_id,
    operation_id,
    occurred_at: new Date(Date.parse(now) + seconds * 1000).toISOString(),
  };
}

const request = (path: string, body: unknown, key = writeKey) =>
  api(key, "POST", `/v1/automation/${path}`, body);

async function run(path: string, input: unknown, key = writeKey) {
  const result = await request(path, input, key);
  expect(result.status, result.body.error?.code).toBe(200);
  return result.body;
}

async function refuse(path: string, input: unknown, code: string, key = writeKey) {
  const result = await request(path, input, key);
  expect(result.status).toBe(code === "not_found" ? 404 : 409);
  expect(result.body.error.code).toBe(code);
  expect(result.text).not.toContain(email);
}

function license(id: string) {
  return env.DB.prepare("SELECT * FROM licenses WHERE id = ?").bind(id).first<Json>();
}

async function events() {
  return (
    await env.DB.prepare(`SELECT event FROM automation_events WHERE seller_id = ? ORDER BY event`)
      .bind(seller.sellerId)
      .all<{ event: string }>()
  ).results.map(({ event }) => event);
}

it("rule-07, rule-08, rule-12 and rule-18: two external orders, one renewal, suspension and access restored on only the second key", async () => {
  const release = await api(seller.admin, "POST", "/v1/releases", {
    product: catalog.product.id,
    version: "1.0.0",
  });
  const file = await upload(
    seller.admin,
    release.body.id,
    "product.zip",
    new TextEncoder().encode("release"),
  );
  expect(file.status).toBe(200);
  const a = await run("create-license", purchase());
  const second = { ...purchase("Order-B"), send_email: true };
  const [b, duplicate] = await Promise.all([
    run("create-license", second),
    run("create-license", second),
  ]);
  expect(b).toEqual(duplicate);
  expect(b.id).not.toBe(a.id);
  expect(b).toEqual({ ...a, id: b.id, paid_until: "2029-02-28T09:00:00.000Z" });
  const original = await license(b.id);
  expect(original.key !== (await license(a.id)).key).toBe(true);
  expect(original.key.startsWith("LZB-")).toBe(true);
  expect(original).toMatchObject({
    locked_renewal_amount: 4900,
    locked_renewal_currency: "USD",
    activation_limit: 1,
  });
  expect(await run("find-license", { ...shop, subscription_id: second.subscription_id })).toEqual({
    items: [b],
  });
  const path = `/v1/products/${catalog.product.id}`;
  const site = { key: original.key, site_url: "https://buyer.example.org" };
  const activate = () => api(null, "POST", `${path}/licenses/activate`, site);
  const update = async () =>
    (await api(null, "POST", `${path}/update`, { key: site.key })).body.download_link;
  const initial = await activate();
  expect(initial.status).toBe(200);
  expect(await update()).toBeTypeOf("string");
  await env.DB.prepare("UPDATE plans SET renewal_amount = 9900 WHERE id = ?")
    .bind(catalog.plan.id)
    .run();
  const invoice = { license_id: b.id, invoice_id: "Inv-1", occurred_at: now };
  const [renewed, retry] = await Promise.all([
    run("renew-license", invoice),
    run("renew-license", invoice),
  ]);
  expect(retry).toEqual(renewed);
  expect(renewed).toEqual({ ...b, paid_until: "2030-02-28T09:00:00.000Z" });
  expect(await run("create-license", second)).toEqual(b);
  await refuse("renew-license", { ...invoice, license_id: a.id }, "reference_conflict");
  await refuse(
    "renew-license",
    { ...invoice, invoice_id: second.subscription_id },
    "reference_conflict",
  );
  const suspend = change(b.id, "block-b", 1);
  const off = await run("suspend-license", suspend);
  expect(off).toEqual({ ...renewed, status: "disabled" });
  expect((await activate()).status).toBe(403);
  expect(await update()).toBeNull();
  expect(await run("renew-license", invoice)).toEqual(renewed);
  await refuse("renew-license", { ...invoice, invoice_id: "Inv-2" }, "not_renewable");
  const restore = change(b.id, "resume-b", 3);
  expect(await run("reinstate-license", restore)).toEqual(renewed);
  expect(await run("reinstate-license", restore)).toEqual(renewed);
  expect(await run("suspend-license", suspend)).toEqual(off);
  await refuse("suspend-license", change(b.id, "late-b", 2), "stale_command");
  const again = await activate();
  expect(again.status).toBe(200);
  expect(again.body).toMatchObject({ instance_id: initial.body.instance_id, created: false });
  expect(await update()).toBeTypeOf("string");
  const saved = await license(b.id);
  expect(saved.key === original.key).toBe(true);
  expect(saved.locked_renewal_amount).toBe(4900);
  expect(await periods(a.id)).toHaveLength(1);
  expect(await periods(b.id)).toHaveLength(2);
  expect((await license(a.id)).paid_until).toBe(a.paid_until);
  expect(
    await env.DB.prepare(`SELECT (SELECT count(*) FROM licenses WHERE seller_id = ?) AS licenses,
    (SELECT count(*) FROM emails WHERE seller_id = ?) AS emails,
    (SELECT count(*) FROM payments WHERE seller_id = ?) AS payments,
    (SELECT count(*) FROM subscriptions WHERE seller_id = ?) AS subscriptions,
    (SELECT count(*) FROM checkouts WHERE seller_id = ?) AS checkouts`)
      .bind(...Array(5).fill(seller.sellerId))
      .first(),
  ).toEqual({ licenses: 2, emails: 1, payments: 0, subscriptions: 0, checkouts: 0 });
  expect((await events()).filter((e) => !e.startsWith("release."))).toEqual([
    "customer.created",
    "license.created",
    "license.created",
    "license.reinstated",
    "license.renewed",
    "license.suspended",
    "site.activated",
  ]);
  const stored = await env.DB.prepare("SELECT * FROM automation_commands WHERE seller_id = ?")
    .bind(seller.sellerId)
    .all();
  expect(JSON.stringify(stored.results).includes(original.key)).toBe(false);
  expect(JSON.stringify(stored.results)).not.toContain(email);
});

it.each([true, false])(
  "rule-14 and rule-18: delivery respects key visibility (%s) and retries send only once",
  async (key_visible) => {
    const queue = vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
    const send = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "fixture" });
    const item = { ...purchase(), send_email: true };
    const record = await run("create-license", item);
    expect(await run("create-license", item)).toEqual(record);
    const { key } = await license(record.id);
    expect(JSON.stringify(record).includes(key)).toBe(false);
    const queued = await env.DB.prepare(
      "SELECT id FROM emails WHERE license_id = ? AND template = 'license_issued'",
    )
      .bind(record.id)
      .first<string>("id");
    if (!queued) throw new Error("Expected a queued delivery email");
    expect(queue).toHaveBeenCalledExactlyOnceWith([{ body: { emailId: queued } }]);
    expect(
      (await api(seller.admin, "PATCH", `/v1/products/${item.product_id}`, { key_visible })).status,
    ).toBe(200);
    await consumeEmails([queued, queued]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[0]).includes(key)).toBe(key_visible);
  },
);

it("rule-18 and rule-25: failure to record the response rolls back the whole order, allowing a clean retry", async () => {
  const item = { ...purchase(), send_email: true };
  await env.DB.prepare(`CREATE TRIGGER reject_order_result BEFORE UPDATE OF response ON automation_commands
    BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`).run();
  try {
    const failed = await request("create-license", item);
    expect(failed.status).toBe(500);
    expect(failed.text).not.toContain(email);
    expect(failed.text).not.toContain("synthetic failure");
    for (const table of [
      "automation_commands",
      "automation_orders",
      "automation_events",
      "customers",
      "licenses",
      "license_periods",
      "emails",
    ]) {
      expect(
        await env.DB.prepare(`SELECT 1 FROM ${table} WHERE seller_id = ?`)
          .bind(seller.sellerId)
          .first(),
      ).toBeNull();
    }
  } finally {
    await env.DB.prepare("DROP TRIGGER reject_order_result").run();
  }
  const result = await run("create-license", item);
  expect(await run("create-license", item)).toEqual(result);
  expect(await periods(result.id)).toHaveLength(1);
  expect(await events()).toEqual(["customer.created", "license.created"]);
});

it("rule-14 and rule-18: canonical customer retries never replace private buyer details", async () => {
  const [buyer, duplicate] = await Promise.all([
    run("create-customer", { email }),
    run("create-customer", { email: ` ${email.toUpperCase()} ` }),
  ]);
  expect(buyer).toEqual({ id: expect.any(String), created_at: now });
  expect(duplicate).toEqual(buyer);
  await env.DB.prepare("UPDATE customers SET name = 'Buyer', country = 'NZ' WHERE id = ?")
    .bind(buyer.id)
    .run();
  const { email: _email, ...order } = purchase();
  const created = await run("create-license", { ...order, customer_id: buyer.id });
  expect(created.customer_id).toBe(buyer.id);
  expect(await run("create-customer", { email })).toEqual(buyer);
  expect(
    await env.DB.prepare("SELECT name, country FROM customers WHERE id = ?").bind(buyer.id).first(),
  ).toEqual({ name: "Buyer", country: "NZ" });
  expect(await events()).toEqual(["customer.created", "license.created"]);
});

it("rule-18: conflicting concurrent orders cannot leak a second buyer or mail; store and line IDs remain case-sensitive", async () => {
  const item = { ...purchase(), line_id: "Ü".repeat(255) };
  const changed = { ...item, email: "second@example.test", send_email: true };
  const responses = await Promise.all([
    request("create-license", item),
    request("create-license", changed),
  ]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const picked = responses[0]?.status === 200 ? item : changed;
  const winner = responses.find((r) => r.status === 200)?.body;
  expect(responses.find((r) => r.status === 409)?.body.error.code).toBe("reference_conflict");
  expect(
    await run("create-license", {
      ...picked,
      source: " SHOPIFY ",
      order_id: " Order-A ",
      occurred_at: "2028-02-29T09:00:00Z",
    }),
  ).toEqual(winner);
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM customers WHERE seller_id = ?")
      .bind(seller.sellerId)
      .first("n"),
  ).toBe(1);
  expect(
    await env.DB.prepare("SELECT count(*) AS n FROM emails WHERE seller_id = ?")
      .bind(seller.sellerId)
      .first("n"),
  ).toBe(Number(picked === changed));
  for (const different of [
    { store_id: "shop-1" },
    { line_id: item.line_id.toLowerCase() },
    { source: "other" },
  ]) {
    expect((await run("create-license", { ...item, ...different })).id).not.toBe(winner.id);
  }
});

it("rule-20: rejects bad inputs, unlicensed catalog entries, read keys and foreign IDs before writing anything", async () => {
  const item = purchase();
  const other = await seedSeller();
  const foreignKey = await keyFor(other);
  const foreign = await run("create-customer", { email }, foreignKey);
  const second = await seedCatalog(seller, "-other");
  for (const wrong of [
    { brand_id: second.brand.id },
    { plan_id: second.plan.id },
    { product_id: second.product.id },
  ]) {
    await refuse("create-license", { ...item, ...wrong }, "invalid_catalog");
  }
  await refuse("create-license", item, "invalid_catalog", foreignKey);
  await refuse(
    "create-license",
    { ...item, email: undefined, customer_id: foreign.id },
    "not_found",
  );
  for (const wrong of [
    { email: undefined },
    { customer_id: foreign.id },
    { source: "  " },
    { store_id: "x".repeat(256) },
    { occurred_at: "invalid" },
    { occurred_at: "2028-01-01T13:30:00" },
    { send_email: "false" },
    { key: "private" },
  ]) {
    expect((await request("create-license", { ...item, ...wrong })).status).toBe(400);
  }
  expect(
    (await request("create-license", item, await keyFor(seller, "automation_read"))).status,
  ).toBe(403);
  await env.DB.prepare("UPDATE products SET sales_only = 1 WHERE id = ?")
    .bind(item.product_id)
    .run();
  await refuse("create-license", item, "invalid_catalog");
  expect(await events()).toEqual([]);
  expect(
    await env.DB.prepare("SELECT id FROM automation_commands WHERE seller_id = ?")
      .bind(seller.sellerId)
      .first(),
  ).toBeNull();
});

it("rule-07: clamps Jan 31 and leap day, bases a late renewal on payment time, and rejects a lifetime extension", async () => {
  await env.DB.prepare(
    "UPDATE plans SET interval = 'month', support_interval = 'year', support_interval_count = 1 WHERE id = ?",
  )
    .bind(catalog.plan.id)
    .run();
  const item = { ...purchase(), occurred_at: "2028-01-31T10:30:00Z" };
  const first = await run("create-license", item);
  expect(first.paid_until).toBe("2028-02-29T10:30:00.000Z");
  expect((await license(first.id)).support_until).toBe("2029-01-31T10:30:00.000Z");
  const late = { license_id: first.id, invoice_id: "2", occurred_at: "2028-03-31T11:00:00Z" };
  expect((await run("renew-license", late)).paid_until).toBe("2028-04-30T11:00:00.000Z");
  const next = { ...late, invoice_id: "3", occurred_at: "2028-04-29T10:00:00Z" };
  expect((await run("renew-license", next)).paid_until).toBe("2028-05-30T11:00:00.000Z");
  await refuse("renew-license", { ...late, invoice_id: "late" }, "stale_command");
  await refuse("renew-license", { ...late, occurred_at: now }, "reference_conflict");
  expect(await periods(first.id)).toHaveLength(3);
  await env.DB.prepare("UPDATE plans SET interval = NULL, activation_limit = NULL WHERE id = ?")
    .bind(item.plan_id)
    .run();
  const lifetime = await run("create-license", purchase("Forever"));
  expect(lifetime).toMatchObject({ paid_until: null, activation_limit: null, status: "valid" });
  await refuse(
    "renew-license",
    { ...late, license_id: lifetime.id, invoice_id: "4" },
    "not_renewable",
  );
  expect(await periods(lifetime.id)).toHaveLength(1);
});

it("rule-06: a fresh suspension supersedes a late restore, but never a manual block or expiry", async () => {
  const { id } = await run("create-license", purchase());
  const off = change(id, "off", 1);
  await Promise.all([run("suspend-license", off), run("suspend-license", off)]);
  await run("suspend-license", change(id, "still-off", 3));
  await refuse("reinstate-license", change(id, "stale", 2), "stale_command");
  await refuse("reinstate-license", off, "reference_conflict");
  const manual = await api(seller.admin, "POST", `/v1/licenses/${id}/disable`);
  expect(manual.body.disabled_reason).toBe("manual");
  await refuse("reinstate-license", change(id, "resume", 4), "not_suspended");
  expect((await license(id)).disabled_reason).toBe("manual");
  const expiring = await run("create-license", purchase("B"));
  await run("suspend-license", change(expiring.id, "expire", 5));
  vi.setSystemTime(expiring.paid_until);
  await refuse(
    "reinstate-license",
    { license_id: expiring.id, operation_id: "late", occurred_at: expiring.paid_until },
    "not_suspended",
  );
  expect(await events()).not.toContain("license.reinstated");
});

it("rule-06: any ordering of suspension, restore, replay and manual disable respects the newest accepted decision", async () => {
  const verdict = await explore(async () => {
    const first = await run("create-license", purchase(newId("evt")));
    const accepted = new Set<number>();
    let manual = false;
    let saved = await license(first.id);
    const latest = () => Math.max(0, ...accepted);
    const command = (time: number) => async () => {
      const restore = time === 2;
      const result = await request(
        restore ? "reinstate-license" : "suspend-license",
        change(first.id, `${first.id}-${time}`, time),
      );
      if (!manual && time > latest() && (!restore || accepted.has(1))) accepted.add(time);
      expect(result.status).toBe(accepted.has(time) ? 200 : 409);
      if (accepted.has(time)) expect(result.body.status).toBe(restore ? "valid" : "disabled");
      saved = await license(first.id);
    };
    return {
      steps: {
        suspend: command(1),
        restore: command(2),
        suspendAgain: command(3),
        async disable() {
          expect((await api(seller.admin, "POST", `/v1/licenses/${first.id}/disable`)).status).toBe(
            200,
          );
          manual = true;
          saved = await license(first.id);
        },
      },
      checks: {
        term: () => saved.paid_until === first.paid_until,
        blocked: () => (saved.disabled_at !== null) === (manual || latest() % 2 === 1),
        reason: () => saved.disabled_reason === (manual ? "manual" : null),
      },
      fingerprint: () => JSON.stringify([manual, ...accepted]),
    };
  }, 4);
  expect(verdict).toMatchObject({ ok: true });
});

it.each(["refund", "chargeback"])(
  "rule-05: a %s recorded during suspension still blocks reinstatement",
  async (kind) => {
    const world = await seedWorld();
    const key = await keyFor(world.seller);
    const { id } = await seedLicense(world);
    await run("suspend-license", change(id, "hold", 1), key);
    const paymentId = newId("pay");
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO payments (id, seller_id, license_id, connection_id, external_payment_id, kind, amount, currency, paid_at)
      VALUES (?, ?, ?, ?, 'native', 'new', 4900, 'USD', ?)`).bind(
        paymentId,
        world.seller.sellerId,
        id,
        world.connection,
        now,
      ),
      env.DB.prepare(`INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id, kind, amount, currency, refunded_at)
      VALUES (?, ?, ?, ?, 'reversed', ?, ?, 'USD', ?)`).bind(
        newId("ref"),
        world.seller.sellerId,
        paymentId,
        world.connection,
        kind,
        kind === "refund" ? 4900 : 1,
        now,
      ),
    ]);
    await refuse("reinstate-license", change(id, "resume", 2), "not_suspended", key);
    expect((await license(id)).disabled_at).not.toBeNull();
  },
);

it("rule-02 and rule-06: limit changes preserve the term, distinguish zero from unlimited and ignore stale decisions", async () => {
  const first = await run("create-license", purchase());
  const path = "update-license-limit";
  const zero = { ...change(first.id, "zero", 1), activation_limit: 0 };
  expect(await run(path, zero)).toEqual({ ...first, activation_limit: 0 });
  await refuse(path, { ...zero, activation_limit: 2 }, "reference_conflict");
  const unlimited = { ...change(first.id, "unlimited", 3), unlimited: true };
  expect(await run(path, unlimited)).toEqual({ ...first, activation_limit: null });
  expect((await run(path, zero)).activation_limit).toBe(0);
  await refuse(path, { ...change(first.id, "older", 2), activation_limit: 3 }, "stale_command");
  await refuse(path, zero, "not_found", await keyFor(await seedSeller()));
  for (const invalid of [
    {},
    { activation_limit: -1 },
    { activation_limit: 0, unlimited: true },
    { activation_limit: 1_000_001 },
  ]) {
    expect((await request(path, { ...change(first.id, "invalid", 4), ...invalid })).status).toBe(
      400,
    );
  }
  expect((await license(first.id)).activation_limit).toBeNull();
  vi.setSystemTime(Date.parse(now) + 10_000);
  await api(seller.admin, "PUT", `/v1/licenses/${first.id}/limit`, { activation_limit: 8 });
  await refuse(
    path,
    { ...change(first.id, "before-admin", 8), activation_limit: 5 },
    "stale_command",
  );
  vi.setSystemTime(Date.parse(now) + 11_000);
  await run("suspend-license", change(first.id, "unrelated-change", 11));
  await refuse(
    path,
    { ...change(first.id, "late-after-suspension", 9), activation_limit: 5 },
    "stale_command",
  );
  expect((await license(first.id)).activation_limit).toBe(8);
  await api(seller.admin, "PUT", `/v1/licenses/${first.id}/limit`, { activation_limit: null });
  await refuse(
    path,
    { ...change(first.id, "before-reset", 10), activation_limit: 5 },
    "stale_command",
  );
  expect((await license(first.id)).activation_limit).toBeNull();
});

it("rule-01, rule-02 and rule-14: a bundle site release never affects a machine, sibling product, or later activation", async () => {
  const { product: sibling } = await seedCatalog(seller, "-sibling");
  const plan = `/v1/plans/${catalog.plan.id}`;
  expect(
    (await api(seller.admin, "PATCH", plan, { kind: "bundle", activation_limit: 2 })).status,
  ).toBe(200);
  expect(
    (await api(seller.admin, "PUT", `${plan}/grants`, { products: [sibling.id] })).status,
  ).toBe(200);
  const { id: license_id } = await run("create-license", purchase());
  const { key } = await license(license_id);
  const path = `/v1/products/${catalog.product.id}/licenses`;
  const site = { key, site_url: "https://buyer.example.org" };
  const initial = await api(null, "POST", `${path}/activate`, site);
  const other = await api(null, "POST", `/v1/products/${sibling.id}/licenses/activate`, site);
  const machine = await api(null, "POST", `${path}/machines/activate`, {
    key,
    fingerprint: "test-machine",
  });
  expect([initial.status, other.status, machine.status]).toEqual([200, 200, 200]);
  const forInstance = (instance: string) =>
    env.DB.prepare("SELECT id FROM activations WHERE license_id = ? AND instance_id = ?")
      .bind(license_id, instance)
      .first<string>("id");
  const activation_id = await forInstance(initial.body.instance_id);
  const remove = {
    activation_id,
    brand_id: catalog.brand.id,
    product_id: catalog.product.id,
    operation_id: "free",
    occurred_at: now,
  };
  await refuse(
    "deactivate-site",
    { ...remove, activation_id: await forInstance(machine.body.instance_id) },
    "not_found",
  );
  await refuse(
    "deactivate-site",
    { ...remove, product_id: sibling.id, brand_id: sibling.brand_id },
    "not_found",
  );
  const [off, retry] = await Promise.all([
    run("deactivate-site", remove),
    run("deactivate-site", remove),
  ]);
  expect(retry).toEqual(off);
  expect(off).toEqual({
    id: activation_id,
    license_id,
    brand_id: catalog.brand.id,
    product_id: catalog.product.id,
    product_name: catalog.product.name,
    kind: "production",
    active: false,
  });
  const active = () =>
    env.DB.prepare(
      "SELECT count(*) AS n FROM activations WHERE license_id = ? AND deactivated_at IS NULL",
    )
      .bind(license_id)
      .first("n");
  expect(await active()).toBe(2);
  vi.setSystemTime(Date.parse(now) + 10_000);
  expect((await api(null, "POST", `${path}/activate`, site)).body.instance_id).toBe(
    initial.body.instance_id,
  );
  expect(await run("deactivate-site", remove)).toEqual(off);
  await refuse(
    "deactivate-site",
    { ...remove, occurred_at: "2028-03-01T12:00:08Z", operation_id: "before-reactivation" },
    "stale_command",
  );
  expect(await active()).toBe(3);
  expect((await events()).filter((event) => event === "site.deactivated")).toHaveLength(1);
});

it("rule-10 and rule-18: a native sale cannot be granted through a Zap before or after the signed events", async () => {
  const world = await seedWorld();
  const key = await keyFor(world.seller);
  world.items.set("1000", variants.personal);
  fakeLemonSqueezyApi(world);
  const item = {
    ...purchase("100"),
    source: "Lemon Squeezy",
    brand_id: world.product.brand_id,
    product_id: world.product.id,
    plan_id: world.personal.id,
  };
  await refuse("create-license", item, "native_source", key);
  await refuse("create-license", { ...item, source: "checkout" }, "native_source", key);
  // A disconnected store can be reactivated and send its old orders again.
  await env.DB.prepare("UPDATE connections SET state = 'closed' WHERE id = ?")
    .bind(world.connection)
    .run();
  await refuse("create-license", item, "native_source", key);
  await env.DB.prepare("UPDATE connections SET state = 'active' WHERE id = ?")
    .bind(world.connection)
    .run();
  for (const raw of [
    webhookBody("order_created", "orders", "100", order("100")),
    webhookBody("license_key_created", "license-keys", "300", licenseKey()),
  ]) {
    expect((await post(world.connection, raw)).status).toBe(200);
    await drain(world.connection);
  }
  await refuse("create-license", item, "native_source", key);
  const rows = await env.DB.prepare("SELECT id FROM licenses WHERE seller_id = ?")
    .bind(world.seller.sellerId)
    .all<{ id: string }>();
  expect(rows.results).toHaveLength(1);
  const id = rows.results[0]!.id;
  await refuse(
    "renew-license",
    { license_id: id, invoice_id: "invoice-2", occurred_at: now },
    "native_source",
    key,
  );
  expect(await periods(id)).toHaveLength(1);
});

it("rule-10: rechecks a connection and subscription added after the external order at renewal", async () => {
  const { id } = await run("create-license", purchase());
  const invoice = { license_id: id, invoice_id: "Inv-1", occurred_at: now };
  const connection = newId("con");
  await env.DB.prepare(`INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
    VALUES (?, ?, ?, 'polar', 'sandbox', '{}')`)
    .bind(connection, seller.sellerId, catalog.brand.id)
    .run();
  await refuse("renew-license", invoice, "native_source");
  await env.DB.prepare(`INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
    VALUES (?, ?, ?, ?, 'native', 'active')`)
    .bind(newId("sub"), seller.sellerId, id, connection)
    .run();
  await refuse("renew-license", invoice, "not_renewable");
  expect(await periods(id)).toHaveLength(1);
  expect(await run("create-license", purchase())).toMatchObject({ id });
});
