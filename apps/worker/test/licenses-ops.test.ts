import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, type Json, seedCatalog } from "./helpers";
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

describe("licenses.list and renewal eligibility", () => {
  const now = "2026-12-01T00:00:00.000Z";
  let catalog: World;
  let second: Awaited<ReturnType<typeof seedCatalog>>;
  let dashboardCookie: string;

  beforeAll(async () => {
    catalog = await seedWorld();
    second = await seedCatalog(catalog.seller, "-second");
    const { sellerId } = catalog.seller;
    const user = await seedDashboardUser();
    await env.DB.prepare("UPDATE seller_users SET seller_id = ? WHERE id = ?")
      .bind(sellerId, user.membershipId)
      .run();
    dashboardCookie = await signIn({ sellerId, userId: user.userId });
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO customers (id, seller_id, email, name) VALUES ('cus_states', ?, 'states@example.test', 'Test Buyer')",
      ).bind(sellerId),
      env.DB.prepare("UPDATE plans SET interval = NULL WHERE id = ?").bind(second.plan.id),
      ...[
        ["lic_valid", "2026-12-31T00:00:00.001Z", null],
        ["lic_lifetime", null, null],
        ["lic_expiring", "2026-12-31T00:00:00.000Z", null],
        ["lic_past_due_paid", "2026-12-02T00:00:00.000Z", null],
        ["lic_past_due_lapsed", "2026-11-30T00:00:00.000Z", null],
        ["lic_expired", now, null],
        ["lic_disabled", "2027-12-01T00:00:00.000Z", now],
      ].map(([id, paidUntil, disabledAt]) => {
        const lifetime = id === "lic_lifetime";
        return env.DB.prepare(
          `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id,
             paid_until, disabled_at, source, created_at)
           VALUES (?, ?, ?, upper(?), ?, ?, 'cus_states', ?, ?, 'manual', ?)`,
        ).bind(
          id,
          sellerId,
          id,
          id,
          lifetime ? second.product.id : catalog.product.id,
          lifetime ? second.plan.id : catalog.personal.id,
          paidUntil,
          disabledAt,
          lifetime || id === "lic_valid" ? "2026-01-02T00:00:00.000Z" : "2026-01-01T00:00:00.000Z",
        );
      }),
      ...[
        ["lic_expiring", "active"],
        ["lic_past_due_paid", "past_due"],
        ["lic_past_due_lapsed", "past_due"],
        ["lic_disabled", "past_due"],
      ].map(([id, status]) =>
        env.DB.prepare(
          `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(`sub_${id}`, sellerId, id, catalog.connection, id, status),
      ),
    ]);
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  async function list(query = "") {
    const result = await api(catalog.seller.read, "GET", `/v1/licenses${query}`);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body;
  }

  it.each([
    [
      "valid",
      [
        ["lic_valid", "valid"],
        ["lic_lifetime", "valid"],
        ["lic_past_due_paid", "past_due"],
        ["lic_past_due_lapsed", "past_due"],
        ["lic_expiring", "expiring"],
      ],
    ],
    ["expiring", [["lic_expiring", "expiring"]]],
    [
      "past_due",
      [
        ["lic_past_due_paid", "past_due"],
        ["lic_past_due_lapsed", "past_due"],
      ],
    ],
    ["expired", [["lic_expired", "expired"]]],
    ["disabled", [["lic_disabled", "disabled"]]],
  ])("filters %s and returns the state of each row", async (status, expected) => {
    const { licenses } = await list(`?status=${status}`);
    expect(licenses.map((row: Json) => [row.id, row.state])).toEqual(expected);
  });

  it("filters by product and includes the customer, product and plan names", async () => {
    const { licenses } = await list(`?product=${second.product.id}`);
    expect(licenses).toMatchObject([
      {
        id: "lic_lifetime",
        customer_email: "states@example.test",
        customer_name: "Test Buyer",
        product_name: "Lazy Blocks Pro",
        plan_name: "Personal",
      },
    ]);
  });

  it("filters by the product's brand", async () => {
    const { licenses } = await list(`?brand=${second.brand.id}`);
    expect(licenses.map((row: Json) => row.id)).toEqual(["lic_lifetime"]);
  });

  it("pages by id across equal creation times", async () => {
    const ids = async (query: string) => (await list(query)).licenses.map((row: Json) => row.id);
    expect(await ids("?limit=1")).toEqual(["lic_valid"]);
    expect(await ids("?limit=2&before=lic_valid")).toEqual(["lic_lifetime", "lic_past_due_paid"]);
  });

  it("sorts before paging by creation or expiry while leaving lifetime last", async () => {
    async function ids(body: Record<string, unknown>) {
      const response = await dashboard("/app/ops/licenses.listForDashboard", {
        cookie: dashboardCookie,
        body,
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { licenses: { id: string }[] }).licenses.map(
        ({ id }) => id,
      );
    }
    expect(await ids({ sort: "oldest", limit: 1 })).toEqual(["lic_disabled"]);
    expect(await ids({ sort: "oldest", limit: 1, before: "lic_disabled" })).toEqual([
      "lic_expired",
    ]);
    expect(await ids({ sort: "expires", limit: 2 })).toEqual([
      "lic_past_due_lapsed",
      "lic_expired",
    ]);
    expect(await ids({ sort: "expires", before: "lic_valid" })).toEqual([
      "lic_disabled",
      "lic_lifetime",
    ]);
  });

  it("counts all states independently of the status, cursor and page size", async () => {
    const { counts } = await list("?status=expired&before=lic_lifetime&limit=1");
    expect(counts).toEqual({ valid: 5, expiring: 1, past_due: 2, disabled: 1 });
  });

  it("counts only the filtered product and brand", async () => {
    expect((await list(`?product=${catalog.product.id}`)).counts).toEqual({
      valid: 4,
      expiring: 1,
      past_due: 2,
      disabled: 1,
    });
    expect((await list(`?brand=${second.brand.id}`)).counts).toEqual({
      valid: 1,
      expiring: 0,
      past_due: 0,
      disabled: 0,
    });
  });

  it("keeps past-due license views in sync with renewal eligibility across subscription cutoffs", async () => {
    const world = await seedWorld();
    const license = await seedLicense(world);
    await env.DB.prepare(
      `INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status)
       VALUES ('sub_cutoff_matrix', ?, ?, ?, 'cutoff-matrix', 'past_due')`,
    )
      .bind(world.seller.sellerId, license.id, world.connection)
      .run();

    const day = 86_400_000;
    const cases = ["lemonsqueezy", "polar"].flatMap((provider) =>
      ["closed", "active"].flatMap((state) =>
        [null, "2026-11-30T00:00:00.000Z", "2026-12-02T00:00:00.000Z"].flatMap((closesAt) =>
          ["paypal", "card"].flatMap((paymentMethod) => {
            const cutoff = Date.parse(closesAt ?? now);
            return [
              null,
              new Date(cutoff - day).toISOString(),
              new Date(cutoff + day).toISOString(),
            ].map((periodEnd) => ({ provider, state, closesAt, paymentMethod, periodEnd }));
          }),
        ),
      ),
    );

    for (const scenario of cases) {
      const { provider, state, closesAt, paymentMethod, periodEnd } = scenario;
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE connections SET provider = ?, state = ?, closes_at = ? WHERE id = ?",
        ).bind(provider, state, closesAt, world.connection),
        env.DB.prepare(
          "UPDATE subscriptions SET payment_method = ?, current_period_end = ? WHERE id = 'sub_cutoff_matrix'",
        ).bind(paymentMethod, periodEnd),
      ]);
      const [detail, list] = await Promise.all([
        api(world.seller.read, "GET", `/v1/licenses/${license.id}`),
        api(world.seller.read, "GET", "/v1/licenses?status=past_due"),
      ]);
      const context = JSON.stringify(scenario);
      expect(detail.status, context).toBe(200);
      expect(list.status, context).toBe(200);
      const retrying = detail.body.renewal.reason === "past_due";
      expect(detail.body.state === "past_due", context).toBe(retrying);
      expect(
        list.body.licenses.map((row: Json) => row.id),
        context,
      ).toEqual(retrying ? [license.id] : []);
    }
  });

  it.each([
    ["lic_valid", { renewable: true, reason: null }],
    ["lic_lifetime", { renewable: false, reason: "lifetime" }],
    ["lic_expiring", { renewable: false, reason: "subscription_active" }],
    ["lic_past_due_paid", { renewable: false, reason: "past_due" }],
    ["lic_disabled", { renewable: false, reason: "disabled" }],
  ])("reports renewal eligibility for %s", async (license, renewal) => {
    const result = await api(catalog.seller.read, "GET", `/v1/licenses/${license}`);
    expect(result.status).toBe(200);
    expect(result.body.renewal).toEqual(renewal);
  });
});

describe("licenses.listForDashboard search, filters and sites", () => {
  const now = "2026-12-01T00:00:00.000Z";
  let seeded: World;
  let second: Awaited<ReturnType<typeof seedCatalog>>;
  let cookie: string;

  beforeAll(async () => {
    seeded = await seedWorld();
    second = await seedCatalog(seeded.seller, "-sites");
    const { sellerId } = seeded.seller;
    const user = await seedDashboardUser();
    await env.DB.prepare("UPDATE seller_users SET seller_id = ? WHERE id = ?")
      .bind(sellerId, user.membershipId)
      .run();
    cookie = await signIn({ sellerId, userId: user.userId });
    const first = seeded.product.id;
    await env.DB.batch([
      env.DB.prepare("UPDATE products SET logo_url = ? WHERE id = ?").bind(
        "https://cdn.example.test/first.png",
        first,
      ),
      ...[
        ["cus_ada", sellerId, "ada@lovelace.example", "Ada Lovelace"],
        ["cus_bob", sellerId, "bob@example.test", null],
        ["cus_cy", sellerId, "cy@example.test", "Cy Young"],
        ["cus_ada_other", other.seller.sellerId, "ada@lovelace.example", "Ada Lovelace"],
      ].map(([id, seller, email, name]) =>
        env.DB.prepare(
          "INSERT INTO customers (id, seller_id, email, name) VALUES (?, ?, ?, ?)",
        ).bind(id, seller, email, name),
      ),
      ...[
        [
          "lic_a1",
          "cus_ada",
          first,
          "AAAA-1111-ZZZZ",
          "2026-01-05",
          "2099-01-01T00:00:00.000Z",
          null,
        ],
        [
          "lic_a2",
          "cus_bob",
          first,
          "BBBB-2222-YYYY",
          "2026-01-04",
          "2026-01-01T00:00:00.000Z",
          null,
        ],
        ["lic_b1", "cus_cy", second.product.id, "CCCC-3333-XXXX", "2026-01-04", null, null],
        ["lic_b2", "cus_ada", second.product.id, "DDDD-4444-WWWW", "2026-01-03", null, now],
        ["lic_a3", "cus_bob", first, "EEEE-5555-VVVV", "2026-01-02", null, null],
      ].map(([id, customer, product, key, created, paidUntil, disabledAt]) =>
        env.DB.prepare(
          `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id,
             paid_until, disabled_at, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?)`,
        ).bind(
          id,
          sellerId,
          key,
          key,
          product,
          product === first ? seeded.personal.id : second.plan.id,
          customer,
          paidUntil,
          disabledAt,
          `${created}T00:00:00.000Z`,
        ),
      ),
      env.DB.prepare(
        `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
         VALUES ('lic_ada_other', ?, 'AAAA-1111-OTHR', 'AAAA-1111-OTHR', ?, ?, 'cus_ada_other', 'manual')`,
      ).bind(other.seller.sellerId, other.product.id, other.personal.id),
      ...[
        ["act_a1_p1", "lic_a1", first, "production", null],
        ["act_a1_p2", "lic_a1", first, "production", null],
        ["act_a1_p3", "lic_a1", first, "production", now],
        ["act_a1_s", "lic_a1", first, "staging", null],
        ["act_a1_l", "lic_a1", first, "local", null],
        ["act_a1_m", "lic_a1", first, "machine", null],
        ["act_a2_p", "lic_a2", first, "production", null],
        ["act_b1_p", "lic_b1", second.product.id, "production", null],
      ].map(([id, license, product, kind, deactivatedAt]) =>
        env.DB.prepare(
          `INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url,
             site_url_normalized, kind, first_seen_at, last_seen_at, deactivated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          id,
          sellerId,
          license,
          product,
          id,
          `https://${id}.test`,
          `${id}.test`,
          kind,
          now,
          now,
          deactivatedAt,
        ),
      ),
    ]);
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  async function listDashboard(body: Record<string, unknown>) {
    const response = await dashboard("/app/ops/licenses.listForDashboard", { cookie, body });
    const output = (await response.json()) as Json;
    expect(response.status, JSON.stringify(output)).toBe(200);
    return output as { licenses: Json[]; counts: Json; query_has_key_match: boolean };
  }
  const ids = async (body: Record<string, unknown>) =>
    (await listDashboard(body)).licenses.map(({ id }) => id);

  it.each([
    ["part of the email", "lovelace.ex", ["lic_a1", "lic_b2"]],
    ["part of the name in another case", "LOVELACE", ["lic_a1", "lic_b2"]],
    ["part of the key", "1111-zz", ["lic_a1"]],
    ["the key written with spaces", "1111 -ZZZ", ["lic_a1"]],
    ["an email of a customer without a name", "bob@exa", ["lic_a2", "lic_a3"]],
    ["LIKE wildcards as plain text", "%_%", []],
  ])("searches by %s and never returns another seller's license", async (_case, q, expected) => {
    expect(await ids({ q })).toEqual(expected);
  });

  it("filters by several products and several statuses together", async () => {
    expect(
      await ids({
        products: [seeded.product.id, second.product.id],
        statuses: ["valid", "disabled"],
      }),
    ).toEqual(["lic_a1", "lic_b1", "lic_b2", "lic_a3"]);
    expect(await ids({ products: [second.product.id], statuses: ["expired", "disabled"] })).toEqual(
      ["lic_b2"],
    );
    expect(await ids({ products: [other.product.id] })).toEqual([]);
    expect(await ids({ product: seeded.product.id, status: "expired" })).toEqual(["lic_a2"]);
  });

  it("keeps the stat counts to brand and product scope while searching and filtering", async () => {
    const { counts } = await listDashboard({});
    expect(counts).toEqual({ valid: 3, expiring: 0, past_due: 0, disabled: 1 });
    expect((await listDashboard({ q: "lovelace", statuses: ["disabled"] })).counts).toEqual(counts);
  });

  it("returns active site counts by kind and the product logo", async () => {
    const { licenses } = await listDashboard({ q: "1111" });
    expect(licenses).toMatchObject([
      {
        id: "lic_a1",
        product_logo_url: "https://cdn.example.test/first.png",
        sites: { production: 2, staging: 1, local: 1 },
      },
    ]);
    const unused = (await listDashboard({ q: "4444" })).licenses[0];
    expect(unused).toMatchObject({
      product_logo_url: null,
      sites: { production: 0, staging: 0, local: 0 },
    });
  });

  it("pages the Most active sites order across ties without repeating or skipping a license", async () => {
    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 4; page++) {
      const rows = await ids({ sort: "sites", limit: 2, ...(before && { before }) });
      seen.push(...rows);
      if (rows.length < 2) break;
      before = rows.at(-1);
    }
    expect(seen).toEqual(["lic_a1", "lic_b1", "lic_a2", "lic_b2", "lic_a3"]);
  });

  it("keeps paging from the site count the previous page showed when it changes", async () => {
    expect(await ids({ sort: "sites", limit: 2 })).toEqual(["lic_a1", "lic_b1"]);
    await env.DB.prepare("UPDATE activations SET deactivated_at = ? WHERE id = 'act_b1_p'")
      .bind(now)
      .run();
    try {
      expect(await ids({ sort: "sites", limit: 2, before: "lic_b1", before_sites: 1 })).toEqual([
        "lic_a2",
        "lic_b2",
      ]);
    } finally {
      await env.DB.prepare(
        "UPDATE activations SET deactivated_at = NULL WHERE id = 'act_b1_p'",
      ).run();
    }
  });

  it.each([
    ["1111", true],
    ["lovelace", false],
  ])("reports whether %s matches a license key", async (q, matched) => {
    expect((await listDashboard({ q })).query_has_key_match).toBe(matched);
  });

  it("looks for a key match only in the selected brand", async () => {
    const body = { q: "1111", brand: second.brand.id };
    expect((await listDashboard(body)).query_has_key_match).toBe(false);
  });

  it("accepts the largest filter it allows and refuses inputs past its bounds", async () => {
    const products = [
      seeded.product.id,
      ...Array.from({ length: 49 }, (_, i) => `prd_missing_${i}`),
    ];
    expect(
      await ids({
        q: "lovelace",
        products,
        statuses: ["valid", "expiring", "past_due", "expired", "disabled"],
        sort: "sites",
        before: "lic_a2",
      }),
    ).toEqual([]);
    for (const body of [
      { q: "ad" },
      { q: "a".repeat(321) },
      { products: [...products, "prd_extra"] },
      { sort: "sites", statuses: ["paid"] },
    ]) {
      const response = await dashboard("/app/ops/licenses.listForDashboard", { cookie, body });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
  });

  async function publicList(query: string) {
    const result = await api(seeded.seller.read, "GET", `/v1/licenses${query}`);
    expect(result.status).toBe(200);
    return result.body.licenses as Json[];
  }

  it("searches and filters the public license list without adding dashboard fields", async () => {
    const matches = await publicList("?q=lovelace");
    expect(matches.map(({ id }) => id)).toEqual(["lic_a1", "lic_b2"]);
    expect(matches[0]).not.toHaveProperty("sites");
    expect(matches[0]).not.toHaveProperty("product_logo_url");
    expect(
      (
        await publicList(
          `?products=${seeded.product.id}&products=${second.product.id}&statuses=expired&statuses=disabled`,
        )
      ).map(({ id }) => id),
    ).toEqual(["lic_a2", "lic_b2"]);
    expect((await publicList(`?product=${seeded.product.id}`)).map(({ id }) => id)).toEqual([
      "lic_a1",
      "lic_a2",
      "lic_a3",
    ]);
  });

  it("pages the public sites sort across equal counts", async () => {
    const first = await publicList("?sort=sites&limit=2");
    expect(first.map(({ id }) => id)).toEqual(["lic_a1", "lic_b1"]);
    const secondPage = await publicList(`?sort=sites&before=${first[1]?.id}`);
    expect(secondPage.map(({ id }) => id)).toEqual(["lic_a2", "lic_b2", "lic_a3"]);
  });
});

