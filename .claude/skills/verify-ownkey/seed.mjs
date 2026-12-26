import { createHash, randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { d1, wrangler } from "./local.mjs";

const fullSeller = "sel_verifyfull";
const emptySeller = "sel_verifyempty";
const customer = "cus_verify01";
const product = "prd_verifybundle";
const license = "lic_verify01";
const key = "VERIFY-DEMO-01";
const customerEmail = "buyer@example.test";
const accountCustomer = "cus_verify52";
const retainedAsset = "verify/retained-blocks.zip";
const retainedZip = Buffer.from("UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==", "base64");
const crockford = "0123456789abcdefghjkmnpqrstvwxyz";
const dayMs = 86_400_000;
const signInMinutes = 15;

const users = [
  [fullSeller, "owner", "owner@example.test"],
  [fullSeller, "admin", "admin@example.test"],
  [fullSeller, "support", "support@example.test"],
  [emptySeller, "owner", "new@example.test"],
  [emptySeller, "support", "newsupport@example.test"],
];

function userId(email) {
  return `usr_verify${email.split("@")[0]}`;
}

function quote(value) {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return `'${serialized.replaceAll("'", "''")}'`;
}

function insert(table, row, upsert = true) {
  const columns = Object.keys(row).map((column) => `"${column}"`);
  const values = Object.values(row).map(quote);
  const updates = columns.slice(1).map((column) => `${column} = excluded.${column}`);
  const conflict = upsert ? ` ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")}` : "";
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${values.join(", ")})${conflict};`;
}

function addMonths(iso, months) {
  const date = new Date(iso);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + months + 1, 0);
  date.setUTCDate(Math.min(day, date.getUTCDate()));
  return date.toISOString();
}

function fixtures() {
  const midnight = new Date().setUTCHours(0, 0, 0, 0);
  const day = (offset) => new Date(midnight + offset * dayMs).toISOString();
  const oldest = day(-90);
  const rows = [];
  function add(table, id, values, created_at = oldest) {
    rows.push(insert(table, { id, created_at, updated_at: created_at, ...values }));
  }
  function owned(table, id, values, createdAt) {
    add(table, id, { seller_id: fullSeller, ...values }, createdAt);
  }
  add("sellers", fullSeller, { name: "Ownkey Verification Studio" });
  add("sellers", emptySeller, { name: "New Verification Seller" });
  for (const [offset, valid_licenses] of [
    [-29, 27],
    [-28, 28],
    [-27, 28],
    [-26, 29],
    [-25, 30],
    [-24, 28],
    [-23, 28],
    [-22, 28],
    [-21, 30],
    [-20, 30],
    [-19, 31],
    [-18, 31],
    [-17, 30],
    [-16, 32],
    [-15, 32],
    [-12, 33],
    [-11, 34],
    [-10, 34],
    [-9, 35],
    [-8, 34],
    [-7, 34],
    [-6, 36],
    [-5, 37],
    [-4, 37],
    [-3, 38],
    [-2, 39],
    [-1, 35],
    [0, 36],
  ]) {
    const date = day(offset).slice(0, 10);
    owned("usage_daily", `usd_${fullSeller}_${date}`, { date, valid_licenses }, day(offset));
  }
  for (const [seller, role, email] of users) {
    const id = userId(email);
    add("users", id, { email });
    add("seller_users", id.replace("usr_", "sus_"), { seller_id: seller, user_id: id, role });
  }

  const mainBrand = "brd_verifystudio";
  const plainBrand = "brd_verifyworkshop";
  owned("brands", mainBrand, {
    slug: "verification-studio",
    name: "Verification Studio for Independent Publishers, Designers, Developers, and Other People Who Make Things for the Open Web",
    logo_url: "https://assets.example.test/verification-studio.png",
    colors: { primary: "#2563eb" },
  });
  owned("brands", plainBrand, { slug: "verification-workshop", name: "Verification Workshop" });

  const polar = "con_verifypolar";
  const paddle = "con_verifypaddle";
  const legacyPaddle = "con_verifyovpaddle";
  const lemon = "con_verifylemon";
  const omittedFilesStore = "con_verifyomittedfiles";
  const edd = "con_verifyedd";
  rows.push(
    `DELETE FROM connections WHERE seller_id = ${quote(fullSeller)} AND brand_id = ${quote(mainBrand)} AND provider = 'lemonsqueezy' AND mode = 'live' AND external_store_id = '1004';`,
    `DELETE FROM connections WHERE seller_id = ${quote(fullSeller)} AND brand_id = ${quote(plainBrand)} AND provider = 'edd' AND mode = 'live' AND external_store_id = 'verification-edd-add';`,
  );
  for (const [id, brand_id, provider, mode, state, external_store_id, tax_behavior] of [
    [
      polar,
      mainBrand,
      "polar",
      "sandbox",
      "active",
      "00000000-0000-4000-8000-000000000001",
      "inclusive",
    ],
    [paddle, mainBrand, "paddle_classic", "sandbox", "active", "1001", null],
    ["con_verifybilling", mainBrand, "paddle_billing", "sandbox", "active", "slr_verify", null],
    [lemon, plainBrand, "lemonsqueezy", "live", "legacy", "1002", null],
    [omittedFilesStore, plainBrand, "lemonsqueezy", "sandbox", "active", "1005", null],
  ]) {
    owned("connections", id, {
      brand_id,
      provider,
      mode,
      state,
      external_store_id,
      tax_behavior,
      credentials: "verify fixture",
      webhook_secret: null,
      closes_at: state === "legacy" ? day(90) : null,
    });
  }
  owned("connections", legacyPaddle, {
    brand_id: mainBrand,
    provider: "paddle_classic",
    mode: "live",
    state: "legacy",
    external_store_id: "1003",
    credentials: "verify fixture",
  });
  owned("connections", edd, {
    brand_id: mainBrand,
    provider: "edd",
    mode: "live",
    state: "legacy",
    external_store_id: "verification-edd",
    credentials: "",
    closes_at: null,
  });
  const expiredJobStarted = day(-2);
  owned(
    "import_runs",
    "imp_verifyeddexpired",
    {
      connection_id: edd,
      source: "edd",
      part: "snapshot",
      status: "ready",
      cursor: null,
      counts: {},
      report: {
        brandId: mainBrand,
        storeSlug: "verification-edd",
        content: { size: 2, sha256: createHash("sha256").update("{}").digest("hex") },
      },
      started_at: expiredJobStarted,
      finished_at: null,
    },
    expiredJobStarted,
  );
  for (const [suffix, part, status, daysAgo, counts, error] of [
    ["oldfiles", "files", "failed", 4, {}, "Lemon Squeezy could not be reached"],
    [
      "catalog",
      "catalog",
      "done",
      3,
      { products_mapped: 3, plans_created: 5, products_unmapped: 1 },
    ],
    ["files", "files", "done", 2, { files_imported: 6, files_unplaced: 1 }],
    ["customers", "customers", "done", 1, { customers_seen: 1480 }],
    ["payments", "payments", "running", 0, { orders_seen: 1240, invoices_seen: 18 }],
  ]) {
    const started_at = day(-daysAgo);
    owned(
      "import_runs",
      `imp_verify${suffix}`,
      {
        connection_id: lemon,
        source: "lemonsqueezy",
        part,
        status,
        counts,
        report: {
          unmapped:
            part === "catalog"
              ? [{ ls_product_id: "4", name: "Support Package", candidates: [] }]
              : [],
          failed: [],
          unplaced:
            suffix === "files"
              ? [
                  {
                    ls_file_id: "900010",
                    name: "starter.zip",
                    reason: "no version and no stored file with its sha256",
                  },
                ]
              : [],
        },
        started_at,
        finished_at: status === "running" ? null : started_at,
        error: error ?? null,
      },
      started_at,
    );
  }
  for (const part of ["catalog", "customers", "payments", "subscriptions", "licenses"]) {
    const at = day(-5);
    owned(
      "import_runs",
      `imp_verifyomittedfiles_${part}`,
      {
        connection_id: omittedFilesStore,
        source: "lemonsqueezy",
        part,
        status: "done",
        started_at: at,
        finished_at: at,
      },
      at,
    );
  }
  rows.push(
    `UPDATE brands SET checkout_connection_id = ${quote(polar)} WHERE id = ${quote(mainBrand)};`,
  );

  const blocks = "prd_verifyblocks";
  const themes = "prd_verifythemes";
  for (const [id, brand_id, slug, name, key_prefix, install_instructions] of [
    [
      product,
      mainBrand,
      "publisher-bundle",
      "Publisher Bundle",
      "VERIFY",
      "Unzip the download.\nCopy the publisher folder to your server and run ./install.",
    ],
    [
      blocks,
      mainBrand,
      "layout-blocks",
      "Layout Blocks",
      "BLOCKS",
      "In WordPress, go to Plugins → Add New Plugin → Upload Plugin. Upload the ZIP and activate the plugin.",
    ],
    [themes, plainBrand, "studio-themes", "Studio Themes", "THEMES", null],
  ]) {
    owned("products", id, { brand_id, slug, name, key_prefix, install_instructions });
  }
  const bundlePlan = "pln_verifybundle";
  const blocksPlan = "pln_verifyblocks";
  const lifetimePlan = "pln_verifylifetime";
  const retainedPlan = "pln_verifyretained";
  for (const [
    id,
    product_id,
    name,
    kind,
    interval,
    activation_limit,
    price_amount,
    renewal_amount,
    currency,
    downloads,
  ] of [
    [
      bundlePlan,
      product,
      "Publisher Annual",
      "bundle",
      "year",
      50,
      12900,
      9900,
      "USD",
      "while_paid",
    ],
    [blocksPlan, blocks, "Blocks Monthly", "single", "month", 3, 1900, 1500, "EUR", "while_paid"],
    [lifetimePlan, blocks, "Blocks Lifetime", "single", null, null, 24900, null, "EUR", "lifetime"],
    [retainedPlan, blocks, "Blocks Annual", "single", "year", 3, 4900, null, "EUR", "lifetime"],
  ]) {
    owned("plans", id, {
      product_id,
      name,
      kind,
      interval,
      activation_limit,
      price_amount,
      renewal_amount,
      currency,
      downloads,
    });
  }
  for (const [suffix, plan_id, product_id] of [
    ["bundle", bundlePlan, product],
    ["bundleblocks", bundlePlan, blocks],
    ["bundlethemes", bundlePlan, themes],
    ["blocks", blocksPlan, blocks],
    ["lifetime", lifetimePlan, blocks],
    ["retained", retainedPlan, blocks],
  ]) {
    owned("plan_grants", `pgr_verify${suffix}`, { plan_id, product_id });
  }
  for (const [suffix, connection_id, plan_id, kind, amount, currency, interval] of [
    ["annualnew", polar, bundlePlan, "new", 12900, "USD", "year"],
    ["annualrenewal", polar, bundlePlan, "renewal", 9900, "USD", "year"],
    ["monthlynew", paddle, blocksPlan, "new", 1900, "EUR", "month"],
  ]) {
    owned("provider_prices", `ppr_verify${suffix}`, {
      connection_id,
      plan_id,
      kind,
      amount,
      currency,
      interval,
      interval_count: 1,
      external_product_id: `verify-${plan_id}`,
      external_price_id: `verify-${suffix}`,
    });
  }

  const seller = quote(fullSeller);
  const walkProducts = `SELECT id FROM products WHERE seller_id = ${seller} AND slug LIKE 'verify-catalog-%'`;
  const walkPlans = `SELECT id FROM plans WHERE seller_id = ${seller} AND (name LIKE 'Verify catalog%' OR product_id IN (${walkProducts}))`;
  rows.push(
    `DELETE FROM provider_prices WHERE seller_id = ${seller} AND (plan_id IN (${walkPlans}) OR external_price_id LIKE 'verify-catalog-%');`,
    `DELETE FROM plan_grants WHERE seller_id = ${seller} AND (plan_id IN (${walkPlans}) OR product_id IN (${walkProducts}));`,
    `DELETE FROM plans WHERE id IN (${walkPlans});`,
    `DELETE FROM release_assets WHERE seller_id = ${seller} AND release_id IN (SELECT id FROM releases WHERE seller_id = ${seller} AND (version LIKE '9.9.%' OR product_id IN (${walkProducts})));`,
    `DELETE FROM releases WHERE seller_id = ${seller} AND (version LIKE '9.9.%' OR product_id IN (${walkProducts}));`,
    `DELETE FROM products WHERE id IN (${walkProducts});`,
  );
  const stableRelease = "rel_verifystable";
  for (const [id, version, channel, released_at, yanked_at] of [
    [stableRelease, "2.0.0", "stable", day(-7), null],
    ["rel_verifybeta", "2.1.0-beta.1", "beta", day(-2), null],
    ["rel_verifyyanked", "1.9.0", "stable", day(-25), day(-14)],
  ]) {
    owned("releases", id, {
      product_id: product,
      version,
      channel,
      released_at,
      yanked_at,
      notes: "Synthetic release notes",
    });
  }
  for (const [id, filename, plan_ids, replaces] of [
    ["ast_verifyshared", "publisher.zip", null, null],
    ["ast_verifybundle", "publisher-bundle.zip", [bundlePlan], "publisher.zip"],
  ]) {
    owned("release_assets", id, {
      release_id: stableRelease,
      filename,
      plan_ids,
      replaces,
      r2_key: `verify/${filename}`,
      sha256: createHash("sha256").update(filename).digest("hex"),
      size: 4096,
    });
  }
  owned("releases", "rel_verifyretained", {
    product_id: blocks,
    version: "2.4.0",
    channel: "stable",
    released_at: day(-5),
  });
  owned("release_assets", "ast_verifyretained", {
    release_id: "rel_verifyretained",
    filename: "retained-blocks.zip",
    r2_key: retainedAsset,
    sha256: createHash("sha256").update(retainedZip).digest("hex"),
    size: retainedZip.length,
    plan_ids: [retainedPlan],
  });

  const longEmail = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(56)}.test`;
  for (let i = 1; i <= 52; i += 1) {
    const suffix = String(i).padStart(2, "0");
    const email =
      [
        customerEmail,
        longEmail,
        "long-name@example.test",
        "no-licenses@example.test",
        "many-licenses@example.test",
      ][i - 1] ?? `buyer-${suffix}@example.test`;
    const name = i === 3 ? "Alexandria ".repeat(11).trim() : `Buyer ${suffix}`;
    owned(
      "customers",
      `cus_verify${suffix}`,
      { email, name, country: i % 2 === 0 ? "DE" : "US" },
      day(1 - i),
    );
  }
  owned(
    "customers",
    "cus_verifymaria",
    { email: "orders.martin@example.test", name: "Maria Chen", country: "US" },
    day(-52),
  );
  owned("customer_accounts", "cac_verifybuyer", {
    customer_id: customer,
    connection_id: polar,
    external_customer_id: "verify-buyer",
  });

  const renewableLicense = "lic_verifyrenewal";
  const renewalCustomer = "cus_verify09";
  const states = [
    [license, customer, key, day(330), null, bundlePlan],
    ["lic_verify02", customer, "K@1", day(10), null, blocksPlan],
    ["lic_verify03", "cus_verify03", "VERIFY-DEMO-03", day(-2), null, blocksPlan],
    ["lic_verify04", "cus_verify06", "VERIFY-DEMO-04", day(-40), null, bundlePlan],
    ["lic_verify05", "cus_verify07", "VERIFY-DEMO-05", day(60), day(-5), bundlePlan],
    ["lic_verify06", "cus_verify08", "VERIFY-DEMO-06", null, null, lifetimePlan],
    [renewableLicense, renewalCustomer, "VERIFY-RENEWAL-01", day(200), null, bundlePlan],
  ];
  for (let i = 1; i <= 12; i += 1) {
    states.push([
      `lic_verifymany${i}`,
      "cus_verify05",
      `VERIFY-MANY-${i}`,
      day(30 + i),
      null,
      blocksPlan,
    ]);
  }
  for (const [id, customer_id, licenseKey, paid_until, disabled_at, plan_id] of states) {
    const isBundle = plan_id === bundlePlan;
    owned(
      "licenses",
      id,
      {
        customer_id,
        product_id: isBundle ? product : blocks,
        plan_id,
        key: licenseKey,
        key_normalized: licenseKey,
        paid_until,
        disabled_at,
        enabled_at: null,
        disabled_reason: disabled_at ? "manual" : null,
        activation_limit: isBundle ? 50 : plan_id === lifetimePlan ? null : 3,
        site_exemption: id === "lic_verify02" ? 0 : 1,
        locked_renewal_amount: null,
        locked_renewal_currency: null,
        source: isBundle ? "polar" : "paddle_classic",
      },
      id === license ? day(-35) : undefined,
    );
  }
  for (const [id, fixtureKey, product_id, plan_id, paid_until, activation_limit] of [
    ["lic_verifyaccountbundle", "VERIFY-ACCOUNT-BUNDLE", product, bundlePlan, day(60), 2],
    ["lic_verifyretained", "VERIFY-ACCOUNT-RETAINED", blocks, retainedPlan, day(-30), 3],
  ]) {
    owned("licenses", id, {
      customer_id: accountCustomer,
      product_id,
      plan_id,
      key: fixtureKey,
      key_normalized: fixtureKey,
      paid_until,
      activation_limit,
      source: "manual",
    });
  }
  for (const [name, fixtureKey, external, status, paid_until, current_period_end] of [
    ["edd", "VERIFY-ACCOUNT-EDD", "990", "active", day(20), day(20)],
    ["eddpaused", "VERIFY-ACCOUNT-EDD-PAUSED", "991", "paused", day(-15), null],
    ["eddpastdue", "VERIFY-ACCOUNT-EDD-PAST-DUE", "992", "past_due", day(-3), day(-3)],
  ]) {
    owned("licenses", `lic_verifyaccount${name}`, {
      customer_id: accountCustomer,
      product_id: blocks,
      plan_id: blocksPlan,
      key: fixtureKey,
      key_normalized: fixtureKey,
      paid_until,
      activation_limit: 3,
      source: "edd",
      external_license_id: external,
    });
    owned("external_refs", `xrf_verifyaccount${name}`, {
      connection_id: edd,
      kind: "edd-license",
      external_id: external,
      target_id: `lic_verifyaccount${name}`,
    });
    owned("subscriptions", `sub_verifyaccount${name}`, {
      license_id: `lic_verifyaccount${name}`,
      connection_id: legacyPaddle,
      external_subscription_id: `2${external}`,
      status,
      amount: 1500,
      currency: "EUR",
      current_period_end,
    });
  }
  owned("licenses", "lic_verifyaccounteddrenew", {
    customer_id: accountCustomer,
    product_id: blocks,
    plan_id: blocksPlan,
    key: "VERIFY-ACCOUNT-EDD-RENEW",
    key_normalized: "VERIFY-ACCOUNT-EDD-RENEW",
    paid_until: day(-10),
    activation_limit: 3,
    source: "edd",
    external_license_id: "993",
  });
  owned("external_refs", "xrf_verifyaccounteddrenew", {
    connection_id: edd,
    kind: "edd-license",
    external_id: "993",
    target_id: "lic_verifyaccounteddrenew",
  });
  owned("subscriptions", "sub_verifyaccounteddrenew", {
    license_id: "lic_verifyaccounteddrenew",
    connection_id: paddle,
    external_subscription_id: "2993",
    status: "canceled",
    cancel_at_period_end: 1,
    amount: 1500,
    currency: "EUR",
    current_period_end: day(-10),
  });
  owned("payments", "pay_verifyaccounteddrenew", {
    customer_id: accountCustomer,
    license_id: "lic_verifyaccounteddrenew",
    connection_id: edd,
    kind: "new",
    amount: 1500,
    currency: "EUR",
    paid_at: day(-375),
    imported_at: day(-30),
    external_payment_id: "edd-order:993",
    external_order_id: "993",
  });
  owned("licenses", "lic_verifyaccounteddonly", {
    customer_id: accountCustomer,
    product_id: product,
    plan_id: bundlePlan,
    key: "VERIFY-ACCOUNT-EDD-ONLY",
    key_normalized: "VERIFY-ACCOUNT-EDD-ONLY",
    paid_until: day(-5),
    activation_limit: 50,
    source: "edd",
    external_license_id: "994",
  });
  owned("external_refs", "xrf_verifyaccounteddonly", {
    connection_id: edd,
    kind: "edd-license",
    external_id: "994",
    target_id: "lic_verifyaccounteddonly",
  });
  for (const [suffix, kind, amount, paid_at, order] of [
    ["new", "new", 12900, day(-735), "994"],
    ["renewal", "renewal", 7900, day(-370), "995"],
  ]) {
    owned("payments", `pay_verifyaccounteddonly${suffix}`, {
      customer_id: accountCustomer,
      license_id: "lic_verifyaccounteddonly",
      connection_id: edd,
      kind,
      amount,
      currency: "USD",
      paid_at,
      imported_at: day(-30),
      external_payment_id: `edd-order:${order}`,
      external_order_id: order,
    });
  }
  for (const [name, product_id, site] of [
    ["editorial", product, "network.example.test/editorial"],
    ["shop", product, "network.example.test/shop"],
    ["studio", blocks, "studio.example.test"],
  ]) {
    owned("activations", `act_verifyaccount${name}`, {
      license_id: "lic_verifyaccountbundle",
      product_id,
      instance_id: `verify-account-${name}`,
      site_url: `https://${site}`,
      site_url_normalized: site,
      kind: "production",
      first_seen_at: day(-60),
      last_seen_at: day(-1),
      deactivated_at: null,
    });
  }

  owned("checkouts", "chk_verifyrenewal", {
    brand_id: mainBrand,
    connection_id: polar,
    customer_id: renewalCustomer,
    license_id: renewableLicense,
    plan_id: bundlePlan,
    kind: "renewal",
    amount: 9900,
    currency: "USD",
    url: "https://checkout.example.test/renewal/verify",
    status: "open",
    expires_at: day(365),
  });

  for (let i = 1; i <= 50; i += 1) {
    const site = `site-${String(i).padStart(2, "0")}.example.test`;
    owned("activations", `act_verify${i}`, {
      license_id: license,
      product_id: product,
      instance_id: `verify-site-${i}`,
      site_url: `https://${site}`,
      site_url_normalized: site,
      kind: "production",
      first_seen_at: day(-60),
      last_seen_at: day(-i),
      deactivated_at: null,
    });
  }
  for (let i = 1; i <= 8; i += 1) {
    const site = `retired-${i}.example.test`;
    owned("activations", `act_verifyretired${i}`, {
      license_id: license,
      product_id: product,
      instance_id: `verify-retired-${i}`,
      site_url: `https://${site}`,
      site_url_normalized: site,
      kind: "production",
      first_seen_at: day(i - 24),
      last_seen_at: day(i - 12),
      deactivated_at: day(i - 12),
    });
  }
  owned("activations", "act_verifylocal", {
    license_id: "lic_verify02",
    product_id: blocks,
    instance_id: "verify-local",
    site_url: "http://verify.local",
    site_url_normalized: "verify.local",
    kind: "local",
    first_seen_at: day(-5),
    last_seen_at: day(-1),
    deactivated_at: null,
  });
  for (const [id, license_id, connection_id, status, amount, currency, current_period_end] of [
    ["sub_verifyactive", license, lemon, "active", 9900, "USD", day(330)],
    ["sub_verifypastdue", "lic_verify03", paddle, "past_due", 1500, "EUR", day(-2)],
    ["sub_verifycharging", "lic_verifymany12", polar, "active", 1900, "USD", day(42)],
  ]) {
    owned("subscriptions", id, {
      license_id,
      connection_id,
      status,
      amount,
      currency,
      current_period_end,
      external_subscription_id: id === "sub_verifyactive" ? "verify-previous-subscription" : id,
    });
  }
  rows.push(
    `DELETE FROM subscriptions WHERE seller_id = ${quote(fullSeller)} AND connection_id = ${quote(polar)} AND external_subscription_id = 'verify-migration-one';`,
  );
  owned("subscriptions", "sub_verifymigrationtwo", {
    license_id: null,
    connection_id: polar,
    external_subscription_id: "verify-migration-two",
    migrated_from_id: null,
    status: "active",
    amount: 9900,
    currency: "USD",
    current_period_end: day(330),
  });

  for (const [
    id,
    license_id,
    connection_id,
    kind,
    amount,
    currency,
    paid_at,
    tax_amount,
    fee_amount,
    customer_id,
    refundKind,
    refunded_at,
  ] of [
    [
      "pay_verifyannual",
      license,
      polar,
      "new",
      12900,
      "USD",
      day(-35),
      2580,
      620,
      customer,
      "refund",
      day(-10),
    ],
    [
      "pay_verifymonthly",
      "lic_verify02",
      edd,
      "renewal",
      1500,
      "EUR",
      day(-20),
      285,
      80,
      customer,
      "refund",
      day(-10),
    ],
    [
      "pay_verifychargeback",
      license,
      paddle,
      "upgrade",
      4900,
      "USD",
      day(-2),
      980,
      200,
      customer,
      "chargeback",
      day(-1),
    ],
    [
      "pay_verifypartial",
      null,
      lemon,
      "new",
      3900,
      "EUR",
      day(-12),
      null,
      null,
      null,
      "refund",
      day(-10),
    ],
  ]) {
    owned("payments", id, {
      customer_id,
      license_id,
      connection_id,
      kind,
      amount,
      currency,
      paid_at,
      tax_amount,
      fee_amount,
      net_amount: fee_amount === null ? null : amount - fee_amount,
      tax_behavior: "exclusive",
      external_payment_id: id,
    });
    owned("refunds", id.replace("pay_", "ref_"), {
      payment_id: id,
      connection_id,
      kind: refundKind,
      amount: refundKind === "chargeback" ? amount : 200,
      currency,
      external_refund_id: id,
      refunded_at,
      tax_amount: refundKind === "refund" ? 40 : null,
      fee_amount: refundKind === "refund" ? 10 : null,
      net_amount: refundKind === "refund" ? 190 : null,
      tax_behavior: "exclusive",
    });
  }

  const salesOnly = "prd_verifybackup";
  const salesCustomer = "cus_verifysales";
  owned("products", salesOnly, {
    brand_id: mainBrand,
    slug: "cloud-backup",
    name: "Cloud Backup",
    sales_only: 1,
  });
  for (const [plan_id, name, interval, amount] of [
    ["pln_verifybackup", "Backup Monthly", "month", 900],
    ["pln_verifybackupyear", "Backup Yearly", "year", 9000],
  ]) {
    owned("plans", plan_id, {
      product_id: salesOnly,
      name,
      kind: "single",
      interval,
      activation_limit: 1,
      price_amount: amount,
      renewal_amount: amount,
      currency: "USD",
    });
    owned("plan_grants", plan_id.replace("pln_", "pgr_"), { plan_id, product_id: salesOnly });
    owned("provider_prices", plan_id.replace("pln_", "ppr_"), {
      connection_id: polar,
      plan_id,
      kind: "new",
      amount,
      currency: "USD",
      interval,
      interval_count: 1,
      external_product_id: `verify-${plan_id}`,
      external_price_id: null,
    });
  }
  owned(
    "customers",
    salesCustomer,
    { email: "backup@example.test", name: "Noor Haddad", country: "NL" },
    day(-70),
  );
  for (const [suffix, plan_id, status, cancel_at_period_end, amount, days] of [
    ["month", "pln_verifybackup", "active", 0, 900, [-66, -36, -6]],
    ["year", "pln_verifybackupyear", "past_due", 0, 9000, [-50]],
    ["left", "pln_verifybackup", "active", 1, 900, [-20]],
  ]) {
    const external_subscription_id = `verify-backup-${suffix}`;
    owned("subscriptions", `sub_verifybackup${suffix}`, {
      license_id: null,
      connection_id: polar,
      external_subscription_id,
      status,
      cancel_at_period_end,
      amount,
      currency: "USD",
      current_period_end: day(24),
    });
    for (const [index, paid] of days.entries()) {
      owned("payments", `pay_verifybackup${suffix}${index}`, {
        customer_id: salesCustomer,
        license_id: null,
        plan_id,
        connection_id: polar,
        kind: index === 0 ? "new" : "renewal",
        amount,
        currency: "USD",
        paid_at: day(paid),
        tax_amount: 0,
        fee_amount: 80,
        net_amount: amount - 80,
        tax_behavior: "exclusive",
        external_payment_id: `verify-backup-${suffix}-${index}`,
        external_subscription_id,
      });
    }
  }

  const serial = (number) => String(number).padStart(2, "0");
  const polarId = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const overviewCustomers = Array.from({ length: 6 }, (_, index) => {
    const id = `cus_verifyov${serial(index + 1)}`;
    owned("customers", id, { email: `overview${index + 1}@example.test` });
    owned("customer_accounts", `cac_verifyov${serial(index + 1)}`, {
      customer_id: id,
      connection_id: polar,
      external_customer_id: polarId(100 + index),
    });
    return id;
  });
  const annualOrders = [
    [89, 64],
    [81, 53],
    [75, 41],
    [68, 29],
    [63, 25],
    [58, 22],
    [52, 19],
    [45, 17],
    [39, 15],
    [33, 11],
    [27, 8],
    [21, 4],
    [17],
    [12],
    [7],
    [3],
  ];
  const monthlyOrders = [
    [87, 62, 37, 12],
    [83, 58, 33, 8],
    [80, 55, 30, 5],
  ];
  let renewalNumber = annualOrders.length + monthlyOrders.length;
  for (const [index, orders] of [...annualOrders, ...monthlyOrders].entries()) {
    const monthly = index >= annualOrders.length;
    const suffix = serial(index + 1);
    const license_id = monthly ? `lic_verifyov${suffix}` : `lic_verifyovannual${suffix}`;
    const customer_id = overviewCustomers[index % overviewCustomers.length];
    const key = `VERIFY-OV-${suffix}`;
    const plan_id = monthly ? blocksPlan : bundlePlan;
    const interval = monthly ? "month" : "year";
    const currency = monthly ? "EUR" : "USD";
    const renewalAmount = monthly ? 1500 : 9900;
    const createdAt = day(-orders[0]);
    const eddOrderId = String(800 + index);
    const eddLicenseId = String(900 + index);
    const initialOrderId = monthly ? `ov-initial-${suffix}` : polarId(201 + index);
    const externalSubscriptionId = String(2600 + index);
    let paidUntil = createdAt;
    const periods = orders.map((daysAgo) => {
      const paidAt = day(-daysAgo);
      const startsAt = new Date(Math.max(Date.parse(paidAt), Date.parse(paidUntil))).toISOString();
      paidUntil = addMonths(startsAt, monthly ? 1 : 12);
      return { paidAt, startsAt, endsAt: paidUntil };
    });
    owned(
      "licenses",
      license_id,
      {
        customer_id,
        product_id: monthly ? blocks : product,
        plan_id,
        key,
        key_normalized: key,
        activation_limit: monthly ? 3 : 50,
        locked_renewal_amount: renewalAmount,
        locked_renewal_currency: currency,
        source: monthly ? "edd" : "polar",
        external_license_id: monthly ? eddLicenseId : null,
        external_order_id: monthly ? null : initialOrderId,
        paid_until: paidUntil,
        updated_at: periods.at(-1).paidAt,
      },
      createdAt,
    );

    if (monthly) {
      owned(
        "subscriptions",
        `sub_verifyov${suffix}`,
        {
          license_id,
          connection_id: legacyPaddle,
          external_subscription_id: externalSubscriptionId,
          external_order_id: initialOrderId,
          status: "active",
          amount: renewalAmount,
          currency,
          current_period_end: paidUntil,
          provider_updated_at: periods.at(-1).paidAt,
          updated_at: periods.at(-1).paidAt,
        },
        createdAt,
      );
      for (const [refSuffix, kind, connection_id, external_id, target_id] of [
        ["license", "edd-license", edd, eddLicenseId, license_id],
        ["order", "edd-order-license", edd, `${eddOrderId}:${eddLicenseId}`, license_id],
        [
          "classic",
          "paddle-classic-initial-payment",
          legacyPaddle,
          initialOrderId,
          `pay_verifyov${suffix}`,
        ],
      ]) {
        owned(
          "external_refs",
          `xrf_verifyov${suffix}${refSuffix}`,
          {
            connection_id,
            kind,
            external_id,
            target_id,
          },
          createdAt,
        );
      }
    }

    for (const [orderIndex, { paidAt, startsAt, endsAt }] of periods.entries()) {
      const isNew = orderIndex === 0;
      const paymentNumber = isNew ? index + 1 : ++renewalNumber;
      const paymentSuffix = serial(paymentNumber);
      const paymentId = `pay_verifyov${paymentSuffix}`;
      const imported = monthly && isNew;
      const connection_id = imported ? edd : monthly ? legacyPaddle : polar;
      const amount = isNew ? (monthly ? 1900 : 12900) : renewalAmount;
      const feeAmount = Math.round(amount * 0.04) + 30;
      const checkoutId = !monthly && !isNew ? `chk_verifyov${paymentSuffix}` : null;
      if (checkoutId) {
        owned(
          "checkouts",
          checkoutId,
          {
            brand_id: mainBrand,
            connection_id,
            customer_id,
            license_id,
            plan_id,
            kind: "renewal",
            amount,
            currency,
            status: "paid",
            external_checkout_id: polarId(300 + paymentNumber),
            url: `https://checkout.example.test/renewal/${paymentSuffix}`,
            expires_at: new Date(Date.parse(paidAt) + dayMs).toISOString(),
          },
          paidAt,
        );
      }
      const externalOrderId = imported
        ? eddOrderId
        : monthly
          ? `ov-renewal-${paymentSuffix}`
          : polarId(200 + paymentNumber);
      owned(
        "payments",
        paymentId,
        {
          customer_id,
          license_id,
          connection_id,
          checkout_id: checkoutId,
          kind: isNew ? "new" : "renewal",
          amount,
          currency,
          paid_at: paidAt,
          imported_at: imported ? paidAt : null,
          tax_amount: imported ? null : paymentNumber % 3 === 1 ? Math.round(amount * 0.19) : 0,
          fee_amount: imported ? null : feeAmount,
          net_amount: imported ? null : amount - feeAmount,
          external_payment_id: imported
            ? `edd-order:${eddOrderId}`
            : monthly
              ? String(2700 + paymentNumber)
              : externalOrderId,
          external_order_id: externalOrderId,
          external_subscription_id: monthly && !imported ? externalSubscriptionId : null,
        },
        paidAt,
      );
      owned(
        "license_periods",
        `per_verifyov${paymentSuffix}`,
        {
          license_id,
          payment_id: imported ? null : paymentId,
          starts_at: startsAt,
          ends_at: endsAt,
          interval: imported ? null : interval,
          interval_count: imported ? null : 1,
        },
        paidAt,
      );
    }
  }
  rows.push(
    `DELETE FROM connections WHERE seller_id = ${quote(fullSeller)} AND id = 'con_verifyworkshoppaddle';`,
  );

  for (const [id, license_id, payment_id, starts_at, ends_at, interval] of [
    ["per_verifyannual", license, "pay_verifyannual", day(-35), day(330), "year"],
    ["per_verifymonthly", "lic_verify02", "pay_verifymonthly", day(-20), day(10), "month"],
    ["per_verifylifetime", "lic_verify06", null, day(-50), null, null],
    ["per_verifyrenewal", renewableLicense, null, day(-165), day(200), "year"],
  ]) {
    owned("license_periods", id, {
      license_id,
      payment_id,
      starts_at,
      ends_at,
      interval,
      interval_count: interval === null ? null : 1,
    });
  }
  owned("emails", "eml_verifylicense", {
    customer_id: customer,
    brand_id: mainBrand,
    license_id: license,
    template: "license_issued",
    to: customerEmail,
    status: "sent",
    sent_at: day(-35),
    attempts: 1,
  });
  owned("emails", "eml_verifylogin", {
    customer_id: customer,
    brand_id: mainBrand,
    template: "login_link",
    to: customerEmail,
    status: "sent",
    sent_at: day(-2),
    attempts: 1,
  });
  add("email_deliveries", "emd_verifylicense", {
    message_id: "<verify-license@example.test>",
    email_id: "eml_verifylicense",
    status: "delivered",
    status_at: day(-35),
    delivered_at: day(-35),
  });
  for (const [name, template, offset, status, error] of [
    ["late", "license_issued", -3, "deferred", "451 4.7.1 Greylisted, please try again later"],
    [
      "bounced",
      "renew_reminder_30",
      -5,
      "bounced",
      "550 5.1.1 <[address]>: The email account that you tried to reach does not exist. Please try double-checking the recipient's email address for typos or unnecessary spaces. For more information, go to https://support.example.test/mail/?p=[redacted]",
    ],
  ]) {
    const email = `eml_verify${name}`;
    owned(
      "emails",
      email,
      {
        customer_id: customer,
        brand_id: mainBrand,
        template,
        to: customerEmail,
        status: "sent",
        sent_at: day(offset),
        attempts: 1,
      },
      day(offset),
    );
    add("email_deliveries", `emd_verify${name}`, {
      message_id: `<verify-${name}@example.test>`,
      email_id: email,
      status,
      status_at: day(offset),
      error,
      error_at: day(offset),
    });
  }

  for (const [id, connection_id, type, status, received_at, error] of [
    ["evt_verifyprocessed", polar, "order.paid", "processed", day(-4), null],
    [
      "evt_verifyfailed1",
      paddle,
      "subscription_payment_succeeded",
      "failed",
      day(-3),
      "Synthetic price mapping error",
    ],
    [
      "evt_verifyfailed2",
      lemon,
      "subscription_updated",
      "failed",
      day(-2),
      "Synthetic customer mapping error",
    ],
    ["evt_verifypending", polar, "subscription.updated", "pending", day(-1), null],
  ]) {
    owned("provider_events", id, {
      connection_id,
      external_event_id: id,
      type,
      status,
      received_at,
      error,
      attempts: status === "pending" ? 0 : 1,
      processed_at: status === "processed" ? received_at : null,
      body: JSON.stringify(
        id === "evt_verifyfailed2"
          ? {
              meta: { event_name: type, test_mode: true },
              data: { type: "subscriptions", id: "verify-replay", attributes: {} },
            }
          : { type, synthetic: true },
      ),
    });
  }
  owned("provider_events", "evt_verifymigrated", {
    connection_id: polar,
    external_event_id: "evt_verifymigrated",
    type: "subscription.migrated",
    status: "processed",
    received_at: day(-5),
    attempts: 1,
    processed_at: day(-5),
    body: {
      type: "subscription.migrated",
      provider: "Lemon Squeezy",
      provider_subscription_id: "verify-previous-subscription",
      data: {
        id: "verify-migration-one",
        status: "active",
        amount: 9900,
        currency: "usd",
        current_period_end: day(330),
        cancel_at_period_end: false,
        created_at: day(-5),
        product_id: `verify-${bundlePlan}`,
      },
    },
  });
  for (const [id, external_subscription_id, resolved_license_id, reason, candidates] of [
    ["mtq_verifyopen1", "verify-migration-one", null, "several_matches", [license, "lic_verify02"]],
    ["mtq_verifyopen2", "verify-migration-two", null, "no_match", []],
    ["mtq_verifyresolved", "verify-migration-resolved", license, "no_match", []],
  ]) {
    owned("match_queue", id, {
      connection_id: polar,
      external_subscription_id,
      payload: {
        provider: "Lemon Squeezy",
        provider_subscription_id: "verify-previous-subscription",
      },
      reason,
      candidates,
      resolved_license_id,
      resolved_at: resolved_license_id ? day(-4) : null,
    });
  }
  owned("api_keys", "apk_verifyread", {
    name: "Fixture read key",
    prefix: "ok_test_fake",
    scope: "read",
    hash: createHash("sha256").update("ownkey verification inactive API key").digest("hex"),
    revoked_at: null,
  });
  return rows.join("\n");
}

