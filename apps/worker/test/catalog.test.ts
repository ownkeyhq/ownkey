import { env } from "cloudflare:test";
import { newId } from "@ownkey/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  api,
  createFixtureConnection,
  type Json,
  type Seller,
  seedCatalog,
  seedSeller,
} from "./helpers";

let seller: Seller;
beforeAll(async () => {
  seller = await seedSeller();
});
afterEach(() => vi.restoreAllMocks());

describe("brands", () => {
  it("creates, reads by slug, updates and lists a brand", async () => {
    const created = await api(seller.admin, "POST", "/v1/brands", {
      slug: "priority-vision",
      name: "Priority Vision",
      embed_origins: ["https://priority.vision"],
      colors: { accent: "#112233" },
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      slug: "priority-vision",
      domain: null,
      checkout_connection_id: null,
    });

    const updated = await api(seller.admin, "PATCH", "/v1/brands/priority-vision", {
      domain: "priority.vision",
      from_email: "hello@priority.vision",
    });
    expect(updated.body).toMatchObject({
      id: created.body.id,
      domain: "priority.vision",
      name: "Priority Vision",
    });
    expect(updated.body.updated_at >= created.body.updated_at).toBe(true);
    const list = await api(seller.read, "GET", "/v1/brands");
    expect(list.body.brands.map((b: { slug: string }) => b.slug)).toContain("priority-vision");
  });

  it("gives exactly one of several concurrent creates of a slug, and 409 to the rest", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        api(seller.admin, "POST", "/v1/brands", { slug: "race", name: "Race" }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
    const rows = await env.DB.prepare(
      "SELECT count(*) AS n FROM brands WHERE slug = 'race'",
    ).first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it("refuses a checkout connection of another brand", async () => {
    const a = await api(seller.admin, "POST", "/v1/brands", { slug: "brand-a", name: "A" });
    await api(seller.admin, "POST", "/v1/brands", { slug: "brand-b", name: "B" });
    const connection = await createFixtureConnection(seller.admin, {
      brand: a.body.id,
      provider: "lemonsqueezy",
      mode: "live",
      api_key: "lsq_test_key_0123456789",
      store_id: "1",
    });
    const wrong = await api(seller.admin, "PUT", "/v1/brands/brand-b/checkout-connection", {
      connection_id: connection.body.id,
    });
    expect(wrong.status).toBe(404);
    const right = await api(seller.admin, "PUT", "/v1/brands/brand-a/checkout-connection", {
      connection_id: connection.body.id,
    });
    expect(right.body.checkout_connection_id).toBe(connection.body.id);
    const cleared = await api(seller.admin, "PUT", "/v1/brands/brand-a/checkout-connection", {
      connection_id: null,
    });
    expect(cleared.body.checkout_connection_id).toBeNull();
  });
});

describe("products and plans", () => {
  it("creates a product under a brand slug and a plan that grants it", async () => {
    await api(seller.admin, "POST", "/v1/brands", { slug: "ghost-kit", name: "Ghost Kit" });
    const product = await api(seller.admin, "POST", "/v1/products", {
      brand: "ghost-kit",
      slug: "ghost-kit-pro",
      name: "Ghost Kit Pro",
      key_prefix: "GK",
    });
    expect(product.status).toBe(200);
    expect(product.body).toHaveProperty("install_instructions", null);
    const plan = await api(seller.admin, "POST", "/v1/plans", {
      product: "ghost-kit-pro",
      name: "Freelancer",
      activation_limit: 10,
      interval: "year",
      price_amount: 9700,
      renewal_amount: 9700,
      currency: "USD",
    });
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({
      kind: "single",
      activation_limit: 10,
      free_sites: 10,
      downloads: "while_paid",
      grants: [product.body.id],
    });
  });

  it("trims and clears buyer instructions and ignores legacy product fields", async () => {
    const path = "/v1/products";
    const created = await api(seller.admin, "POST", path, {
      brand: "ghost-kit",
      slug: "installation-fixture",
      name: "Installation Fixture",
      kind: "plugin",
      wp_slug: "legacy-fixture",
      install_instructions: "  Unpack the ZIP.\nRestart the app.  ",
      activate_instructions: "  Paste the **key**.  ",
    });
    expect(created).toMatchObject({
      status: 200,
      body: {
        install_instructions: "Unpack the ZIP.\nRestart the app.",
        activate_instructions: "Paste the **key**.",
      },
    });
    expect(created.body).not.toHaveProperty("kind");
    expect(created.body).not.toHaveProperty("wp_slug");
    const product = `${path}/${created.body.id}`;
    const before = await api(seller.read, "GET", product);
    expect(before.body).toEqual(created.body);

    const atLimit = "a".repeat(2000);
    expect(
      await api(seller.admin, "PATCH", product, {
        install_instructions: ` ${atLimit} `,
        activate_instructions: ` ${atLimit} `,
      }),
    ).toMatchObject({
      status: 200,
      body: { install_instructions: atLimit, activate_instructions: atLimit },
    });
    expect(
      await api(seller.admin, "PATCH", product, { install_instructions: `${atLimit}a` }),
    ).toMatchObject({ status: 400 });
    expect(
      await api(seller.admin, "PATCH", product, { activate_instructions: `${atLimit}a` }),
    ).toMatchObject({ status: 400 });
    const list = await api(seller.read, "GET", path);
    expect(list.body.products).toContainEqual(
      expect.objectContaining({
        id: created.body.id,
        install_instructions: atLimit,
        activate_instructions: atLimit,
      }),
    );

    expect(
      await api(seller.admin, "PATCH", product, {
        install_instructions: null,
        activate_instructions: " ",
      }),
    ).toMatchObject({
      status: 200,
      body: { install_instructions: null, activate_instructions: null },
    });
  });

  it("refuses a price without a currency and a second product on a single plan", async () => {
    const noCurrency = await api(seller.admin, "POST", "/v1/plans", {
      product: "ghost-kit-pro",
      name: "X",
      activation_limit: null,
      interval: null,
      price_amount: 100,
    });
    expect(noCurrency.status).toBe(400);
    const plans = await api(seller.read, "GET", "/v1/plans?product=ghost-kit-pro");
    const planId = plans.body.plans[0].id;
    await api(seller.admin, "POST", "/v1/products", {
      brand: "ghost-kit",
      slug: "other",
      name: "Other",
    });
    const grants = await api(seller.admin, "PUT", `/v1/plans/${planId}/grants`, {
      products: ["other"],
    });
    expect(grants.status).toBe(409);
  });

  it("lets a bundle plan grant several products and always keeps its own", async () => {
    await api(seller.admin, "POST", "/v1/brands", { slug: "pv", name: "PV" });
    for (const slug of ["aspect", "essence", "bundle"]) {
      await api(seller.admin, "POST", "/v1/products", {
        brand: "pv",
        slug,
        name: slug,
      });
    }
    const plan = await api(seller.admin, "POST", "/v1/plans", {
      product: "bundle",
      name: "Lifetime",
      kind: "bundle",
      activation_limit: null,
      interval: null,
      downloads: "lifetime",
      support_interval: "year",
      support_interval_count: 1,
      price_amount: 29900,
      currency: "USD",
    });
    const set = await api(seller.admin, "PUT", `/v1/plans/${plan.body.id}/grants`, {
      products: ["aspect", "essence"],
    });
    expect(set.status).toBe(200);
    expect(set.body.grants).toHaveLength(3);
    const again = await api(seller.admin, "PUT", `/v1/plans/${plan.body.id}/grants`, {
      products: ["aspect"],
    });
    expect(again.body.grants).toHaveLength(2);
    const toSingle = await api(seller.admin, "PATCH", `/v1/plans/${plan.body.id}`, {
      kind: "single",
    });
    expect(toSingle.status).toBe(409);
  });

  it("maps a provider price once per connection and external id", async () => {
    const product = await api(seller.read, "GET", "/v1/products/ghost-kit-pro");
    const plans = await api(seller.read, "GET", `/v1/plans?product=${product.body.id}`);
    const planId = plans.body.plans[0].id;
    const brand = await api(seller.read, "GET", "/v1/brands/ghost-kit");
    const connection = await createFixtureConnection(seller.admin, {
      brand: brand.body.id,
      provider: "lemonsqueezy",
      mode: "live",
      api_key: "lsq_test_key_0123456789",
      store_id: "11111",
    });
    const price = {
      connection_id: connection.body.id,
      kind: "new",
      amount: 9700,
      currency: "USD",
      interval: "year",
      interval_count: 1,
      external_product_id: "100001",
      external_price_id: "200003",
    };
    await api(seller.admin, "POST", `/v1/plans/${planId}/provider-prices`, price);
    const twice = await api(seller.admin, "POST", `/v1/plans/${planId}/provider-prices`, {
      ...price,
      amount: 9900,
    });
    expect(twice.body.provider_prices).toHaveLength(1);
    expect(twice.body.provider_prices[0].amount).toBe(9900);
  });

  it("lists same-seller shared connections for plan mapping across brands", async () => {
    const otherSeller = await seedSeller();
    const { brand, plan } = await seedCatalog(seller, "-shared-price");
    const otherBrand = (await seedCatalog(seller, "-shared-account")).brand;
    const foreignBrand = (await seedCatalog(otherSeller, "-foreign-account")).brand;
    const local = newId("con");
    const shared = newId("con");
    const unrelated = newId("con");
    const foreign = newId("con");
    const insert = env.DB.prepare(
      "INSERT INTO connections (id, seller_id, brand_id, provider, mode, credentials, created_at, updated_at) VALUES (?, ?, ?, ?, 'sandbox', 'fixture', ?, ?)",
    );
    const now = new Date().toISOString();
    await env.DB.batch([
      insert.bind(local, seller.sellerId, brand.id, "paddle_billing", now, now),
      insert.bind(shared, seller.sellerId, otherBrand.id, "paddle_classic", now, now),
      insert.bind(unrelated, seller.sellerId, otherBrand.id, "paddle_billing", now, now),
      insert.bind(foreign, otherSeller.sellerId, foreignBrand.id, "paddle_classic", now, now),
    ]);

    const price = { kind: "new", currency: "USD", amount: 4900, external_price_id: "12345" };
    const path = `/v1/plans/${plan.id}/provider-prices`;
    const mapped = await api(seller.admin, "POST", path, { ...price, connection_id: shared });
    expect(mapped).toMatchObject({
      status: 200,
      body: { provider_prices: [{ connection_id: shared, external_price_id: "12345" }] },
    });
    expect(
      (await api(seller.admin, "POST", path, { ...price, connection_id: unrelated })).status,
    ).toBe(409);
    expect(
      (await api(seller.admin, "POST", path, { ...price, connection_id: foreign })).status,
    ).toBe(404);

    const list = `/v1/connections?brand=${brand.id}`;
    const scoped = await api(seller.read, "GET", list);
    expect(scoped.body.connections.map((connection: Json) => connection.id)).toEqual([local]);
    const withShared = await api(seller.read, "GET", `${list}&include_shared=true`);
    expect(withShared.body.connections.map((connection: Json) => connection.id).sort()).toEqual(
      [local, shared].sort(),
    );
  });
});

describe("provider price corrections", () => {
  async function fixture(suffix: string) {
    const { brand, product, plan } = await seedCatalog(seller, suffix);
    const target = await api(seller.admin, "POST", "/v1/plans", {
      product: product.id,
      name: "Agency",
      activation_limit: 10,
      interval: "year",
    });
    const connection = await createFixtureConnection(seller.admin, {
      brand: brand.id,
      provider: "polar",
      mode: "sandbox",
      api_key: "synthetic-provider-key",
      store_id: crypto.randomUUID(),
    });
    expect(connection.status, connection.text).toBe(200);
    const map = async (
      planId: string,
      externalPrice: string | null,
      externalProduct: string | null,
      kind: "new" | "renewal" = "new",
    ) => {
      const response = await api(seller.admin, "POST", `/v1/plans/${planId}/provider-prices`, {
        connection_id: connection.body.id,
        kind,
        amount: 4700,
        currency: "EUR",
        interval: "month",
        interval_count: 2,
        external_product_id: externalProduct,
        external_price_id: externalPrice,
      });
      expect(response.status).toBe(200);
      return response.body.provider_prices.find(
        (price: { external_price_id: string | null }) => price.external_price_id === externalPrice,
      );
    };
    const mapping = await map(plan.id, "fixture-original-price", null);
    const path = `/v1/plans/${plan.id}/provider-prices/${mapping.id}`;
    return { product, plan, target: target.body, mapping, path, map };
  }

  it("corrects one ID while preserving a missing ID on a legacy mapping", async () => {
    const { plan, target, mapping, path, map } = await fixture("-mapping-partial");
    const noPrice = await map(target.id, null, "fixture-product-before");
    const partial = { revision: mapping.revision, external_price_id: "fixture-corrected-price" };
    expect(await api(seller.admin, "PATCH", path, { revision: mapping.revision })).toMatchObject({
      status: 400,
    });
    expect(await api(seller.admin, "PATCH", path, partial)).toMatchObject({
      status: 200,
      body: { updated: true },
    });
    expect(await api(seller.admin, "PATCH", path, partial)).toMatchObject({
      status: 200,
      body: { updated: false },
    });
    expect(
      await api(seller.admin, "PATCH", `/v1/plans/${target.id}/provider-prices/${noPrice.id}`, {
        revision: noPrice.revision,
        external_product_id: "fixture-corrected-product",
      }),
    ).toMatchObject({ status: 200, body: { updated: true } });
    const rows = await env.DB.prepare(
      "SELECT plan_id, external_product_id, external_price_id FROM provider_prices WHERE id IN (?, ?) ORDER BY external_price_id",
    )
      .bind(mapping.id, noPrice.id)
      .all();
    expect(rows.results).toEqual([
      {
        plan_id: target.id,
        external_product_id: "fixture-corrected-product",
        external_price_id: null,
      },
      { plan_id: plan.id, external_product_id: null, external_price_id: "fixture-corrected-price" },
    ]);
  });

  it("corrects only the IDs, moves the mapping, and removes it without changing issued licenses", async () => {
    const { product, plan, target, mapping, path, map } = await fixture("-mapping");
    const other = await map(target.id, "fixture-unrelated", "fixture-other-product", "renewal");
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO customers (id, seller_id, email) VALUES ('cus_price_fixture', ?, 'buyer@example.test')",
      ).bind(seller.sellerId),
      env.DB.prepare(
        `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id,
          locked_renewal_amount, locked_renewal_currency, source)
         VALUES ('lic_price_fixture', ?, 'FIXTURE-MAPPING', 'FIXTURE-MAPPING', ?, ?, 'cus_price_fixture', 7500, 'USD', 'manual')`,
      ).bind(seller.sellerId, product.id, plan.id),
    ]);
    const visiblePrices = async () =>
      (await api(seller.read, "GET", `/v1/plans?product=${product.id}`)).body.plans;
    const corrections = {
      revision: mapping.revision,
      external_product_id: `fixture-${"x".repeat(112)}`,
      external_price_id: "fixture-new-price",
    };
    expect(await api(seller.admin, "PATCH", path, {})).toMatchObject({ status: 400 });
    expect(
      await api(seller.admin, "PATCH", path, { ...corrections, external_price_id: " " }),
    ).toMatchObject({ status: 400 });
    expect(await api(seller.admin, "PATCH", path, corrections)).toMatchObject({
      status: 200,
      body: { updated: true },
    });
    expect(await api(seller.admin, "PATCH", path, corrections)).toMatchObject({
      status: 200,
      body: { updated: false },
    });
    const [corrected] = (await visiblePrices()).find(
      (row: { id: string }) => row.id === plan.id,
    ).provider_prices;
    expect(corrected).toEqual({
      ...mapping,
      external_product_id: corrections.external_product_id,
      external_price_id: corrections.external_price_id,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(corrected.revision).not.toBe(mapping.revision);
    const move = { revision: corrected.revision, new_plan: target.id };
    expect(await api(seller.admin, "PUT", `${path}/plan`, move)).toMatchObject({
      status: 200,
      body: { updated: true },
    });
    expect(await api(seller.admin, "PUT", `${path}/plan`, move)).toMatchObject({
      status: 200,
      body: { updated: false },
    });
    const afterMove = await visiblePrices();
    expect(afterMove).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: plan.id, provider_prices: [] }),
        expect.objectContaining({
          id: target.id,
          provider_prices: expect.arrayContaining([
            other,
            { ...corrected, revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
          ]),
        }),
      ]),
    );
    const moved = afterMove
      .find((row: { id: string }) => row.id === target.id)
      .provider_prices.find((price: { id: string }) => price.id === mapping.id);
    const remove = `/v1/plans/${target.id}/provider-prices/${mapping.id}?revision=${moved.revision}`;
    expect(
      await api(seller.admin, "DELETE", `${path}?revision=${corrected.revision}`),
    ).toMatchObject({ status: 409, body: { error: { code: "mapping_changed" } } });
    expect(await api(seller.admin, "DELETE", remove)).toMatchObject({
      status: 200,
      body: { removed: true },
    });
    expect(await api(seller.admin, "DELETE", remove)).toMatchObject({
      status: 200,
      body: { removed: false },
    });
    expect(
      (await visiblePrices()).find((row: { id: string }) => row.id === target.id).provider_prices,
    ).toEqual([other]);
    expect(
      await env.DB.prepare(
        "SELECT plan_id, locked_renewal_amount, locked_renewal_currency FROM licenses WHERE id = 'lic_price_fixture'",
      ).first(),
    ).toEqual({
      plan_id: plan.id,
      locked_renewal_amount: 7500,
      locked_renewal_currency: "USD",
    });
  });

  it("refuses duplicate prices and ambiguous Polar products without changing either row", async () => {
    const { target, mapping, path, map } = await fixture("-mapping-duplicate");
    const other = await map(target.id, "fixture-duplicate", "fixture-polar-product");
    const correct = (product: string, price: string) =>
      api(seller.admin, "PATCH", path, {
        revision: mapping.revision,
        external_product_id: product,
        external_price_id: price,
      });
    expect(await correct("fixture-product", other.external_price_id)).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "duplicate_price_id",
          message: "This price ID is already mapped to Agency.",
        },
      },
    });
    expect(await correct(other.external_product_id, "fixture-unused")).toMatchObject({
      status: 409,
      body: { error: { code: "duplicate_product_id" } },
    });
    expect(
      await api(seller.admin, "PUT", `${path}/plan`, {
        revision: mapping.revision,
        new_plan: target.id,
      }),
    ).toMatchObject({
      status: 409,
      body: { error: { code: "ambiguous_plan_mapping" } },
    });
    expect(
      await env.DB.prepare(
        "SELECT id, external_product_id, external_price_id FROM provider_prices WHERE id IN (?, ?) ORDER BY external_price_id",
      )
        .bind(mapping.id, other.id)
        .all(),
    ).toMatchObject({
      results: [
        {
          id: other.id,
          external_product_id: "fixture-polar-product",
          external_price_id: "fixture-duplicate",
        },
        { id: mapping.id, external_product_id: null, external_price_id: "fixture-original-price" },
      ],
    });
    expect(await correct("fixture-product", "fixture-unused")).toMatchObject({
      status: 200,
      body: { updated: true },
    });
  });

  it("restores an earlier Polar product only on apply, with one mapping across retries", async () => {
    const { plan, target, map } = await fixture("-mapping-earlier");
    const current = await map(plan.id, "fixture-current-price", "fixture-current-product");
    await map(target.id, "fixture-other-price", "fixture-other-product");
    const endpoint = `/v1/plans/${plan.id}/provider-prices/${current.id}/earlier-polar-product`;
    const input = {
      revision: current.revision,
      external_product_id: "fixture-earlier-product",
    };
    const restore = (dry_run?: boolean) =>
      api(seller.admin, "POST", endpoint, { ...input, dry_run });
    expect(await api(seller.read, "POST", endpoint, input)).toMatchObject({ status: 403 });
    expect(
      await api(seller.admin, "POST", endpoint, { ...input, revision: "0".repeat(64) }),
    ).toMatchObject({ status: 409, body: { error: { code: "mapping_changed" } } });
    expect(await restore()).toMatchObject({ status: 200, body: { status: "would_add" } });
    expect(await restore()).toMatchObject({ status: 200, body: { status: "would_add" } });
    expect(
      await api(seller.admin, "POST", endpoint, {
        ...input,
        external_product_id: "fixture-other-product",
        dry_run: false,
      }),
    ).toMatchObject({ status: 409, body: { error: { code: "duplicate_product_id" } } });

    const results = await Promise.all([restore(false), restore(false)]);
    expect(results.map(({ body }) => body.status).sort()).toEqual(["added", "already_mapped"]);
    expect(await restore()).toMatchObject({ status: 200, body: { status: "already_mapped" } });
    const prices = await env.DB.prepare(
      "SELECT kind, external_price_id FROM provider_prices WHERE plan_id = ? AND external_product_id = ?",
    )
      .bind(plan.id, input.external_product_id)
      .all();
    expect(prices.results).toEqual([{ kind: "renewal", external_price_id: null }]);
  });

  it("rolls back the earlier Polar product if the current mapping cannot be changed", async () => {
    const { plan, target, map } = await fixture("-mapping-earlier-rollback");
    const current = await map(plan.id, "fixture-current-price", "fixture-current-product");
    const other = await map(target.id, "fixture-other-price", "fixture-other-product");
    expect(
      await api(seller.admin, "PATCH", `/v1/plans/${plan.id}/provider-prices/${current.id}`, {
        revision: current.revision,
        external_product_id: "fixture-next-product",
        external_price_id: other.external_price_id,
      }),
    ).toMatchObject({ status: 409, body: { error: { code: "duplicate_price_id" } } });
    const prices = await env.DB.prepare(
      "SELECT kind FROM provider_prices WHERE plan_id = ? AND external_product_id = ?",
    )
      .bind(plan.id, current.external_product_id)
      .all();
    expect(prices.results).toEqual([{ kind: "new" }]);
  });

  it("refuses read keys and plans outside the owning seller and brand", async () => {
    const { plan, target, mapping, path } = await fixture("-mapping-scope");
    const outsider = await seedSeller("Other synthetic seller");
    const foreign = await seedCatalog(outsider, "-foreign");
    const otherBrand = await seedCatalog(seller, "-other-brand");
    const change = {
      revision: mapping.revision,
      external_product_id: "fixture-product",
      external_price_id: "fixture-price",
    };
    const responses = await Promise.all([
      api(seller.read, "PATCH", path, change),
      api(outsider.admin, "PATCH", path, change),
      api(outsider.admin, "PUT", `${path}/plan`, {
        revision: mapping.revision,
        new_plan: foreign.plan.id,
      }),
      api(seller.admin, "PUT", `${path}/plan`, {
        revision: mapping.revision,
        new_plan: foreign.plan.id,
      }),
      api(seller.admin, "PUT", `${path}/plan`, {
        revision: mapping.revision,
        new_plan: otherBrand.plan.id,
      }),
      api(seller.admin, "PATCH", `/v1/plans/${target.id}/provider-prices/${mapping.id}`, change),
      api(seller.read, "DELETE", `${path}?revision=${mapping.revision}`),
      api(outsider.admin, "DELETE", `${path}?revision=${mapping.revision}`),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([403, 404, 404, 404, 409, 409, 403, 404]);
    expect(
      await api(
        outsider.admin,
        "DELETE",
        `/v1/plans/${foreign.plan.id}/provider-prices/${mapping.id}?revision=${mapping.revision}`,
      ),
    ).toMatchObject({ status: 200, body: { removed: false } });
    expect(
      await env.DB.prepare(
        "SELECT plan_id, external_product_id, external_price_id FROM provider_prices WHERE id = ?",
      )
        .bind(mapping.id)
        .first(),
    ).toEqual({
      plan_id: plan.id,
      external_product_id: null,
      external_price_id: "fixture-original-price",
    });
  });

  it("lets only one of two concurrent corrections use the same revision", async () => {
    const { path, mapping } = await fixture("-mapping-race");
    const request = (price: string) =>
      api(seller.admin, "PATCH", path, {
        revision: mapping.revision,
        external_product_id: "fixture-product",
        external_price_id: price,
      });
    const ids = ["fixture-race-a", "fixture-race-b"];
    const results = await Promise.all(ids.map(request));
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = results.findIndex(({ status }) => status === 200);
    expect(await request(ids[winner] as string)).toMatchObject({
      status: 200,
      body: { updated: false },
    });
    expect(
      await env.DB.prepare("SELECT external_price_id FROM provider_prices WHERE id = ?")
        .bind(mapping.id)
        .first(),
    ).toEqual({ external_price_id: ids[winner] });
  });

  it("keeps the first write for every pair of requests from the same mapping revision", async () => {
    const { plan, target, map } = await fixture("-mapping-replays");
    const actions = ["correct-a", "correct-b", "replace", "remove"] as const;
    type Action = (typeof actions)[number];
    for (const first of actions) {
      for (const second of actions) {
        const original = `fixture-${first}-${second}`;
        const row = await map(plan.id, original, null);
        const path = `/v1/plans/${plan.id}/provider-prices/${row.id}`;
        const revision = row.revision;
        const perform = (action: Action) => {
          switch (action) {
            case "replace":
              return api(seller.admin, "PUT", `${path}/plan`, { revision, new_plan: target.id });
            case "remove":
              return api(seller.admin, "DELETE", `${path}?revision=${revision}`);
            default:
              return api(seller.admin, "PATCH", path, { revision, external_price_id: action });
          }
        };
        const expected =
          first === "remove"
            ? null
            : {
                plan_id: first === "replace" ? target.id : plan.id,
                external_price_id: first === "replace" ? original : first,
              };
        const read = env.DB.prepare(
          "SELECT plan_id, external_price_id FROM provider_prices WHERE id = ?",
        ).bind(row.id);
        const trace = `${first}, then ${second}`;
        expect((await perform(first)).status, trace).toBe(200);
        expect(await read.first(), trace).toEqual(expected);
        const replay = await perform(second);
        if (first === second) {
          expect(replay, trace).toMatchObject({
            status: 200,
            body: first === "remove" ? { removed: false } : { updated: false },
          });
        } else {
          expect(replay.status, trace).toBe(first === "remove" ? 404 : 409);
        }
        expect(await read.first(), trace).toEqual(expected);
        await env.DB.prepare("DELETE FROM provider_prices WHERE id = ?").bind(row.id).run();
      }
    }
  });
});

