import { env } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { api, type Seller, seedCatalog, seedSeller, upload } from "./helpers";
import { seedLicense, seedWorld, type World } from "./lemonsqueezy";

let world: World;
let other: World;
let readKey: string;
let otherKey: string;

async function keyFor(seller: Seller, scope = "automation_read"): Promise<string> {
  const result = await api(seller.admin, "POST", "/v1/api-keys", { name: "Zapier", scope });
  expect(result.status).toBe(200);
  return result.body.key;
}

beforeAll(async () => {
  world = await seedWorld();
  other = await seedWorld();
  readKey = await keyFor(world.seller);
  otherKey = await keyFor(other.seller, "automation_write");
});

afterEach(() => vi.useRealTimers());

async function search(path: string, input: unknown, key = readKey) {
  const result = await api(key, "POST", `/v1/automation/${path}`, input);
  expect(result.status).toBe(200);
  return result.body;
}

it("pages identical names under the selected parents and keeps filters and cursors seller-local", async () => {
  const seller = await seedSeller("Catalog");
  const key = await keyFor(seller);
  const catalog = (input: unknown) => search("catalog", input, key);
  const empty = { items: [], next: null };
  expect(await catalog({ kind: "brand" })).toEqual(empty);
  const { brand, product } = await seedCatalog(seller);
  const second = await seedCatalog(seller, "-second");
  expect(await catalog({ kind: "brand", query: brand.id })).toEqual({
    items: [{ id: brand.id, name: brand.name }],
    next: null,
  });
  expect(await catalog({ kind: "product", brand_id: brand.id, query: "bLoCks" })).toEqual({
    items: [{ id: product.id, name: product.name }],
    next: null,
  });
  expect(await catalog({ kind: "product", brand_id: other.product.brand_id })).toEqual(empty);
  const plan = { kind: "plan", brand_id: brand.id, product_id: product.id };
  expect(await catalog({ ...plan, brand_id: second.brand.id })).toEqual(empty);
  expect(await catalog({ ...plan, product_id: second.product.id })).toEqual(empty);
  expect(await catalog({ ...plan, cursor: other.personal.id })).toEqual(empty);
  expect((await api(key, "POST", "/v1/automation/catalog", { kind: "plan" })).status).toBe(400);
  expect((await api(seller.admin, "POST", "/v1/automation/catalog", plan)).status).toBe(403);

  const ids = Array.from({ length: 51 }, () => newId("pln")).sort();
  const name = "Équipe 100%";
  await env.DB.prepare(`INSERT INTO plans (id, seller_id, product_id, name)
    SELECT value, ?, ?, ? FROM json_each(?)`)
    .bind(seller.sellerId, product.id, name, JSON.stringify(ids))
    .run();
  const query = { ...plan, query: "Éq" };
  const first = await catalog(query);
  expect(first.items).toHaveLength(50);
  expect(first.next).toBeTypeOf("string");
  const last = await catalog({ ...query, cursor: first.next });
  expect(last.next).toBeNull();
  expect([...first.items, ...last.items]).toEqual(ids.map((id) => ({ id, name })));
  expect(await catalog({ ...plan, query: "%" })).toEqual(first);
  expect(await search("catalog", query, otherKey)).toEqual(empty);
  await env.DB.prepare("UPDATE products SET sales_only = 1 WHERE id = ?").bind(product.id).run();
  expect(await catalog(plan)).toEqual(empty);
});

it("finds the exact local buyer by ID or canonical email, never creates a miss or returns PII", async () => {
  const id = newId("cus");
  const foreign = newId("cus");
  const email = "customer+shop@example.test";
  const created_at = "2026-02-03T01:02:03.000Z";
  const insert = env.DB.prepare(`INSERT INTO customers
    (id, seller_id, email, name, country, created_at) VALUES (?, ?, ?, 'Private Buyer', 'DE', ?)`);
  await env.DB.batch([
    insert.bind(id, world.seller.sellerId, email, created_at),
    insert.bind(foreign, other.seller.sellerId, email, created_at),
  ]);
  const expected = { items: [{ id, created_at }] };
  expect(await search("find-customer", { email: `  ${email.toUpperCase()} ` })).toEqual(expected);
  expect(await search("find-customer", { customer_id: id })).toEqual(expected);
  expect(await search("find-customer", { email }, otherKey)).toEqual({
    items: [{ id: foreign, created_at }],
  });
  expect(await search("find-customer", { customer_id: foreign })).toEqual({ items: [] });
  expect(await search("find-customer", { customer_id: foreign, email })).toEqual({ items: [] });
  const missing = "customer@example.test";
  expect(await search("find-customer", { email: missing })).toEqual({ items: [] });
  expect(
    await env.DB.prepare("SELECT id FROM customers WHERE email = ?").bind(missing).first(),
  ).toBeNull();
  expect((await api(readKey, "POST", "/v1/automation/find-customer", {})).status).toBe(400);
});

