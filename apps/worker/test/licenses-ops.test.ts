import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { api } from "./helpers";
import { periods, seedLicense, seedWorld, type World } from "./lemonsqueezy";

let world: World;
let other: World;
beforeAll(async () => {
  world = await seedWorld();
  other = await seedWorld();
});

const admin = (method: string, path: string, body?: unknown) =>
  api(world.seller.admin, method, path, body);
const read = (method: string, path: string, body?: unknown) =>
  api(world.seller.read, method, path, body);

describe("licenses.find and licenses.get", () => {
  it("finds a license by its key written with spaces and in lower case", async () => {
    const license = await seedLicense(world, { key: "LZB-FIND-0001-AAAA-BBBB" });
    const res = await read("GET", "/v1/licenses/find?key=lzb-find-0001-%20aaaa-bbbb");
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(license.id);
    expect(res.body.key).toBe("LZB-FIND-0001-AAAA-BBBB");
    expect(res.body.paid_until).toBe("2099-01-01T00:00:00.000Z");
    expect((await read("GET", "/v1/licenses/find?key=LZB-NONE")).status).toBe(404);
  });

  it("answers 404 for another seller's license, by key and by id", async () => {
    const license = await seedLicense(other, { key: "LZB-OTHR-0001-AAAA-BBBB" });
    expect((await read("GET", `/v1/licenses/find?key=${license.key}`)).status).toBe(404);
    expect((await read("GET", `/v1/licenses/${license.id}`)).status).toBe(404);
    expect((await admin("POST", `/v1/licenses/${license.id}/disable`)).status).toBe(404);
  });

  it("gets a license with its activations, deactivated ones included", async () => {
    const license = await seedLicense(world, { limit: 3 });
    for (const site of ["https://a.example.com", "https://b.example.com"]) {
      await api(null, "POST", `/v1/products/${world.product.id}/licenses/activate`, {
        key: license.key,
        site_url: site,
      });
    }
    const listed = await read("GET", `/v1/licenses/${license.id}/activations`);
    expect(listed.body.activations.map((a: { site_url: string }) => a.site_url)).toEqual([
      "https://a.example.com",
      "https://b.example.com",
    ]);
    const first = listed.body.activations[0];
    expect((await read("POST", `/v1/activations/${first.id}/deactivate`)).status).toBe(403);
    const off = await admin("POST", `/v1/activations/${first.id}/deactivate`);
    expect(off.status).toBe(200);
    expect(off.body.deactivated_at).not.toBeNull();
    const again = await admin("POST", `/v1/activations/${first.id}/deactivate`);
    expect(again.body.deactivated_at).toBe(off.body.deactivated_at);
    const got = await read("GET", `/v1/licenses/${license.id}`);
    expect(
      got.body.activations.map(
        (a: { site_url_normalized: string; deactivated_at: string | null }) => [
          a.site_url_normalized,
          a.deactivated_at === null,
        ],
      ),
    ).toEqual([
      ["a.example.com", false],
      ["b.example.com", true],
    ]);
    expect(got.body.periods).toEqual([]);
    expect(got.body.subscriptions).toEqual([]);
    const otherLicense = await seedLicense(other);
    expect((await admin("POST", "/v1/activations/act_missing/deactivate")).status).toBe(404);
    expect((await read("GET", `/v1/licenses/${otherLicense.id}/activations`)).status).toBe(404);
  });
});

describe("licenses.addPeriod", () => {
  it("adds one month from a future paid_until, clamped to the month end, in SQL", async () => {
    const license = await seedLicense(world, { paidUntil: "2099-01-31T00:00:00.000Z" });
    const res = await admin("POST", `/v1/licenses/${license.id}/periods`, { interval: "month" });
    expect(res.status).toBe(200);
    expect(res.body.paid_until).toBe("2099-02-28T00:00:00.000Z");
    expect(res.body.periods).toMatchObject([
      {
        payment_id: null,
        starts_at: "2099-01-31T00:00:00.000Z",
        ends_at: "2099-02-28T00:00:00.000Z",
        interval: "month",
        interval_count: 1,
        voided_at: null,
      },
    ]);
    const again = await admin("POST", `/v1/licenses/${license.id}/periods`, {
      interval: "year",
      interval_count: 2,
    });
    expect(again.body.paid_until).toBe("2101-02-28T00:00:00.000Z");
  });

  it("starts from now when the license has lapsed", async () => {
    const license = await seedLicense(world, { paidUntil: "2020-01-01T00:00:00.000Z" });
    const before = Date.now();
    await admin("POST", `/v1/licenses/${license.id}/periods`, { interval: "year" });
    const [period] = await periods(license.id);
    expect(Date.parse(period.starts_at)).toBeGreaterThanOrEqual(before - 1000);
    expect(period.ends_at.slice(0, 4)).toBe(
      String(new Date(period.starts_at).getUTCFullYear() + 1),
    );
  });

  it("covers exact dates when given, and keeps paid_until at the latest end", async () => {
    const license = await seedLicense(world, { paidUntil: "2099-01-01T00:00:00.000Z" });
    const res = await admin("POST", `/v1/licenses/${license.id}/periods`, {
      starts_at: "2099-06-01T00:00:00Z",
      ends_at: "2099-09-01T00:00:00Z",
    });
    expect(res.status).toBe(200);
    expect(res.body.paid_until).toBe("2099-09-01T00:00:00.000Z");
    expect(res.body.periods[0]).toMatchObject({
      starts_at: "2099-06-01T00:00:00.000Z",
      ends_at: "2099-09-01T00:00:00.000Z",
      interval: null,
    });
  });

  it("refuses a lifetime license, mixed or reversed input, and a read key", async () => {
    const lifetime = await seedLicense(world, { paidUntil: null });
    const refused = await admin("POST", `/v1/licenses/${lifetime.id}/periods`, {
      interval: "year",
    });
    expect(refused.status).toBe(409);
    expect(await periods(lifetime.id)).toEqual([]);
    const license = await seedLicense(world);
    const path = `/v1/licenses/${license.id}/periods`;
    expect((await admin("POST", path, {})).status).toBe(400);
    expect(
      (await admin("POST", path, { interval: "year", starts_at: "2099-06-01T00:00:00Z" })).status,
    ).toBe(400);
    expect(
      (
        await admin("POST", path, {
          starts_at: "2099-06-01T00:00:00Z",
          ends_at: "2099-05-01T00:00:00Z",
        })
      ).status,
    ).toBe(400);
    expect((await read("POST", path, { interval: "year" })).status).toBe(403);
    expect(await periods(license.id)).toEqual([]);
  });
});

