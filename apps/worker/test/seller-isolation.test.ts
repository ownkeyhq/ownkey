import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { run } from "../../../packages/cli/src/main.ts";
import { issueSession, signInCodeMs } from "../../../packages/core/src/auth/sessions.ts";
import {
  api,
  callTool,
  clientIp,
  createFixtureConnection,
  type Json,
  origin,
  seedCatalog,
  seedSeller,
  upload,
} from "./helpers";

const buyerEmail = "buyer@example.test";
const filename = "plugin.zip";

async function seedTenant(label: "a" | "b") {
  const seller = await seedSeller(`Seller ${label}`);
  const { brand, product, plan } = await seedCatalog(seller, `-isolation-${label}`);
  const customer = `cus_isolation${label}`;
  const license = `lic_isolation${label}`;
  const event = `evt_isolation${label}`;
  const key = crypto.randomUUID();
  const version = label === "a" ? "1.0.0" : "2.0.0";
  const zip = new TextEncoder().encode(`Synthetic plugin archive for seller ${label}`);

  const release = await api(seller.admin, "POST", "/v1/releases", {
    product: product.id,
    version,
  });
  expect(release.status).toBe(200);
  expect((await upload(seller.admin, release.body.id, filename, zip)).status).toBe(200);
  const connection = await createFixtureConnection(seller.admin, {
    brand: brand.id,
    provider: "lemonsqueezy",
    mode: "sandbox",
    api_key: "synthetic-provider-key",
    store_id: "123",
  });
  expect(connection.status).toBe(200);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customer,
      seller.sellerId,
      buyerEmail,
    ),
    env.DB.prepare(
      `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id,
         activation_limit, source) VALUES (?, ?, ?, upper(?), ?, ?, ?, 1, 'manual')`,
    ).bind(license, seller.sellerId, key, key, product.id, plan.id, customer),
    env.DB.prepare(
      `INSERT INTO provider_events (id, seller_id, connection_id, external_event_id, type, status, received_at)
       VALUES (?, ?, ?, 'fixture-order', 'order_created', 'processed', '2026-01-01T00:00:00.000Z')`,
    ).bind(event, seller.sellerId, connection.body.id),
    env.DB.prepare(
      `INSERT INTO payments (id, seller_id, customer_id, license_id, connection_id, external_payment_id, kind, amount, currency, paid_at)
       VALUES (?, ?, ?, ?, ?, 'fixture-order', 'new', 4900, 'USD', '2026-01-01T00:00:00.000Z')`,
    ).bind(`pay_isolation${label}`, seller.sellerId, customer, license, connection.body.id),
  ]);
  const apiKeys = await env.DB.prepare("SELECT id FROM api_keys WHERE seller_id = ? ORDER BY id")
    .bind(seller.sellerId)
    .all<{ id: string }>();
  expect(apiKeys.results).toHaveLength(2);

  return {
    seller,
    brand,
    product,
    plan,
    customer,
    connection: connection.body.id,
    license,
    event,
    key,
    release: release.body.id,
    version,
    zip,
    apiKeys: apiKeys.results.map(({ id }) => id),
    dashboard: await dashboard(seller.sellerId, label),
  };
}

type Tenant = Awaited<ReturnType<typeof seedTenant>>;

async function cli(tenant: Tenant, ...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await run([...args, "--json"], {
    env: { OWNKEY_API_URL: origin, OWNKEY_API_KEY: tenant.seller.admin },
    fetch: (input, init) => SELF.fetch(input, init),
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    readConfig: async () => null,
    writeConfig: async () => {
      throw new Error("Unexpected config write");
    },
    sleep: async () => {
      throw new Error("Unexpected sleep");
    },
    openFile: async () => {
      throw new Error("Unexpected file read");
    },
  });
  expect(code, stderr).toBe(0);
  return JSON.parse(stdout) as Json;
}