export async function seed(config) {
  const file = join(config.state, `seed-${process.pid}.sql`);
  writeFileSync(file, fixtures(), { mode: 0o600 });
  try {
    await d1(config, ["--file", file, "--yes"]);
  } finally {
    unlinkSync(file);
  }
  const zip = join(config.state, `retained-${process.pid}.zip`);
  writeFileSync(zip, retainedZip, { mode: 0o600 });
  try {
    await wrangler(config, [
      "r2",
      "object",
      "put",
      `ownkey-staging/${retainedAsset}`,
      "--local",
      "--file",
      zip,
    ]);
  } finally {
    unlinkSync(zip);
  }
}

export async function requireSeed(config) {
  const { stdout } = await d1(config, [
    "--command",
    `SELECT count(*) AS sellers FROM sellers WHERE id IN (${quote(fullSeller)}, ${quote(emptySeller)})`,
  ]);
  if (JSON.parse(stdout)[0].results[0].sellers !== 2) {
    throw new Error("Missing local fixtures; run verify.mjs seed first");
  }
}

export function seedUser(seller, role) {
  const sellerId = seller === "full" ? fullSeller : emptySeller;
  const row = users.find(([id, fixtureRole]) => id === sellerId && fixtureRole === role);
  if (!row) throw new Error(`No ${role} seed user for seller ${seller}`);
  return { sellerId, email: row[2] };
}