describe("licenses.setLimit, setLockedPrice, disable, enable", () => {
  it("sets the activation limit, null for unlimited", async () => {
    const license = await seedLicense(world, { limit: 1 });
    const set = await admin("PUT", `/v1/licenses/${license.id}/limit`, { activation_limit: 5 });
    expect(set.body.activation_limit).toBe(5);
    const unlimited = await admin("PUT", `/v1/licenses/${license.id}/limit`, {
      activation_limit: null,
    });
    expect(unlimited.body.activation_limit).toBeNull();
    expect(
      (await admin("PUT", `/v1/licenses/${license.id}/limit`, { activation_limit: -1 })).status,
    ).toBe(400);
    expect(
      (await read("PUT", `/v1/licenses/${license.id}/limit`, { activation_limit: 2 })).status,
    ).toBe(403);
  });

  it("sets the locked renewal price", async () => {
    const license = await seedLicense(world);
    const res = await admin("PUT", `/v1/licenses/${license.id}/locked-price`, {
      amount: 3900,
      currency: "EUR",
    });
    expect(res.body.locked_renewal_amount).toBe(3900);
    expect(res.body.locked_renewal_currency).toBe("EUR");
    expect(
      (
        await admin("PUT", `/v1/licenses/${license.id}/locked-price`, {
          amount: 3900,
          currency: "eur",
        })
      ).status,
    ).toBe(400);
  });

  it("disables by hand once, and enable clears it and records enabled_at", async () => {
    const license = await seedLicense(world);
    const off = await admin("POST", `/v1/licenses/${license.id}/disable`);
    expect(off.body.disabled_reason).toBe("manual");
    expect(off.body.disabled_at).not.toBeNull();
    const twice = await admin("POST", `/v1/licenses/${license.id}/disable`);
    expect(twice.body.disabled_at).toBe(off.body.disabled_at);
    const on = await admin("POST", `/v1/licenses/${license.id}/enable`);
    expect(on.status).toBe(200);
    expect(on.body.disabled_at).toBeNull();
    expect(on.body.disabled_reason).toBeNull();
    const row = await env.DB.prepare("SELECT enabled_at FROM licenses WHERE id = ?")
      .bind(license.id)
      .first<{ enabled_at: string | null }>();
    expect(row?.enabled_at).not.toBeNull();
  });

  it("keeps the reason of a license disabled by a refund", async () => {
    const license = await seedLicense(world);
    await env.DB.prepare(
      "UPDATE licenses SET disabled_at = '2026-01-01T00:00:00.000Z', disabled_reason = 'refund' WHERE id = ?",
    )
      .bind(license.id)
      .run();
    const res = await admin("POST", `/v1/licenses/${license.id}/disable`);
    expect(res.body.disabled_at).toBe("2026-01-01T00:00:00.000Z");
    expect(res.body.disabled_reason).toBe("refund");
  });
});