describe("licenses.addPeriod", () => {
  it("adds one month from a future paid_until, clamped to the month end, in SQL", async () => {
    const license = await seedLicense(world, { paidUntil: "2099-01-31T00:00:00.000Z" });
    const res = await admin("POST", `/v1/licenses/${license.id}/periods`, { interval: "month" });
    expect(res.status).toBe(200);
    expect(res.body.paid_until).toBe("2099-02-28T00:00:00.000Z");
    expect(res.body.state).toBe("valid");
    expect(res.body.renewal).toEqual({ renewable: true, reason: null });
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
      { connection_id: world.connection, external_customer_id: "77", dashboard_url: null },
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
    const ids = async (query: string) => {
      const response = await api(world3.seller.read, "GET", `/v1/customers${query}`);
      expect(response.status).toBe(200);
      return response.body.customers.map((row: Json) => {
        expect(row).not.toHaveProperty("activity_at");
        return row.id;
      });
    };
    expect(await ids("")).toEqual(["cus_page3", "cus_page2", "cus_page1"]);
    expect(await ids("?limit=2")).toEqual(["cus_page3", "cus_page2"]);
    expect(await ids("?limit=2&before=cus_page2")).toEqual(["cus_page1"]);
  });

  it("pages by the latest payment or registration and ignores another seller's activity", async () => {
    const { seller, connection } = await seedWorld();
    const early = "2026-01-01T00:00:00.000Z";
    const active = "2026-02-01T00:00:00.000Z";
    const late = "2026-03-01T00:00:00.000Z";
    await env.DB.batch([
      ...[
        ["cus_renewed", seller.sellerId, early],
        ["cus_registered", seller.sellerId, active],
        ["cus_imported", seller.sellerId, late],
        ["cus_foreign", other.seller.sellerId, late],
      ].map(([id, sellerId, createdAt]) =>
        env.DB.prepare(
          "INSERT INTO customers (id, seller_id, email, created_at) VALUES (?, ?, ?, ?)",
        ).bind(id, sellerId, `${id}@example.test`, createdAt),
      ),
      ...[
        ["old", "cus_renewed", "new", early, seller.sellerId, connection],
        ["renewal", "cus_renewed", "renewal", active, seller.sellerId, connection],
        ["import", "cus_imported", "new", early, seller.sellerId, connection],
        ["foreign", "cus_registered", "new", late, other.seller.sellerId, other.connection],
      ].map(([id, customerId, kind, paidAt, sellerId, connectionId]) =>
        env.DB.prepare(
          `INSERT INTO payments (id, seller_id, customer_id, connection_id, external_payment_id, kind, amount, currency, paid_at)
           VALUES (?, ?, ?, ?, ?, ?, 100, 'USD', ?)`,
        ).bind(`pay_${id}`, sellerId, customerId, connectionId, id, kind, paidAt),
      ),
    ]);

    const activity = async (limit: number, before?: [string, string]) => {
      const query = new URLSearchParams({ sort: "activity", limit: String(limit) });
      if (before) {
        query.set("before", before[0]);
        query.set("before_activity_at", before[1]);
      }
      const response = await api(seller.read, "GET", `/v1/customers?${query}`);
      expect(response.status).toBe(200);
      return response.body.customers.map((row: Json) => [row.id, row.activity_at]) as [
        string,
        string,
      ][];
    };
    const defaultPage = await api(seller.read, "GET", "/v1/customers?limit=1");
    expect(defaultPage.status).toBe(200);
    expect(defaultPage.body.customers).toMatchObject([{ id: "cus_imported" }]);
    expect(defaultPage.body.customers[0]).not.toHaveProperty("activity_at");
    expect(await activity(200)).toEqual([
      ["cus_renewed", active],
      ["cus_registered", active],
      ["cus_imported", early],
    ]);
    expect(await activity(1)).toEqual([["cus_renewed", active]]);
    expect(await activity(1, ["cus_renewed", active])).toEqual([["cus_registered", active]]);
    for (const cursorDate of [active, "2026-02-01T00:00:00Z", "2026-02-01T00:00:00.000000Z"]) {
      expect(await activity(1, ["cus_registered", cursorDate])).toEqual([["cus_imported", early]]);
    }
    expect(await activity(1, ["cus_imported", early])).toEqual([]);
    expect(await activity(50, ["cus_foreign", late])).toEqual([]);
    expect(await activity(50, ["cus_missing", late])).toEqual([]);
    for (const query of ["sort=unknown", "sort=activity&before=cus_registered"]) {
      expect(await api(seller.read, "GET", `/v1/customers?${query}`)).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_input" } },
      });
    }

    const [, cursor] = await activity(2);
    expect(cursor).toEqual(["cus_registered", active]);
    await env.DB.prepare(
      `INSERT INTO payments (id, seller_id, customer_id, connection_id, external_payment_id, kind, amount, currency, paid_at)
       VALUES ('pay_later_renewal', ?, 'cus_registered', ?, 'later-renewal', 'renewal', 100, 'USD', ?)`,
    )
      .bind(seller.sellerId, connection, late)
      .run();
    expect(await activity(2, cursor)).toEqual([["cus_imported", early]]);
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

describe("customers.search", () => {
  let seller: World;
  const longEmail = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(56)}.test`;

  beforeAll(async () => {
    seller = await seedWorld();
    const { sellerId } = seller.seller;
    const customers = [
      ["cus_search_email", "alpha@example.test", "Alpha Buyer", "2026-01-01T00:00:00.000Z"],
      ["cus_search_name", "name@example.test", "Marina Buyer", "2026-01-01T00:00:00.000Z"],
      ["cus_search_key", "key@example.test", null, "2026-01-01T00:00:00.000Z"],
      ["cus_search_elodie", "elodie@example.test", "Élodie Durand", "2026-01-01T00:00:00.000Z"],
      ["cus_search_maria", "maria@example.test", "Мария Иванова", "2026-01-01T00:00:00.000Z"],
      ["cus_search_zoe", "zoe@example.test", "Zoë Ézé", "2026-01-01T00:00:00.000Z"],
      ["cus_search_overlap", "demo-key@example.test", null, "2026-01-01T00:00:00.000Z"],
      ["cus_search_long", longEmail, null, "2026-01-01T00:00:00.000Z"],
      [
        "cus_search_literals",
        "literal%off@example.test",
        "Tier_One Back\\Slash",
        "2026-01-01T00:00:00.000Z",
      ],
      [
        "cus_search_decoy",
        "literal10off@example.test",
        "TierAOne BackXSlash",
        "2026-01-01T00:00:00.000Z",
      ],
      ...Array.from({ length: 21 }, (_, i) => {
        const day = String(i + 1).padStart(2, "0");
        return [
          `cus_gallery${day}`,
          `pic${day}@example.test`,
          "Gallery Buyer",
          `2026-01-${day}T00:00:00.000Z`,
        ];
      }),
    ];
    await env.DB.batch([
      ...customers.map(([id, email, name, createdAt]) =>
        env.DB.prepare(
          "INSERT INTO customers (id, seller_id, email, name, created_at) VALUES (?, ?, ?, ?, ?)",
        ).bind(id, sellerId, email, name, createdAt),
      ),
      ...[
        ["lic_search_email", "KEY-ALPHA-777", "cus_search_email", "2026-01-01T00:00:00.000Z"],
        ["lic_search_name", "KEY-MARINA-777", "cus_search_name", "2026-01-01T00:00:00.000Z"],
        ["lic_search_a", "KEY-BETA-001", "cus_search_key", "2026-01-01T00:00:00.000Z"],
        ["lic_search_b", "KEY-BETA-002", "cus_search_key", "2026-01-02T00:00:00.000Z"],
        ["lic_search_exact", "KEY-EXACT", "cus_search_key", "2026-01-01T00:00:00.000Z"],
        ["lic_search_newer", "KEY-EXACT-PLUS", "cus_search_key", "2026-01-02T00:00:00.000Z"],
        ["lic_search_overlap", "DEMO-KEY", "cus_search_overlap", "2026-01-01T00:00:00.000Z"],
      ].map(([id, key, customerId, createdAt]) =>
        env.DB.prepare(
          `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?)`,
        ).bind(
          id,
          sellerId,
          key,
          key,
          seller.product.id,
          seller.personal.id,
          customerId,
          createdAt,
        ),
      ),
    ]);
  });

  const search = (q: string) =>
    api(seller.seller.read, "GET", `/v1/customers/search?q=${encodeURIComponent(q)}`);

  it.each([
    ["partial email", "  HA@EXAM  ", ["cus_search_email", "email", null, null]],
    [
      "partial name over key",
      "mARin",
      ["cus_search_name", "name", "lic_search_name", "KEY-MARINA-777"],
    ],
    ["lowercase accented name", "élodie", ["cus_search_elodie", "name", null, null]],
    ["title-case accented name", "Élodie", ["cus_search_elodie", "name", null, null]],
    ["uppercase accented name", "ÉLODIE", ["cus_search_elodie", "name", null, null]],
    ["lowercase Cyrillic name", "мария", ["cus_search_maria", "name", null, null]],
    ["title-case Cyrillic name", "Мария", ["cus_search_maria", "name", null, null]],
    ["two lowercase Cyrillic words", "мария иванова", ["cus_search_maria", "name", null, null]],
    ["fragment across Cyrillic words", "ария иванова", ["cus_search_maria", "name", null, null]],
    ["fragment across accented words", "ë éz", ["cus_search_zoe", "name", null, null]],
    ["full 254-character email", longEmail, ["cus_search_long", "email", null, null]],
    ["normalized key", "b e t a", ["cus_search_key", "key", "lic_search_b", "KEY-BETA-002"]],
    [
      "exact key over newer fragment",
      "key-exact",
      ["cus_search_key", "key", "lic_search_exact", "KEY-EXACT"],
    ],
    [
      "whole key also in email",
      "demo-key",
      ["cus_search_overlap", "email", "lic_search_overlap", "DEMO-KEY"],
    ],
    ["literal percent", "ral%off", ["cus_search_literals", "email", null, null]],
    ["literal underscore", "er_on", ["cus_search_literals", "name", null, null]],
    ["literal backslash", "ck\\sl", ["cus_search_literals", "name", null, null]],
    [
      "email over name and key",
      "alpha",
      ["cus_search_email", "email", "lic_search_email", "KEY-ALPHA-777"],
    ],
  ])("matches %s", async (_case, query, expected) => {
    const result = await search(query);
    expect(result.status).toBe(200);
    expect(
      result.body.results.map((row: Json) => [
        row.customer.id,
        row.matched,
        row.license_id,
        row.license_key,
      ]),
    ).toEqual([expected]);
  });

  it.each([
    ["two characters", "ab"],
    ["three spaces", "   "],
    ["over 320 characters", "a".repeat(321)],
  ])("refuses %s", async (_case, query) => {
    const result = await search(query);
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe("invalid_input");
  });

  it("returns at most 20 customers, newest first", async () => {
    const result = await search("gallery");
    expect(result.status).toBe(200);
    expect(result.body.results.map((row: Json) => row.customer.id)).toEqual([
      "cus_gallery21",
      "cus_gallery20",
      "cus_gallery19",
      "cus_gallery18",
      "cus_gallery17",
      "cus_gallery16",
      "cus_gallery15",
      "cus_gallery14",
      "cus_gallery13",
      "cus_gallery12",
      "cus_gallery11",
      "cus_gallery10",
      "cus_gallery09",
      "cus_gallery08",
      "cus_gallery07",
      "cus_gallery06",
      "cus_gallery05",
      "cus_gallery04",
      "cus_gallery03",
      "cus_gallery02",
    ]);
  });
});