describe("connections", () => {
  it("tests a Lemon Squeezy connection with its decrypted key and never echoes the key", async () => {
    const key = "lsq_round_trip_key_0123456789";
    const brand = await api(seller.admin, "POST", "/v1/brands", {
      slug: "lazy-blocks",
      name: "Lazy Blocks",
    });
    const connection = await createFixtureConnection(seller.admin, {
      brand: brand.body.id,
      provider: "lemonsqueezy",
      mode: "live",
      api_key: key,
      store_id: "22222",
    });
    const seen: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seen.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
      return Response.json({
        data: {
          type: "stores",
          id: "22222",
          attributes: { name: "Lazy Blocks", url: "https://lazyblocks.com" },
        },
      });
    });
    const ok = await api(seller.admin, "POST", `/v1/connections/${connection.body.id}/test`);
    expect(ok.body).toEqual({
      ok: true,
      store: { id: "22222", name: "Lazy Blocks", url: "https://lazyblocks.com" },
      error: null,
    });
    expect(seen).toEqual([`https://api.lemonsqueezy.com/v1/stores/22222 Bearer ${key}`]);

    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 401 }),
    );
    const refused = await api(seller.admin, "POST", `/v1/connections/${connection.body.id}/test`);
    expect(refused.body).toMatchObject({ ok: false, error: "Lemon Squeezy refused the API key" });
    expect(refused.text).not.toContain(key);
  });

  it("deletes an unused connection and refuses one in use", async () => {
    const brand = await api(seller.read, "GET", "/v1/brands/lazy-blocks");
    const make = () =>
      createFixtureConnection(seller.admin, {
        brand: brand.body.id,
        provider: "lemonsqueezy",
        mode: "sandbox",
        api_key: "lsq_test_key_0123456789",
        store_id: "1",
      });
    const unused = await make();
    const twice = await make();
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe("Store 1 is connected already");
    expect((await api(seller.admin, "DELETE", `/v1/connections/${unused.body.id}`)).status).toBe(
      200,
    );
    const used = await make();
    await api(seller.admin, "PUT", "/v1/brands/lazy-blocks/checkout-connection", {
      connection_id: used.body.id,
    });
    const refused = await api(seller.admin, "DELETE", `/v1/connections/${used.body.id}`);
    expect(refused.status).toBe(409);
  });
});