async function dashboard(sellerId: string, label: "a" | "b") {
  const owner = `usr_isolation${label}`;
  const email = `owner-${label}@example.test`;
  const app = env.APP_ORIGIN;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(owner, email),
    env.DB.prepare(
      "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
    ).bind(`sus_isolation${label}`, sellerId, owner),
  ]);
  const { token: code } = await issueSession(
    env.DB,
    "signin_code",
    sellerId,
    owner,
    signInCodeMs,
    new Date(),
  );
  const session = await SELF.fetch(`${app}/app/session`, {
    method: "POST",
    headers: { Origin: app, "Content-Type": "application/json", "CF-Connecting-IP": clientIp() },
    body: JSON.stringify({ code }),
  });
  expect(session.status).toBe(200);
  const cookie = session.headers.get("Set-Cookie")?.split(";")[0];
  if (!cookie) throw new Error("The dashboard did not issue a session cookie");
  const me = await SELF.fetch(`${app}/app/me`, { headers: { Cookie: cookie } });
  expect(await me.json()).toEqual({
    seller_id: sellerId,
    seller_name: `Seller ${label}`,
    email,
    role: "owner",
  });

  return async (op: string, input: Record<string, unknown> = {}) => {
    const response = await SELF.fetch(`${app}/app/ops/${op}`, {
      method: "POST",
      headers: { Origin: app, Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const body = (await response.json()) as Json;
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  };
}

function lists(tenant: Tenant) {
  return [
    {
      op: "brands.list",
      path: "/v1/brands",
      args: ["brands", "list"],
      field: "brands",
      ids: [tenant.brand.id],
    },
    {
      op: "products.list",
      path: "/v1/products",
      args: ["products", "list"],
      field: "products",
      ids: [tenant.product.id],
    },
    {
      op: "plans.list",
      path: "/v1/plans",
      args: ["plans", "list"],
      field: "plans",
      ids: [tenant.plan.id],
    },
    {
      op: "releases.list",
      path: `/v1/releases?product=${tenant.product.id}`,
      args: ["releases", "list", "--product", tenant.product.id],
      input: { product: tenant.product.id },
      field: "releases",
      ids: [tenant.release],
    },
    {
      op: "customers.list",
      path: "/v1/customers",
      args: ["customers", "list"],
      field: "customers",
      ids: [tenant.customer],
    },
    {
      op: "licenses.listByCustomer",
      path: `/v1/customers/${tenant.customer}/licenses`,
      args: ["licenses", "list-by-customer", tenant.customer],
      input: { customer: tenant.customer },
      field: "licenses",
      ids: [tenant.license],
    },
    {
      op: "providerEvents.list",
      path: "/v1/provider-events",
      args: ["provider-events", "list"],
      field: "events",
      ids: [tenant.event],
    },
    {
      op: "apiKeys.list",
      path: "/v1/api-keys",
      args: ["api-keys", "list"],
      field: "api_keys",
      ids: tenant.apiKeys,
    },
  ];
}

type ListQuery = ReturnType<typeof lists>[number];

const transports: Record<string, (tenant: Tenant, query: ListQuery) => Promise<Json>> = {
  REST: async (tenant, query) => {
    const res = await api(tenant.seller.admin, "GET", query.path);
    expect(res.status, query.path).toBe(200);
    return res.body;
  },
  MCP: async (tenant, query) => {
    const res = await callTool(tenant.seller.admin, query.op.replace(".", "_"), query.input);
    expect(res.raw.status, query.op).toBe(200);
    expect(res.isError, query.op).toBe(false);
    return res.data;
  },
  CLI: (tenant, query) => cli(tenant, ...query.args),
  dashboard: (tenant, query) => tenant.dashboard(query.op, query.input),
};

let a: Tenant;
let b: Tenant;

beforeAll(async () => {
  a = await seedTenant("a");
  b = await seedTenant("b");
});

describe("seller isolation", () => {
  it.each(Object.entries(transports))(
    "lists exactly the signed-in seller's records through %s",
    async (_name, read) => {
      for (const tenant of [a, b]) {
        for (const query of lists(tenant)) {
          const result = await read(tenant, query);
          expect(result[query.field].map((row: Json) => row.id).sort(), query.op).toEqual(
            query.ids,
          );
        }
      }
    },
  );

  it("licenses.list excludes another seller's rows and counts", async () => {
    const result = await api(a.seller.read, "GET", "/v1/licenses");
    expect(result.status).toBe(200);
    expect(result.body.licenses.map((row: Json) => row.id)).toEqual(["lic_isolationa"]);
    expect(result.body.counts).toEqual({ valid: 1, expiring: 0, past_due: 0, disabled: 0 });
    const cursor = await api(a.seller.read, "GET", "/v1/licenses?before=lic_isolationb");
    expect(cursor.status).toBe(200);
    expect(cursor.body.licenses).toEqual([]);
  });

  it("payments.list excludes another seller's rows", async () => {
    const result = await api(a.seller.read, "GET", "/v1/payments");
    expect(result.status).toBe(200);
    expect(result.body.payments.map((row: Json) => row.id)).toEqual(["pay_isolationa"]);
    const cursor = await api(a.seller.read, "GET", "/v1/payments?before=pay_isolationb");
    expect(cursor.status).toBe(200);
    expect(cursor.body.payments).toEqual([]);
  });

  it("payments.get refuses another seller's payment", async () => {
    const result = await api(a.seller.read, "GET", "/v1/payments/pay_isolationb");
    expect(result.status).toBe(404);
    expect(result.body).toEqual({
      error: { code: "not_found", message: 'No payment "pay_isolationb"' },
    });
  });

  it("customers.search excludes another seller's customers and keys", async () => {
    const search = (q: string) =>
      api(a.seller.read, "GET", `/v1/customers/search?q=${encodeURIComponent(q)}`);
    const email = await search("buyer");
    expect(email.status).toBe(200);
    expect(email.body.results.map((row: Json) => row.customer.id)).toEqual(["cus_isolationa"]);
    const ownKey = await search(a.key);
    expect(ownKey.status).toBe(200);
    expect(ownKey.body.results).toMatchObject([
      { customer: { id: "cus_isolationa" }, matched: "key", license_id: "lic_isolationa" },
    ]);
    const foreignKey = await search(b.key);
    expect(foreignKey.status).toBe(200);
    expect(foreignKey.body.results).toEqual([]);
  });

  it("reads one provider event through REST with a read key and through the dashboard", async () => {
    const event = {
      id: a.event,
      connection_id: a.connection,
      type: "order_created",
      status: "processed",
      attempts: 0,
      received_at: "2026-01-01T00:00:00.000Z",
      processed_at: null,
      error: null,
    };
    const res = await api(a.seller.read, "GET", `/v1/provider-events/${a.event}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(event);
    expect(await a.dashboard("providerEvents.get", { event: a.event })).toEqual(event);
  });

  it.each(["another seller's", "an unknown"])("returns 404 for %s provider event", async (kind) => {
    const event = kind === "another seller's" ? b.event : "evt_unknown";
    const res = await api(a.seller.read, "GET", `/v1/provider-events/${event}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: "not_found", message: `No event "${event}"` } });
  });

  it("keeps the other seller's records intact after ordinary writes through all four surfaces", async () => {
    const tables = [
      "brands",
      "products",
      "plans",
      "releases",
      "customers",
      "licenses",
      "provider_events",
    ];
    const snapshot = async () =>
      (
        await env.DB.batch([
          ...tables.map((table) =>
            env.DB.prepare(`SELECT * FROM ${table} WHERE seller_id = ? ORDER BY id`).bind(
              a.seller.sellerId,
            ),
          ),
          env.DB.prepare(
            "SELECT id, name, hash, scope, revoked_at FROM api_keys WHERE seller_id = ? ORDER BY id",
          ).bind(a.seller.sellerId),
        ])
      ).map(({ results }) => results);
    const before = await snapshot();

    const brand = await api(b.seller.admin, "PATCH", `/v1/brands/${b.brand.id}`, {
      from_name: "Seller B",
    });
    expect(brand).toMatchObject({ status: 200, body: { id: b.brand.id, from_name: "Seller B" } });
    const plan = await callTool(b.seller.admin, "plans_update", {
      plan: b.plan.id,
      price_amount: 5900,
    });
    expect(plan).toMatchObject({ isError: false, data: { id: b.plan.id, price_amount: 5900 } });
    expect(
      await cli(
        b,
        "products",
        "update",
        b.product.id,
        "--install-instructions",
        "Install Seller B",
        "--activate-instructions",
        "Activate **Seller B**",
      ),
    ).toMatchObject({
      id: b.product.id,
      install_instructions: "Install Seller B",
      activate_instructions: "Activate **Seller B**",
    });
    expect(
      await b.dashboard("licenses.setLimit", {
        license: b.license,
        activation_limit: 3,
      }),
    ).toMatchObject({ id: b.license, activation_limit: 3 });

    expect(await snapshot()).toEqual(before);
    const saved = await env.DB.batch([
      env.DB.prepare("SELECT id, from_name FROM brands WHERE seller_id = ?").bind(
        b.seller.sellerId,
      ),
      env.DB.prepare("SELECT id, price_amount FROM plans WHERE seller_id = ?").bind(
        b.seller.sellerId,
      ),
      env.DB.prepare(
        "SELECT id, install_instructions, activate_instructions FROM products WHERE seller_id = ?",
      ).bind(b.seller.sellerId),
      env.DB.prepare("SELECT id, activation_limit FROM licenses WHERE seller_id = ?").bind(
        b.seller.sellerId,
      ),
    ]);
    expect(saved.map(({ results }) => results)).toEqual([
      [{ id: b.brand.id, from_name: "Seller B" }],
      [{ id: b.plan.id, price_amount: 5900 }],
      [
        {
          id: b.product.id,
          install_instructions: "Install Seller B",
          activate_instructions: "Activate **Seller B**",
        },
      ],
      [{ id: b.license, activation_limit: 3 }],
    ]);
  });
});

