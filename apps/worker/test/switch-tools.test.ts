import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { api, callTool, createFixtureConnection, seedCatalog, seedSeller } from "./helpers";

const linkPath = "/v1/imports/polar/link-customers";
const readinessPath = "/v1/imports/lemonsqueezy/readiness";

afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const seller = await seedSeller();
  const catalog = await seedCatalog(seller);
  const organization = "00000000-0000-4000-8000-000000000001";
  const created = await createFixtureConnection(seller.admin, {
    brand: catalog.brand.id,
    provider: "polar",
    mode: "sandbox",
    api_key: "polar_fixture_token_0123456789",
    store_id: organization,
  });
  expect(created.status).toBe(200);
  return { seller, ...catalog, organization, connection: created.body.id as string };
}

it("counts the selected Lemon connection, distinct affected licenses and only open seller Polar matches", async () => {
  const { seller, brand, product, plan, connection } = await fixture();
  const other = await seedSeller();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
      VALUES (?, ?, ?, 'lemonsqueezy', 'live', '')`,
    ).bind("con_switchlemon", seller.sellerId, brand.id),
    env.DB.prepare(
      `INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials)
      VALUES (?, ?, ?, 'lemonsqueezy', 'live', '')`,
    ).bind("con_switchother", seller.sellerId, brand.id),
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      "cus_switch",
      seller.sellerId,
      "switch@example.test",
    ),
    env.DB.prepare(
      `INSERT INTO licenses (id, seller_id, product_id, plan_id, customer_id, key, key_normalized, source)
      VALUES (?, ?, ?, ?, ?, 'FIXTURE', 'FIXTURE', 'lemonsqueezy')`,
    ).bind("lic_switch", seller.sellerId, product.id, plan.id, "cus_switch"),
  ]);
  const path = `${readinessPath}?connection=con_switchlemon`;
  expect(await api(seller.read, "GET", path)).toMatchObject({
    status: 200,
    body: {
      subscriptions_that_can_charge: 0,
      subscriptions_without_license: 0,
      subscriptions_with_polar_successor: 0,
      open_polar_matches: 0,
      licenses_canceled_without_successor: 0,
    },
  });

  const subscription = (
    id: string,
    connectionId: string,
    status: string,
    license: string | null,
    cancel = 0,
    source: string | null = null,
  ) =>
    env.DB.prepare(
      `INSERT INTO subscriptions (id, seller_id, connection_id, external_subscription_id,
        license_id, status, cancel_at_period_end, migrated_from_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, seller.sellerId, connectionId, id, license, status, cancel, source);
  const match = (id: string, connectionId: string, sellerId: string, resolved: string | null) =>
    env.DB.prepare(
      `INSERT INTO match_queue (id, seller_id, connection_id, external_subscription_id, payload, reason, resolved_at)
      VALUES (?, ?, ?, ?, '{}', 'fixture', ?)`,
    ).bind(id, sellerId, connectionId, id, resolved);
  await env.DB.batch([
    subscription("sub_charge", "con_switchlemon", "active", "lic_switch"),
    subscription("sub_retry", "con_switchlemon", "past_due", null),
    subscription("sub_scheduled", "con_switchlemon", "active", "lic_switch", 1),
    subscription("sub_switched", "con_switchlemon", "canceled", "lic_switch", 1),
    subscription("sub_canceled", "con_switchlemon", "canceled", "lic_switch", 1),
    subscription("sub_canceledagain", "con_switchlemon", "canceled", "lic_switch", 1),
    subscription("sub_other", "con_switchother", "active", null),
    subscription("sub_successor", connection, "active", "lic_switch", 0, "sub_switched"),
    match("mtq_open", connection, seller.sellerId, null),
    match("mtq_resolved", connection, seller.sellerId, "2026-11-26T00:00:00Z"),
    match("mtq_lemon", "con_switchlemon", seller.sellerId, null),
    match("mtq_other", connection, other.sellerId, null),
  ]);
  const expected = {
    subscriptions_that_can_charge: 2,
    subscriptions_without_license: 1,
    subscriptions_with_polar_successor: 1,
    open_polar_matches: 1,
    licenses_canceled_without_successor: 1,
  };
  expect(await api(seller.read, "GET", path)).toMatchObject({ status: 200, body: expected });
  expect(
    await callTool(seller.read, "imports_lemonsqueezy_readiness", {
      connection: "con_switchlemon",
    }),
  ).toMatchObject({ isError: false, data: expected });
  expect((await api(other.admin, "GET", path)).status).toBe(404);
  expect((await api(seller.read, "GET", `${readinessPath}?connection=${connection}`)).status).toBe(
    400,
  );
});

