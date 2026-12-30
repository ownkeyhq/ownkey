import { applyD1Migrations, env } from "cloudflare:test";
import { applyUsageLimits } from "@ownkey/core";
import * as schema from "@ownkey/core/db/schema";
import { is } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { accessStateAt } from "../../../packages/core/src/licenses/access";

const schemaTables = Object.values(schema as Record<string, unknown>)
  .filter((value): value is SQLiteTable => is(value, SQLiteTable))
  .map((table) => getTableConfig(table).name)
  .sort();

async function rows<T>(query: string): Promise<T[]> {
  return (await env.DB.prepare(query).all<T>()).results;
}

describe("migrations", () => {
  it("create every table of the schema and nothing else", async () => {
    const tables = await rows<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name",
    );
    expect(tables.map((t) => t.name)).toEqual(schemaTables);
    expect(schemaTables).toHaveLength(54);
  });

  it("create the data model's unique indexes and lookup indexes", async () => {
    const indexes = await rows<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql LIKE 'CREATE UNIQUE INDEX%' ORDER BY name",
    );
    const shapes = indexes.map((i) => i.sql.replace(/[`"]/g, "").replace(/\s+/g, " "));
    expect(shapes).toEqual([
      "CREATE UNIQUE INDEX activations_active_machine_unique ON activations (license_id,product_id,fingerprint_hash) WHERE activations.kind = 'machine' AND activations.deactivated_at IS NULL AND activations.fingerprint_hash IS NOT NULL",
      "CREATE UNIQUE INDEX activations_active_site_unique ON activations (license_id,product_id,site_url_normalized) WHERE activations.deactivated_at IS NULL",
      "CREATE UNIQUE INDEX activations_license_instance_unique ON activations (license_id,instance_id)",
      "CREATE UNIQUE INDEX api_keys_hash_unique ON api_keys (hash)",
      "CREATE UNIQUE INDEX automation_commands_reference_unique ON automation_commands (seller_id,reference)",
      "CREATE UNIQUE INDEX automation_deadline_unique ON automation_events (deadline_key)",
      "CREATE UNIQUE INDEX automation_orders_license_unique ON automation_orders (license_id)",
      "CREATE UNIQUE INDEX automation_orders_line_unique ON automation_orders (seller_id,source,store_id,order_id,line_id)",
      "CREATE UNIQUE INDEX brands_seller_slug_unique ON brands (seller_id,slug)",
      "CREATE UNIQUE INDEX checkouts_open_license_unique ON checkouts (license_id) WHERE checkouts.status = 'open'",
      "CREATE UNIQUE INDEX connections_store_unique ON connections (seller_id,provider,mode,external_store_id)",
      "CREATE UNIQUE INDEX customer_accounts_connection_external_unique ON customer_accounts (connection_id,external_customer_id)",
      "CREATE UNIQUE INDEX customers_seller_email_unique ON customers (seller_id,email)",
      "CREATE UNIQUE INDEX desktop_plans_plan_id_unique ON desktop_plans (plan_id)",
      "CREATE UNIQUE INDEX device_challenges_code_hash_unique ON device_challenges (code_hash)",
      "CREATE UNIQUE INDEX device_challenges_user_code_hash_unique ON device_challenges (user_code_hash)",
      "CREATE UNIQUE INDEX device_sessions_activation_id_unique ON device_sessions (activation_id)",
      "CREATE UNIQUE INDEX device_sessions_token_hash_unique ON device_sessions (token_hash)",
      "CREATE UNIQUE INDEX email_deliveries_message_unique ON email_deliveries (message_id)",
      "CREATE UNIQUE INDEX emails_seller_dedupe_unique ON emails (seller_id,dedupe_key)",
      "CREATE UNIQUE INDEX external_refs_connection_kind_external_unique ON external_refs (connection_id,kind,external_id)",
      "CREATE UNIQUE INDEX historical_paddle_adjustments_external_unique ON historical_paddle_adjustments (connection_id,kind,external_refund_id)",
      "CREATE UNIQUE INDEX lemon_instance_ids_license_instance_unique ON lemon_instance_ids (license_id,instance_id)",
      "CREATE UNIQUE INDEX lemon_reconciliation_explanations_record ON lemon_reconciliation_explanations (connection_id,resource,external_id,field)",
      "CREATE UNIQUE INDEX lemon_reconciliation_mismatches_record ON lemon_reconciliation_mismatches (connection_id,started_on,resource,external_id,field)",
      "CREATE UNIQUE INDEX lemon_reconciliation_runs_scan ON lemon_reconciliation_runs (connection_id,started_on)",
      "CREATE UNIQUE INDEX license_periods_payment_unique ON license_periods (payment_id)",
      "CREATE UNIQUE INDEX licenses_seller_key_unique ON licenses (seller_id,key_normalized)",
      "CREATE UNIQUE INDEX licenses_trial_unique ON licenses (customer_id,product_id) WHERE licenses.source = 'trial'",
      "CREATE UNIQUE INDEX mailing_opt_ins_connection_unique ON mailing_opt_ins (connection_id)",
      "CREATE UNIQUE INDEX native_update_assets_asset_id_unique ON native_update_assets (asset_id)",
      "CREATE UNIQUE INDEX notifications_user_dedupe_unique ON notifications (user_id,dedupe_key)",
      "CREATE UNIQUE INDEX payments_connection_external_unique ON payments (connection_id,external_payment_id)",
      "CREATE UNIQUE INDEX plan_grants_plan_product_unique ON plan_grants (plan_id,product_id)",
      "CREATE UNIQUE INDEX products_seller_slug_unique ON products (seller_id,slug)",
      "CREATE UNIQUE INDEX provider_events_connection_external_unique ON provider_events (connection_id,external_event_id)",
      "CREATE UNIQUE INDEX provider_prices_connection_kind_price_unique ON provider_prices (connection_id,kind,external_price_id)",
      "CREATE UNIQUE INDEX push_subscriptions_seller_endpoint_unique ON push_subscriptions (seller_id,endpoint)",
      "CREATE UNIQUE INDEX refunds_connection_external_unique ON refunds (connection_id,external_refund_id)",
      "CREATE UNIQUE INDEX release_asset_removals_pending_product ON release_asset_removals (product_id) WHERE release_asset_removals.completed_at IS NULL",
      "CREATE UNIQUE INDEX release_assets_r2_key_unique ON release_assets (r2_key)",
      "CREATE UNIQUE INDEX release_assets_release_filename_unique ON release_assets (release_id,filename)",
      "CREATE UNIQUE INDEX releases_product_version_unique ON releases (product_id,version)",
      "CREATE UNIQUE INDEX seller_event_usage_seller_unique ON seller_event_usage (seller_id)",
      "CREATE UNIQUE INDEX seller_hosted_billing_seller_unique ON seller_hosted_billing (seller_id)",
      "CREATE UNIQUE INDEX seller_signup_links_hash_unique ON seller_signup_links (hash)",
      "CREATE UNIQUE INDEX seller_usage_limits_seller_unique ON seller_usage_limits (seller_id)",
      "CREATE UNIQUE INDEX sessions_hash_unique ON sessions (hash)",
      "CREATE UNIQUE INDEX subscriptions_connection_external_unique ON subscriptions (connection_id,external_subscription_id)",
      "CREATE UNIQUE INDEX users_email_unique ON users (email)",
      "CREATE UNIQUE INDEX webhook_active_target_unique ON webhook_endpoints (api_key_id,secret) WHERE webhook_endpoints.disabled_at IS NULL",
    ]);
  });

  it("record every migration file and apply again as a no-op", async () => {
    const before = await rows<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id");
    expect(before.map((m) => m.name)).toEqual(env.TEST_MIGRATIONS.map((m) => m.name));
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    const after = await rows<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id");
    expect(after).toEqual(before);
  });

  it("enforce the partial unique indexes on the rows they cover", async () => {
    const seed = [
      "INSERT INTO sellers (id, name) VALUES ('sel_1', 'nK')",
      "INSERT INTO customers (id, seller_id, email) VALUES ('cus_1', 'sel_1', 'a@example.com')",
      "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_1', 'sel_1', 'lazy-blocks', 'Lazy Blocks')",
      "INSERT INTO products (id, seller_id, brand_id, slug, name) VALUES ('prd_1', 'sel_1', 'brd_1', 'lazy-blocks-pro', 'Lazy Blocks Pro')",
      "INSERT INTO plans (id, seller_id, product_id, name) VALUES ('pln_1', 'sel_1', 'prd_1', 'Personal')",
      "INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source) VALUES ('lic_1', 'sel_1', 'k', 'K', 'prd_1', 'pln_1', 'cus_1', 'manual')",
    ];
    await env.DB.batch(seed.map((q) => env.DB.prepare(q)));
    const activation = (id: string, deactivatedAt: string | null) =>
      env.DB.prepare(
        "INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url, site_url_normalized, kind, first_seen_at, last_seen_at, deactivated_at) VALUES (?, 'sel_1', 'lic_1', 'prd_1', ?, 'https://a.com', 'a.com', 'production', 'now', 'now', ?)",
      ).bind(id, id, deactivatedAt);

    await activation("act_1", "2026-01-01T00:00:00.000Z").run();
    await activation("act_2", null).run();
    await expect(activation("act_3", null).run()).rejects.toThrow(/UNIQUE constraint failed/);

    const machine = (id: string, deactivatedAt: string | null) =>
      env.DB.prepare(
        "INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url, site_url_normalized, kind, fingerprint_hash, first_seen_at, last_seen_at, deactivated_at) VALUES (?, 'sel_1', 'lic_1', 'prd_1', ?, '', ?, 'machine', 'fixture-hash', 'now', 'now', ?)",
      ).bind(id, id, `MACHINE:${id}`, deactivatedAt);

    await machine("act_4", "2026-01-01T00:00:00.000Z").run();
    await machine("act_5", null).run();
    await expect(machine("act_6", null).run()).rejects.toThrow(
      /UNIQUE constraint failed: activations.license_id, activations.product_id, activations.fingerprint_hash/,
    );
  });

  it("backfills instructions for a product created before the column existed", async () => {
    const db = env.TEST_MIGRATION_DB;
    const index = env.TEST_MIGRATIONS.findIndex((migration) => migration.name.startsWith("0016_"));
    expect(index).toBeGreaterThan(0);
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, index));
    await db.batch([
      db.prepare("INSERT INTO sellers (id, name) VALUES ('sel_install', 'Fixture')"),
      db.prepare(
        "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_install', 'sel_install', 'fixture', 'Fixture')",
      ),
      db.prepare(
        "INSERT INTO products (id, seller_id, brand_id, slug, name, kind) VALUES ('prd_install', 'sel_install', 'brd_install', 'fixture-theme', 'Fixture Theme', 'theme')",
      ),
    ]);
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(index, index + 1));
    expect(
      await db
        .prepare("SELECT install_instructions FROM products WHERE id = 'prd_install'")
        .first("install_instructions"),
    ).toBe("Open your site's theme settings, upload the ZIP, and activate the theme.");
  });
  it("preserves existing release storage keys and sizes across the reservation migration", async () => {
    const db = env.TEST_MIGRATION_DB;
    const index = env.TEST_MIGRATIONS.findIndex((migration) => migration.name.startsWith("0023_"));
    expect(index).toBeGreaterThan(0);
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, index));
    await db.batch([
      db.prepare("INSERT INTO sellers (id, name) VALUES ('sel_storage', 'Fixture')"),
      db.prepare(
        "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_storage', 'sel_storage', 'fixture', 'Fixture')",
      ),
      db.prepare(
        "INSERT INTO products (id, seller_id, brand_id, slug, name) VALUES ('prd_storage', 'sel_storage', 'brd_storage', 'fixture', 'Fixture')",
      ),
      db.prepare(
        "INSERT INTO releases (id, seller_id, product_id, version, released_at) VALUES ('rel_storage', 'sel_storage', 'prd_storage', '1.0.0', '2000-01-01T00:00:00.000Z')",
      ),
      db.prepare(
        "INSERT INTO release_assets (id, seller_id, release_id, filename, r2_key, sha256, size) VALUES ('ast_storage', 'sel_storage', 'rel_storage', 'old.zip', 'fixture/old.zip', 'synthetic', 9)",
      ),
    ]);
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(index, index + 1));
    expect(
      await db.prepare("SELECT r2_key, size FROM release_assets WHERE id = 'ast_storage'").first(),
    ).toEqual({ r2_key: "fixture/old.zip", size: 9 });
  });

  it("preserves hosted plans and usage before and after the usage-limit migration", async () => {
    const db = env.TEST_MIGRATION_DB;
    const index = env.TEST_MIGRATIONS.findIndex(({ queries }) =>
      queries.some((query) => query.includes("CREATE TABLE `seller_usage_limits`")),
    );
    expect(index).toBeGreaterThan(0);
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, index));
    await db.batch([
      db.prepare("INSERT INTO sellers (id, name, plan) VALUES ('sel_usage', 'Fixture', 'start')"),
      db.prepare(
        "INSERT INTO usage_daily (id, seller_id, date, valid_licenses) VALUES ('usd_usage', 'sel_usage', '2030-01-01', 501)",
      ),
    ]);
    const time = Date.parse("2030-01-01T03:00:00Z");
    expect(await applyUsageLimits(db, time)).toEqual([]);

    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(index, index + 1));
    expect(await applyUsageLimits(db, time)).toEqual([]);
    expect(
      await db
        .prepare(
          "SELECT s.plan, u.valid_licenses FROM sellers s JOIN usage_daily u ON u.seller_id = s.id WHERE s.id = 'sel_usage'",
        )
        .first(),
    ).toEqual({ plan: "start", valid_licenses: 501 });
  });

  it("defaults existing plans to 14 grace days and reads them before and after migration", async () => {
    const db = env.TEST_MIGRATION_DB;
    const index = env.TEST_MIGRATIONS.findIndex(({ name }) =>
      name.endsWith("_plan_grace_days.sql"),
    );
    expect(index).toBeGreaterThan(0);
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, index));
    await db.batch(
      [
        "INSERT INTO sellers (id, name) VALUES ('sel_grace', 'Grace fixture')",
        "INSERT INTO brands (id, seller_id, slug, name) VALUES ('brd_grace', 'sel_grace', 'grace', 'Grace fixture')",
        "INSERT INTO products (id, seller_id, brand_id, slug, name) VALUES ('prd_grace', 'sel_grace', 'brd_grace', 'plugin', 'Plugin fixture')",
        "INSERT INTO plans (id, seller_id, product_id, name) VALUES ('pln_grace', 'sel_grace', 'prd_grace', 'Fixture')",
        "INSERT INTO customers (id, seller_id, email) VALUES ('cus_grace', 'sel_grace', 'grace@example.test')",
        "INSERT INTO licenses (id, seller_id, product_id, plan_id, customer_id, key, key_normalized, source, paid_until) VALUES ('lic_grace', 'sel_grace', 'prd_grace', 'pln_grace', 'cus_grace', 'GRACE', 'GRACE', 'manual', '2029-01-01T00:00:00.000Z')",
        "INSERT INTO connections (id, seller_id, brand_id, provider, mode, external_store_id, credentials) VALUES ('con_grace', 'sel_grace', 'brd_grace', 'polar', 'sandbox', 'grace', 'fixture')",
        "INSERT INTO subscriptions (id, seller_id, license_id, connection_id, external_subscription_id, status) VALUES ('sub_grace', 'sel_grace', 'lic_grace', 'con_grace', 'grace', 'past_due')",
      ].map((query) => db.prepare(query)),
    );
    const check = () =>
      drizzle(db)
        .select({ state: accessStateAt("2029-01-04T00:00:00.000Z") })
        .from(schema.licenses)
        .get();
    expect(await check()).toEqual({ state: "expired" });

    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(index, index + 1));
    const [existing] = await drizzle(db).select({ id: schema.plans.id }).from(schema.plans);
    expect(existing).toEqual({ id: "pln_grace" });
    expect(await check()).toEqual({ state: "valid" });
    const automation = env.TEST_MIGRATIONS.findIndex((migration) =>
      migration.name.startsWith("0046_"),
    );
    expect(automation).toBeGreaterThan(index);
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(index + 1, automation));
    expect(await check()).toEqual({ state: "valid" });
    await db.prepare("UPDATE subscriptions SET grace_blocked = 1 WHERE id = 'sub_grace'").run();
    expect(await check()).toEqual({ state: "expired" });
    await db.prepare("UPDATE subscriptions SET grace_blocked = 0 WHERE id = 'sub_grace'").run();
    await db.prepare("UPDATE plans SET grace_days = 2 WHERE id = 'pln_grace'").run();
    expect(await check()).toEqual({ state: "expired" });
  });

  it("preserves prior keys and hooks and keeps accepting their old insert shapes", async () => {
    const db = env.TEST_MIGRATION_DB;
    const index = env.TEST_MIGRATIONS.findIndex((migration) => migration.name.startsWith("0046_"));
    expect(index).toBeGreaterThan(0);
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, index));
    await db.prepare("INSERT INTO sellers(id,name) VALUES ('sel_existing','Existing')").run();
    const legacy = (suffix: string) =>
      db.batch([
        db
          .prepare(
            "INSERT INTO api_keys(id,seller_id,name,prefix,hash,scope) VALUES (?,'sel_existing','CLI','prefix',?,'read')",
          )
          .bind(`apk_${suffix}`, suffix),
        db
          .prepare(
            `INSERT INTO webhook_endpoints(id,seller_id,url,secret,events) VALUES (?,'sel_existing','fixture','same','[]')`,
          )
          .bind(`whe_${suffix}`),
        db
          .prepare(
            `INSERT INTO webhook_deliveries(id,seller_id,endpoint_id,event,status) VALUES (?,'sel_existing',?,'legacy','failed')`,
          )
          .bind(`whd_${suffix}`, `whe_${suffix}`),
      ]);
    await legacy("old");
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(index));
    await legacy("new");
    const hooks = await db
      .prepare(`SELECT d.id,d.status,h.secret,h.events,h.api_key_id,d.event_id FROM webhook_deliveries d
      JOIN webhook_endpoints h ON h.id = d.endpoint_id ORDER BY d.id`)
      .all();
    expect(hooks.results).toEqual(
      ["whd_new", "whd_old"].map((id) => ({
        id,
        status: "failed",
        secret: "same",
        events: "[]",
        api_key_id: null,
        event_id: null,
      })),
    );
    expect(
      await db.prepare("SELECT count(*) AS n FROM api_keys WHERE scope = 'read'").first("n"),
    ).toBe(2);
  });
});