describe("public WordPress and customer account", () => {
  const activation = (tenant: Tenant, key: string, site: string) =>
    api(null, "POST", `/wp/v1/${tenant.product.id}/activate`, { license: key, url: site });

  it("rule-13: activates each seller's own key and refuses a key from the other catalog", async () => {
    const site = "https://shop.example.com";
    for (const tenant of [a, b]) {
      const response = await activation(tenant, tenant.key, site);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ success: true, instance_id: expect.any(String) });
    }
    const refused = await activation(a, b.key, site);
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ success: false, error: "license_key not found." });
    const update = await api(null, "POST", `/wp/v1/${a.product.id}/update`, {
      version: "0.9.0",
      slug: a.product.slug,
      url: site,
    });
    expect(update.status).toBe(200);
    expect(update.body).toEqual({
      success: true,
      name: a.product.name,
      version: a.version,
      download_link: "",
    });
    const { results } = await env.DB.prepare(
      "SELECT seller_id, license_id, product_id FROM activations WHERE site_url = ? ORDER BY seller_id",
    )
      .bind(site)
      .all();
    expect(results).toEqual(
      [a, b].map((tenant) => ({
        seller_id: tenant.seller.sellerId,
        license_id: tenant.license,
        product_id: tenant.product.id,
      })),
    );
  });

  it("rule-12 and rule-15: keeps buyer accounts, downloads, and site deactivation scoped", async () => {
    const site = "https://account.example.test";
    for (const tenant of [a, b]) {
      const page = await SELF.fetch(`${origin}/account/${tenant.brand.slug}`);
      expect(page.status).toBe(200);
      const html = await page.text();
      const config = JSON.parse(
        /<script id="ownkey-config" type="application\/json">(.*?)<\/script>/.exec(html)?.[1] ??
          "null",
      );
      expect(config.brand.slug).toBe(tenant.brand.slug);

      const session = await api(
        tenant.seller.admin,
        "POST",
        `/v1/customers/${tenant.customer}/sessions`,
      );
      expect(session.status).toBe(200);
      expect((await activation(tenant, tenant.key, site)).status).toBe(200);
      const account = await api(
        session.body.token,
        "GET",
        `/v1/account?brand=${tenant.brand.slug}`,
      );
      expect(account.status).toBe(200);
      expect(account.body).toEqual({
        customer: { email: buyerEmail, name: null },
        licenses: [
          expect.objectContaining({
            id: tenant.license,
            key: tenant.key,
            product: {
              id: tenant.product.id,
              name: tenant.product.name,
              logo_url: null,
              install_instructions: tenant === b ? "Install Seller B" : null,
              activate_instructions: tenant === b ? "Activate **Seller B**" : null,
              install_html: tenant === b ? "<p>Install Seller B</p>" : null,
              activate_html: tenant === b ? "<p>Activate <strong>Seller B</strong></p>" : null,
            },
            latest_version: tenant.version,
            sites: expect.arrayContaining([
              expect.objectContaining({ product_id: tenant.product.id, site_url: site }),
            ]),
          }),
        ],
      });
      const link = await api(
        session.body.token,
        "POST",
        `/v1/account/licenses/${tenant.license}/download-link`,
      );
      expect(link).toMatchObject({ status: 200, body: { version: tenant.version, filename } });
      const download = await SELF.fetch(link.body.url);
      expect(download.status).toBe(200);
      expect(download.headers.get("Content-Type")).toBe("application/zip");
      expect(new Uint8Array(await download.arrayBuffer())).toEqual(tenant.zip);
      if (tenant === b) {
        const siteRow = account.body.licenses[0].sites.find((row: Json) => row.site_url === site);
        const removed = await api(
          session.body.token,
          "POST",
          `/v1/account/activations/${siteRow.id}/deactivate`,
        );
        expect(removed).toMatchObject({ status: 200, body: { deactivated: true } });
      }
    }
    const active = await env.DB.prepare(
      "SELECT seller_id, license_id FROM activations WHERE site_url = ? AND deactivated_at IS NULL",
    )
      .bind(site)
      .all();
    expect(active.results).toEqual([{ seller_id: a.seller.sellerId, license_id: a.license }]);
  });
});