it("previews exact matches, verifies Polar writes and restores local links on replay", async () => {
  const { seller, connection, organization } = await fixture();
  const other = await seedSeller();
  await env.DB.batch(
    [
      ["cus_rejected", seller.sellerId, "rejected@example.test"],
      ["cus_match", seller.sellerId, "match@example.test"],
      ["cus_ambiguous", seller.sellerId, "duplicate@example.test"],
      ["cus_duplicate", seller.sellerId, "Duplicate@example.test"],
      ["cus_recover", seller.sellerId, "recover@example.test"],
      ["cus_race", seller.sellerId, "race@example.test"],
      ["cus_badverify", seller.sellerId, "badverify@example.test"],
      ["cus_foreign", other.sellerId, "foreign@example.test"],
    ].map((values) =>
      env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
        ...values,
      ),
    ),
  );

  function profile(id: string, email: string | null, external_id: string | null = null) {
    return { id, email, external_id, organization_id: organization };
  }

  const profiles = new Map(
    [
      profile("polar_rejected", "rejected@example.test"),
      profile("polar_match", " Match@example.test "),
      profile("polar_duplicate", "duplicate@example.test"),
      profile("polar_no_match", "foreign@example.test", null),
      profile("polar_blank", null),
      profile("polar_existing", "match@example.test.invalid", "cus_foreign"),
      profile("polar_recover", "old@example.test", "cus_recover"),
      profile("polar_race", "race@example.test"),
      profile("polar_badverify", "badverify@example.test"),
    ].map((item) => [item.id, item]),
  );
  const patched: string[] = [];
  let apply = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const parsed = new URL(String(url));
    expect(parsed.origin).toBe("https://sandbox-api.polar.sh");
    if (parsed.pathname === "/v1/customers/") {
      expect(parsed.searchParams.get("organization_id")).toBe(organization);
      const page = Number(parsed.searchParams.get("page"));
      const items = [...profiles.values()].slice((page - 1) * 5, page * 5);
      return Response.json({ items, pagination: { max_page: 2 } });
    }
    const item = profiles.get(parsed.pathname.split("/").at(-1) ?? "");
    if (!item) return new Response(null, { status: 404 });
    if (init?.method === "PATCH") {
      if (item.id === "polar_rejected") return new Response(null, { status: 422 });
      patched.push(item.id);
      expect(item.external_id).toBeNull();
      const payload = JSON.parse(String(init.body));
      expect(payload).toEqual({ external_id: item.id.replace("polar_", "cus_") });
      item.external_id = item.id === "polar_badverify" ? "another-system" : payload.external_id;
    } else if (apply && item.id === "polar_race") {
      item.external_id = "another-system";
    }
    return Response.json(item);
  });

  async function links() {
    return (
      await env.DB.prepare(
        `SELECT external_customer_id AS polar_customer_id, customer_id FROM customer_accounts
        WHERE connection_id = ? ORDER BY external_customer_id`,
      )
        .bind(connection)
        .all()
    ).results;
  }

  const matched = { polar_customer_id: "polar_match", customer_id: "cus_match" };
  const recovered = { polar_customer_id: "polar_recover", customer_id: "cus_recover" };
  expect((await api(seller.read, "POST", linkPath, { connection })).status).toBe(403);
  expect((await api(other.admin, "POST", linkPath, { connection })).status).toBe(404);
  const dry = await api(seller.admin, "POST", linkPath, { connection });
  expect(dry.status).toBe(200);
  expect(dry.body).toEqual({
    planned: [
      { polar_customer_id: "polar_rejected", customer_id: "cus_rejected" },
      matched,
      { polar_customer_id: "polar_race", customer_id: "cus_race" },
      { polar_customer_id: "polar_badverify", customer_id: "cus_badverify" },
    ],
    linked: [],
    skipped: [
      { polar_customer_id: "polar_duplicate", reason: "duplicate_email" },
      { polar_customer_id: "polar_no_match", reason: "no_match" },
      { polar_customer_id: "polar_blank", reason: "missing_email" },
      { polar_customer_id: "polar_existing", reason: "external_id_set" },
      { polar_customer_id: "polar_recover", reason: "external_id_set" },
    ],
  });
  expect(patched).toEqual([]);
  expect(await links()).toEqual([]);

  apply = true;
  const applied = await api(seller.admin, "POST", linkPath, { connection, apply });
  expect(applied.status).toBe(200);
  expect(applied.body.linked).toEqual([recovered, matched]);
  expect(applied.body.skipped).toEqual(
    expect.arrayContaining([
      { polar_customer_id: "polar_rejected", reason: "update_rejected" },
      { polar_customer_id: "polar_race", reason: "external_id_set" },
      { polar_customer_id: "polar_badverify", reason: "verification_failed" },
    ]),
  );
  expect(patched).toEqual(["polar_match", "polar_badverify"]);
  expect(await links()).toEqual([matched, recovered]);
  const replay = await api(seller.admin, "POST", linkPath, { connection, apply });
  expect(replay).toMatchObject({
    status: 200,
    body: {
      planned: [{ polar_customer_id: "polar_rejected", customer_id: "cus_rejected" }],
      linked: [],
      skipped: expect.arrayContaining([
        { polar_customer_id: "polar_rejected", reason: "update_rejected" },
      ]),
    },
  });
  expect(patched).toEqual(["polar_match", "polar_badverify"]);
  expect(await links()).toEqual([matched, recovered]);
});