describe("customers, payments and the match queue", () => {
  it("finds, gets and lists a customer with their licenses, payments and refunds", async () => {
    const license = await seedLicense(world);
    const customerId = (await read("GET", `/v1/licenses/${license.id}`)).body.customer_id;
    const email = (
      await env.DB.prepare("SELECT email FROM customers WHERE id = ?")
        .bind(customerId)
        .first<{ email: string }>()
    )?.email as string;
    const found = await read(
      "GET",
      `/v1/customers/find?email=${encodeURIComponent(` ${email.toUpperCase()} `)}`,
    );
    expect(found.status).toBe(200);
    expect(found.body.id).toBe(customerId);
    expect((await read("GET", "/v1/customers/find?email=nobody@example.com")).status).toBe(404);

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO customer_accounts (id, seller_id, customer_id, connection_id, external_customer_id) VALUES ('cac_ops1', ?, ?, ?, '77')",
      ).bind(world.seller.sellerId, customerId, world.connection),
      env.DB.prepare(
        `INSERT INTO payments (id, seller_id, customer_id, license_id, connection_id, external_payment_id, kind, amount, currency, paid_at)
         VALUES ('pay_ops1', ?, ?, ?, ?, 'ord-1', 'new', 4900, 'USD', '2026-01-31T10:00:00.000Z'),
                ('pay_ops2', ?, ?, ?, ?, 'inv-2', 'renewal', 4900, 'USD', '2027-01-31T10:00:00.000Z')`,
      ).bind(
        world.seller.sellerId,
        customerId,
        license.id,
        world.connection,
        world.seller.sellerId,
        customerId,
        license.id,
        world.connection,
      ),
      env.DB.prepare(
        `INSERT INTO refunds (id, seller_id, payment_id, connection_id, external_refund_id, kind, amount, currency, refunded_at)
         VALUES ('ref_ops1', ?, 'pay_ops1', ?, 'ord-1:1000', 'refund', 1000, 'USD', '2026-02-01T00:00:00.000Z')`,
      ).bind(world.seller.sellerId, world.connection),
    ]);

    const got = await read("GET", `/v1/customers/${customerId}`);
    expect(got.body.email).toBe(email);
    expect(got.body.accounts).toEqual([
      { connection_id: world.connection, external_customer_id: "77" },
    ]);
    const owned = await read("GET", `/v1/customers/${customerId}/licenses`);
    expect(owned.body.licenses.map((l: { id: string }) => l.id)).toEqual([license.id]);

    const paid = await read("GET", `/v1/customers/${customerId}/payments`);
    expect(
      paid.body.payments.map((p: { id: string; refunds: { amount: number }[] }) => [
        p.id,
        p.refunds.map((r) => r.amount),
      ]),
    ).toEqual([
      ["pay_ops2", []],
      ["pay_ops1", [1000]],
    ]);
    const refunds = await read("GET", "/v1/payments/pay_ops1/refunds");
    expect(refunds.body.refunds).toMatchObject([
      { id: "ref_ops1", kind: "refund", amount: 1000, currency: "USD" },
    ]);
    expect((await api(other.seller.read, "GET", "/v1/payments/pay_ops1/refunds")).status).toBe(404);
    expect((await api(other.seller.read, "GET", `/v1/customers/${customerId}`)).status).toBe(404);
    expect(
      (await api(other.seller.read, "GET", `/v1/customers/${customerId}/payments`)).status,
    ).toBe(404);
  });

  it("lists customers newest first, a page at a time", async () => {
    const world3 = await seedWorld();
    await env.DB.prepare(
      `INSERT INTO customers (id, seller_id, email, created_at) VALUES
        ('cus_page1', ?, 'p1@example.com', '2026-01-01T00:00:00.000Z'),
        ('cus_page2', ?, 'p2@example.com', '2026-01-02T00:00:00.000Z'),
        ('cus_page3', ?, 'p3@example.com', '2026-01-02T00:00:00.000Z')`,
    )
      .bind(world3.seller.sellerId, world3.seller.sellerId, world3.seller.sellerId)
      .run();
    const ids = async (query: string) =>
      (await api(world3.seller.read, "GET", `/v1/customers${query}`)).body.customers.map(
        (c: { id: string }) => c.id,
      );
    expect(await ids("")).toEqual(["cus_page3", "cus_page2", "cus_page1"]);
    expect(await ids("?limit=2")).toEqual(["cus_page3", "cus_page2"]);
    expect(await ids("?limit=2&before=cus_page2")).toEqual(["cus_page1"]);
  });

  it("lists the match queue, unresolved by default", async () => {
    const license = await seedLicense(world);
    await env.DB.prepare(
      `INSERT INTO match_queue (id, seller_id, connection_id, external_subscription_id, payload, reason, candidates, resolved_license_id, resolved_at, created_at)
       VALUES ('mtq_ops1', ?, ?, '901', '{"order_id":1}', 'no_license', '[]', NULL, NULL, '2026-01-01T00:00:00.000Z'),
              ('mtq_ops2', ?, ?, '902', '{}', 'ambiguous', ?, ?, '2026-02-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
    )
      .bind(
        world.seller.sellerId,
        world.connection,
        world.seller.sellerId,
        world.connection,
        JSON.stringify([license.id]),
        license.id,
      )
      .run();
    const open = await read("GET", "/v1/match-queue");
    expect(open.body.items).toMatchObject([
      { id: "mtq_ops1", external_subscription_id: "901", payload: { order_id: 1 }, candidates: [] },
    ]);
    const done = await read("GET", "/v1/match-queue?resolved=true");
    expect(done.body.items).toMatchObject([
      { id: "mtq_ops2", candidates: [license.id], resolved_license_id: license.id },
    ]);
    expect((await api(other.seller.read, "GET", "/v1/match-queue")).body.items).toEqual([]);
  });
});