it("rule-14: resolves order lines and subscriptions only when all references agree on one license", async () => {
  const first = await seedLicense(world);
  const second = await seedLicense(world, { paidUntil: null, limit: null });
  const third = await seedLicense(world);
  const foreign = await seedLicense(other);
  const customer = await env.DB.prepare("SELECT customer_id FROM licenses WHERE id = ?")
    .bind(first.id)
    .first<string>("customer_id");
  const order = (
    seller: Seller,
    license: string,
    orderId: string,
    line: string,
    subscription: string,
  ) =>
    env.DB.prepare(`INSERT INTO automation_orders
      (id, seller_id, source, store_id, order_id, line_id, subscription_id, license_id)
      VALUES (?, ?, 'shopify', 'Store-X', ?, ?, ?, ?)`).bind(
      crypto.randomUUID(),
      seller.sellerId,
      orderId,
      line,
      subscription,
      license,
    );
  await env.DB.batch([
    env.DB.prepare("UPDATE licenses SET customer_id = ? WHERE id = ?").bind(customer, second.id),
    order(world.seller, first.id, "Order-A", "Line-A", "Sub-A"),
    order(world.seller, second.id, "Order-A", "Line-B", "Sub-B"),
    order(world.seller, third.id, "Order-B", "Line-A", "Sub-A"),
    order(other.seller, foreign.id, "Order-A", "Line-B", "Sub-B"),
  ]);
  const store = { source: " Shopify ", store_id: " Store-X " };
  const purchase = { ...store, order_id: " Order-A " };
  const line = { ...purchase, line_id: " Line-B " };
  const expected = {
    items: [
      {
        id: second.id,
        brand_id: world.product.brand_id,
        product_id: world.product.id,
        product_name: world.product.name,
        customer_id: customer,
        plan_id: world.personal.id,
        plan_name: world.personal.name,
        status: "valid",
        paid_until: null,
        activation_limit: null,
      },
    ],
  };
  expect(await search("find-license", { license_id: second.id })).toEqual(expected);
  expect(await search("find-license", line)).toEqual(expected);
  expect(await search("find-license", { ...store, subscription_id: " Sub-B " })).toEqual(expected);
  expect((await search("find-license", line, otherKey)).items[0].id).toBe(foreign.id);
  for (const input of [purchase, { ...store, subscription_id: "Sub-A" }]) {
    const result = await api(readKey, "POST", "/v1/automation/find-license", input);
    expect(result.status).toBe(409);
    expect(result.body.error.code).toBe("ambiguous_license");
    expect(result.text).not.toContain(first.id);
  }
  for (const input of [
    { license_id: foreign.id },
    { ...line, license_id: first.id },
    { ...line, subscription_id: "Sub-A" },
    { ...line, source: "other" },
    { ...line, store_id: "store-x" },
    { ...line, order_id: "order-a" },
    { ...line, line_id: "line-b" },
    { ...store, subscription_id: "sub-b" },
  ])
    expect(await search("find-license", input)).toEqual({ items: [] });
  for (const input of [
    {},
    store,
    { order_id: "Order-A" },
    { email: "buyer@example.test" },
    { key: second.key },
  ]) {
    const result = await api(readKey, "POST", "/v1/automation/find-license", input);
    expect(result.status).toBe(400);
    expect(result.text).not.toContain(second.key);
  }
});