it.each(["lost PATCH response", "failed verification"])(
  "rule-18 restores a link after Polar saved the ID and there was a %s",
  async (failure) => {
    const { seller, connection, organization } = await fixture();
    const ownkeyId = failure === "lost PATCH response" ? "cus_lostpatch" : "cus_failedread";
    await env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)")
      .bind(ownkeyId, seller.sellerId, "interrupted@example.test")
      .run();
    const customer = {
      id: "polar_interrupted",
      organization_id: organization,
      email: "interrupted@example.test",
      external_id: null as string | null,
    };
    let patches = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/customers/") {
        return Response.json({ items: [customer], pagination: { max_page: 1 } });
      }
      expect(path).toBe("/v1/customers/polar_interrupted");
      if (init?.method === "PATCH") {
        patches++;
        if (patches > 1) return new Response(null, { status: 422 });
        customer.external_id = JSON.parse(String(init.body)).external_id;
        if (failure === "lost PATCH response") return new Response(null, { status: 502 });
        return Response.json(customer);
      }
      return patches === 0 ? Response.json(customer) : new Response(null, { status: 404 });
    });

    const input = { connection, apply: true };
    const account = env.DB.prepare(
      "SELECT customer_id FROM customer_accounts WHERE connection_id = ?",
    ).bind(connection);
    expect((await api(seller.admin, "POST", linkPath, input)).status).toBe(502);
    expect(await account.first()).toBeNull();
    expect(await api(seller.admin, "POST", linkPath, input)).toMatchObject({
      status: 200,
      body: {
        planned: [],
        linked: [{ polar_customer_id: "polar_interrupted", customer_id: ownkeyId }],
      },
    });
    expect(await account.first()).toEqual({ customer_id: ownkeyId });
    expect(patches).toBe(1);
  },
);