export async function signInLink(config, seller, role) {
  const { sellerId, email } = seedUser(seller, role);
  const code = await signInCode(config, sellerId, userId(email));
  return `${config.app}/#ownkey_code=${code}`;
}

export async function buyerSignInLink(config, path) {
  const url = new URL(path, config.api);
  if (url.origin !== config.api || url.pathname !== "/account/brd_verifystudio") {
    throw new Error("Expected the seeded local buyer account");
  }
  const code = await signInCode(config, fullSeller, accountCustomer);
  url.hash = `ownkey_code=${code}`;
  return url.href;
}

async function signInCode(config, sellerId, subjectId) {
  const code = `okc_${[...randomBytes(32)].map((byte) => crockford[byte & 31]).join("")}`;
  const now = new Date();
  await d1(config, [
    "--command",
    insert(
      "sessions",
      {
        id: `ses_${randomBytes(10).toString("hex")}`,
        seller_id: sellerId,
        kind: "signin_code",
        subject_id: subjectId,
        hash: createHash("sha256").update(code).digest("hex"),
        expires_at: new Date(now.getTime() + signInMinutes * 60_000).toISOString(),
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      false,
    ),
  ]);
  return code;
}

export const readOps = [
  ["customers.list", {}],
  ["customers.find", { email: customerEmail }],
  ["customers.search", { q: "mar" }],
  ["customers.get", { customer }],
  ["licenses.find", { key }],
  ["licenses.listByCustomer", { customer }],
  ["licenses.list", {}],
  ["licenses.get", { license }],
  ["products.list", {}],
  ["products.get", { product }],
  ["plans.list", { product }],
  ["releases.list", { product }],
  ["brands.list", {}],
  ["connections.list", {}],
  ["imports.edd.listSources", {}],
  ["providerEvents.list", {}],
  ["matchQueue.list", {}],
  ["matchQueue.list", { resolved: true }],
  ["apiKeys.list", {}],
  ["emails.list", { customer }],
  ["payments.listByCustomerWithMoney", { customer }],
  ["customers.listSubscriptions", { customer: "cus_verifysales" }],
  ["payments.list", {}],
  ["payments.get", { payment: "pay_verifychargeback" }],
  ["overview.summary", { period: "30d" }],
  ["overview.summaryForDashboard", { period: "30d" }],
  ["overview.validLicenseHistory", { from: "2026-11-01", to: "2026-11-30" }],
  ["overview.productionSiteHistory", { from: "2026-11-01", to: "2026-11-30" }],
  ["overview.attention", {}],
  ["connections.listPriceWarnings", {}],
];