it("rule-04 and rule-14: normalizes the exact multisite path and finds machines only by activation ID", async () => {
  const { id: license_id, key } = await seedLicense(world, { limit: null });
  const product = { brand_id: world.product.brand_id, product_id: world.product.id };
  const path = `/v1/products/${product.product_id}/licenses`;
  const site = await api(null, "POST", `${path}/activate`, {
    key,
    site_url: "https://www.Example.com/Shop/",
  });
  const machine = await api(null, "POST", `${path}/machines/activate`, {
    key,
    fingerprint: "Private machine",
  });
  expect([site.status, machine.status]).toEqual([200, 200]);
  const activation = (instance: string) =>
    env.DB.prepare(`SELECT id, site_url_normalized FROM activations
      WHERE license_id = ? AND instance_id = ?`)
      .bind(license_id, instance)
      .first<{ id: string; site_url_normalized: string }>();
  const web = await activation(site.body.instance_id);
  const device = await activation(machine.body.instance_id);
  const query = { ...product, license_id, site_url: " http://EXAMPLE.com/Shop " };
  const expected = {
    id: web!.id,
    ...product,
    product_name: world.product.name,
    license_id,
    kind: "production",
    active: true,
  };
  expect(await search("find-activation", query)).toEqual({ items: [expected] });
  expect(await search("find-activation", { activation_id: web!.id })).toEqual({
    items: [expected],
  });
  expect(await search("find-activation", { activation_id: device!.id })).toEqual({
    items: [{ ...expected, id: device!.id, kind: "machine" }],
  });
  for (const mismatch of [
    { site_url: "example.com/shop" },
    { site_url: "example.com" },
    { site_url: device!.site_url_normalized },
    { license_id: "lic_missing" },
    { activation_id: device!.id },
    { product_id: other.product.id },
    { brand_id: other.product.brand_id },
  ])
    expect(await search("find-activation", { ...query, ...mismatch })).toEqual({ items: [] });
  expect(await search("find-activation", { activation_id: web!.id }, otherKey)).toEqual({
    items: [],
  });
  expect(
    (await api(readKey, "POST", "/v1/automation/find-activation", { license_id, ...product }))
      .status,
  ).toBe(400);
  await api(world.seller.admin, "POST", `/v1/activations/${web!.id}/deactivate`);
  expect(await search("find-activation", query)).toEqual({
    items: [{ ...expected, active: false }],
  });

  // The site index only enforces uniqueness among active rows.
  await env.DB.prepare(`INSERT INTO activations (id, instance_id, seller_id, license_id, product_id,
      site_url, site_url_normalized, kind, first_seen_at, last_seen_at, deactivated_at)
    SELECT ?, ?, seller_id, license_id, product_id, site_url, site_url_normalized, kind,
      first_seen_at, last_seen_at, deactivated_at FROM activations WHERE id = ?`)
    .bind(newId("act"), crypto.randomUUID(), web!.id)
    .run();
  expect((await api(readKey, "POST", "/v1/automation/find-activation", query)).status).toBe(409);
  expect(await search("find-activation", { ...query, activation_id: web!.id })).toEqual({
    items: [{ ...expected, active: false }],
  });
  expect(await search("find-activation", { ...query, brand_id: other.product.brand_id })).toEqual({
    items: [],
  });
});

it("rule-14: returns only exact release and asset metadata, never links, notes, digests or storage keys", async () => {
  const { product, seller } = world;
  const input = { brand_id: product.brand_id, product_id: product.id, version: "2.1.0" };
  const release = await api(seller.admin, "POST", "/v1/releases", {
    product: product.id,
    version: input.version,
    channel: "beta",
    notes: "Private draft",
  });
  const file = { release_id: release.body.id, filename: "studio.zip" };
  const asset = await upload(
    seller.admin,
    file.release_id,
    file.filename,
    new Uint8Array([1, 2, 3]),
  );
  expect(asset.status).toBe(200);
  await api(seller.admin, "POST", `/v1/releases/${file.release_id}/yank`);
  expect(await search("find-release", input)).toEqual({
    items: [
      {
        id: release.body.id,
        ...input,
        product_name: product.name,
        channel: "beta",
        yanked: true,
      },
    ],
  });
  expect(await search("find-release-asset", file)).toEqual({
    items: [{ id: asset.body.id, ...file, size: 3 }],
  });
  expect(await search("find-release", { ...input, version: "2.1" })).toEqual({ items: [] });
  expect(await search("find-release", { ...input, brand_id: other.product.brand_id })).toEqual({
    items: [],
  });
  expect(await search("find-release-asset", { ...file, filename: "Studio.zip" })).toEqual({
    items: [],
  });
  expect(await search("find-release", input, otherKey)).toEqual({ items: [] });
  expect(await search("find-release-asset", file, otherKey)).toEqual({ items: [] });
});

