import { env } from "cloudflare:test";
import {
  activations,
  connections,
  customers,
  externalRefs,
  licenses,
  sellerUsers,
  users,
} from "@ownkey/core/db/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { dashboard, signIn } from "./dashboard-keys";
import { api, type Json, type Seller, seedCatalog, seedSeller } from "./helpers";

const window = { from: "2026-11-01", to: "2026-11-10" };
const site = { site_url: "https://off-time.example.com" };
let seller: Seller;
let product: string;
let plan: string;
let brand: string;
let cookie: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2026-10-01T10:00");
  seller = await seedSeller("Off time");
  const catalog = await seedCatalog(seller, "-off-time");
  product = catalog.product.id;
  plan = catalog.plan.id;
  brand = catalog.brand.id;
  const userId = "usr_off_time";
  const db = drizzle(env.DB);
  await db.batch([
    db.insert(users).values({ id: userId, email: "off-time@example.test" }),
    db
      .insert(sellerUsers)
      .values({ id: "sus_off_time", sellerId: seller.sellerId, userId, role: "owner" }),
  ]);
  at("2026-11-10T12:00");
  cookie = await signIn({ sellerId: seller.sellerId, userId });
});

afterAll(() => vi.useRealTimers());

function at(minute: string) {
  vi.setSystemTime(`${minute}:00.000Z`);
}

async function call(path: string, body?: Json) {
  const response = await api(seller.admin, "POST", path, body);
  expect(response.status).toBe(200);
  return response.body;
}

async function issue(name: string) {
  const { sellerId } = seller;
  const [id, customerId, key] = [`lic_${name}`, `cus_${name}`, `OFF-TIME-${name.toUpperCase()}`];
  const createdAt = "2026-10-01T10:00:00.000Z";
  const db = drizzle(env.DB);
  await db.batch([
    db.insert(customers).values({ id: customerId, sellerId, email: `${name}@example.test` }),
    db.insert(licenses).values({
      id,
      sellerId,
      key,
      keyNormalized: key,
      productId: product,
      planId: plan,
      customerId,
      source: "manual",
      createdAt,
    }),
  ]);
  return { id, key };
}

async function daily(op: string, body: object) {
  at("2026-11-10T12:00");
  const response = await dashboard(`/app/ops/${op}`, { cookie, body });
  expect(response.status).toBe(200);
  return ((await response.json()) as { daily: Record<string, number>[] }).daily;
}

const lastTen = (rows: Record<string, number>[], series: string) =>
  rows.slice(-10).map((row) => row[series]);

it("a license enabled again stays out of the days it was disabled", async () => {
  const { id } = await issue("off_license");
  // Off for days, then within one day, then over one midnight.
  for (const [off, on] of [
    ["2026-11-03T09:00", "2026-11-05T09:00"],
    ["2026-11-06T09:00", "2026-11-06T10:00"],
    ["2026-11-07T23:00", "2026-11-08T01:00"],
  ] as const) {
    at(off);
    await call(`/v1/licenses/${id}/disable`);
    at(on);
    await call(`/v1/licenses/${id}/enable`);
  }
  const valid = [1, 1, 0, 0, 1, 1, 0, 1, 1, 1];
  expect(lastTen(await daily("overview.validLicenseHistory", window), "count")).toEqual(valid);
  // The window can open while the license is off.
  expect(
    lastTen(
      await daily("overview.validLicenseHistory", { ...window, from: "2026-11-04" }),
      "count",
    ),
  ).toEqual(valid.slice(3));
  const statuses = await daily("licenses.statusHistory", { products: [product] });
  expect(lastTen(statuses, "valid")).toEqual(valid);
  expect(lastTen(statuses, "disabled")).toEqual(valid.map((count) => 1 - count));
  expect(statuses.slice(0, -10).every((day) => day.valid === 1 && day.disabled === 0)).toBe(true);

  // Off again at the end: the earlier days stay as they were.
  at("2026-11-09T09:00");
  await call(`/v1/licenses/${id}/disable`);
  const off = [1, 1, 0, 0, 1, 1, 0, 1, 0, 0];
  expect(lastTen(await daily("overview.validLicenseHistory", window), "count")).toEqual(off);
  expect(
    lastTen(await daily("licenses.statusHistory", { products: [product] }), "disabled"),
  ).toEqual(off.map((count) => 1 - count));
});

it("a site activated again stays out of the days it was off", async () => {
  const { key } = await issue("off_site");
  const visit = (op: string) => call(`/v1/products/${product}/licenses/${op}`, { key, ...site });
  at("2026-11-02T09:00");
  await visit("activate");
  for (const [off, on] of [
    ["2026-11-04T09:00", "2026-11-06T09:00"],
    ["2026-11-07T09:00", "2026-11-07T10:00"],
    ["2026-11-08T09:00", "2026-11-09T09:00"],
  ] as const) {
    at(off);
    await visit("deactivate");
    at(on);
    await visit("activate");
  }
  expect(lastTen(await daily("overview.productionSiteHistory", window), "count")).toEqual([
    0, 1, 1, 0, 0, 1, 1, 0, 1, 1,
  ]);
});

it("a site imported as off and activated that day counts from that day", async () => {
  const counts = async () =>
    lastTen(await daily("overview.productionSiteHistory", window), "count") as number[];
  const before = await counts();
  const { id, key } = await issue("off_import");
  const { sellerId } = seller;
  const importedAt = "2026-11-05T09:00:00.000Z";
  const db = drizzle(env.DB);
  await db.batch([
    db.insert(connections).values({
      id: "con_off_import",
      sellerId,
      brandId: brand,
      provider: "edd",
      state: "active",
      mode: "live",
      credentials: "",
    }),
    db.update(licenses).set({ source: "edd" }).where(eq(licenses.id, id)),
    db.insert(externalRefs).values({
      id: "xrf_off_import",
      sellerId,
      connectionId: "con_off_import",
      kind: "edd-license",
      externalId: "7",
      targetId: id,
      createdAt: importedAt,
    }),
    db.insert(activations).values({
      id: "act_off_import",
      sellerId,
      licenseId: id,
      productId: product,
      instanceId: "edd-7",
      siteUrl: site.site_url,
      siteUrlNormalized: "off-time.example.com",
      kind: "production",
      firstSeenAt: importedAt,
      lastSeenAt: importedAt,
      deactivatedAt: importedAt,
    }),
  ]);
  at("2026-11-05T10:00");
  await call(`/v1/products/${product}/licenses/activate`, { key, ...site });
  expect((await counts()).map((count, day) => count - (before[day] ?? 0))).toEqual([
    0, 0, 0, 0, 1, 1, 1, 1, 1, 1,
  ]);
});