it("serves and updates products before the installation instructions migration", async () => {
  await env.DB.prepare("ALTER TABLE products DROP COLUMN install_instructions").run();
  const { body: brand } = await api(seller.admin, "POST", "/v1/brands", {
    slug: "before-migration",
    name: "Before Migration",
  });
  const created = await api(seller.admin, "POST", "/v1/products", {
    brand: brand.id,
    slug: "before-install-migration",
    name: "Before Migration",
  });
  expect(created).toMatchObject({
    status: 200,
    body: { slug: "before-install-migration", install_instructions: null },
  });
  expect(
    await api(seller.admin, "PATCH", `/v1/products/${created.body.id}`, {
      name: "Renamed Before Migration",
      install_instructions: null,
    }),
  ).toMatchObject({
    status: 200,
    body: { name: "Renamed Before Migration", install_instructions: null },
  });
  const refusal = {
    status: 503,
    body: { error: { code: "install_instructions_unavailable" } },
  };
  expect(
    await api(seller.admin, "PATCH", `/v1/products/${created.body.id}`, {
      name: "Name must stay",
      install_instructions: "Unpack the ZIP.",
    }),
  ).toMatchObject(refusal);
  expect(
    await api(seller.admin, "POST", "/v1/products", {
      brand: brand.id,
      slug: "instructions-before-migration",
      name: "Instructions Before Migration",
      install_instructions: "Unpack the ZIP.",
    }),
  ).toMatchObject(refusal);
  expect(await api(seller.read, "GET", `/v1/products?brand=${brand.id}`)).toMatchObject({
    status: 200,
    body: {
      products: [
        {
          ...created.body,
          name: "Renamed Before Migration",
          updated_at: expect.any(String),
        },
      ],
    },
  });
});