it("rule-12: shows current bundle grants and keeps the effective deadline after active or retrying grace ends", async () => {
  const { seller, product } = world;
  const addon = await api(seller.admin, "POST", "/v1/products", {
    brand: product.brand_id,
    slug: "addon",
    name: "Add-on",
  });
  const { body: plan } = await api(seller.admin, "POST", "/v1/plans", {
    product: product.id,
    name: "Bundle",
    kind: "bundle",
    activation_limit: 1,
    interval: "year",
  });
  const paid_until = "2031-04-03T12:34:56.789Z";
  const access_until = "2031-04-17T12:34:56.789Z";
  const { id } = await seedLicense(world, { plan, paidUntil: paid_until });
  const input = { license_id: id };
  const list = () => search("list-license-entitlements", input);
  const sub = newId("sub");
  await env.DB.prepare(`INSERT INTO subscriptions
    (id, seller_id, license_id, connection_id, external_subscription_id, status)
    VALUES (?, ?, ?, ?, ?, 'active')`)
    .bind(sub, seller.sellerId, id, world.connection, sub)
    .run();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(access_until) - 1);
  const grant = {
    product_id: product.id,
    product_name: product.name,
    access: true,
    downloads: true,
    access_until,
  };
  expect(await list()).toEqual({ items: [{ id, paid_until, products: [grant] }] });
  expect((await search("find-license", input)).items[0].status).toBe("valid");
  expect(await search("list-license-entitlements", input, otherKey)).toEqual({ items: [] });
  await api(seller.admin, "PUT", `/v1/plans/${plan.id}/grants`, { products: [addon.body.id] });
  await env.DB.prepare("UPDATE subscriptions SET status = 'past_due' WHERE id = ?").bind(sub).run();
  const products = [{ ...grant, product_id: addon.body.id, product_name: addon.body.name }, grant];
  expect(await list()).toEqual({ items: [{ id, paid_until, products }] });
  vi.setSystemTime(Date.parse(access_until));
  expect((await search("find-license", input)).items[0].status).toBe("expired");
  expect((await list()).items[0].products).toEqual(
    products.map((row) => ({ ...row, access: false, downloads: false })),
  );
  await env.DB.prepare("UPDATE subscriptions SET grace_blocked = 1 WHERE id = ?").bind(sub).run();
  expect((await list()).items[0].products[0].access_until).toBe(paid_until);
});

it("rule-12 and rule-24: separates lifetime download rights from access and excludes disabled and trial keys", async () => {
  const { body: plan } = await api(world.seller.admin, "POST", "/v1/plans", {
    product: world.product.id,
    name: "Lifetime files",
    downloads: "lifetime",
    interval: "year",
    activation_limit: null,
  });
  const paidUntil = "2020-03-01T00:00:00.000Z";
  const expired = await seedLicense(world, { plan, paidUntil });
  const disabled = await seedLicense(world, { plan, paidUntil, disabled: true });
  const trial = await seedLicense(world, { plan, paidUntil });
  const lifetime = await seedLicense(world, { paidUntil: null });
  await env.DB.prepare("UPDATE licenses SET source = 'trial' WHERE id = ?").bind(trial.id).run();
  const grant = async (license_id: string) =>
    (await search("list-license-entitlements", { license_id })).items[0].products[0];
  expect(await grant(expired.id)).toMatchObject({
    access: false,
    downloads: true,
    access_until: paidUntil,
  });
  expect(await grant(disabled.id)).toMatchObject({ access: false, downloads: false });
  expect(await grant(trial.id)).toMatchObject({ access: false, downloads: false });
  expect(await grant(lifetime.id)).toMatchObject({
    access: true,
    downloads: true,
    access_until: null,
  });
});
