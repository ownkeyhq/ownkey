import { createHash } from "node:crypto";

// Synthetic store with several thousand licenses, the size at which list and report queries start
// to cost more than the network. Every value is generated from its index, so two runs are equal.
const customers = 5_000;
const licenses = 5_500;
const extraPayments = 3_500;
const activations = 6_000;
const events = 3_500;
const notifications = 120;
const dayMs = 86_400_000;

export const benchSeller = "sel_benchstore";
export const benchToken = `oku_${"bench0t0ken".padEnd(32, "7")}`;
export const buyerCode = (run) => `okc_${`ben${run.toString(8)}`.padEnd(32, "8")}`;
export const benchBrand = "brd_benchstudio";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const pad = (value, size = 5) => String(value).padStart(size, "0");

function literal(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${String(value).replaceAll("'", "''")}'`;
}

export function benchFixtures(buyerCodes) {
  const now = Date.now();
  const at = (daysAgo) => new Date(now - daysAgo * dayMs).toISOString();
  const lines = [];
  const add = (table, rows) => {
    const columns = Object.keys(rows[0]);
    const names = columns.map((column) => `"${column}"`).join(",");
    for (let start = 0; start < rows.length; start += 40) {
      const values = rows
        .slice(start, start + 40)
        .map((row) => `(${columns.map((column) => literal(row[column])).join(",")})`);
      lines.push(`INSERT INTO ${table} (${names}) VALUES ${values.join(",\n")};`);
    }
  };
  const owned = (id, daysAgo, values) => ({
    id,
    seller_id: benchSeller,
    created_at: at(daysAgo),
    updated_at: at(daysAgo),
    ...values,
  });
  const range = (length, make) => Array.from({ length }, (_, index) => make(index));

  add("sellers", [
    { id: benchSeller, name: "Bench Store", created_at: at(900), updated_at: at(900) },
  ]);
  add("users", [
    {
      id: "usr_bench",
      email: "bench@example.test",
      created_at: at(900),
      updated_at: at(900),
    },
  ]);
  add("seller_users", [owned("sus_bench", 900, { user_id: "usr_bench", role: "owner" })]);

  const brands = [benchBrand, "brd_benchworkshop"];
  add(
    "brands",
    brands.map((id, index) =>
      owned(id, 900, { slug: `bench-${index}`, name: ["Bench Studio", "Bench Workshop"][index] }),
    ),
  );
  const connections = [
    ["con_benchpolar", 0, "polar", "active"],
    ["con_benchpaddle", 0, "paddle_classic", "legacy"],
    ["con_benchlemon", 1, "lemonsqueezy", "legacy"],
    ["con_benchedd", 1, "edd", "legacy"],
  ];
  add(
    "connections",
    connections.map(([id, brand, provider, state]) =>
      owned(id, 900, {
        brand_id: brands[brand],
        provider,
        mode: provider === "edd" ? "live" : "sandbox",
        state,
        credentials: provider === "edd" ? "" : "bench fixture",
        webhook_secret: provider === "edd" ? null : "bench fixture",
        external_store_id: provider === "edd" ? "bench-edd" : `bench-${id}`,
      }),
    ),
  );
  lines.push(
    `UPDATE brands SET checkout_connection_id = 'con_benchpolar' WHERE seller_id = '${benchSeller}';`,
  );

  const products = range(14, (i) => `prd_bench${pad(i, 2)}`);
  add(
    "products",
    products.map((id, i) =>
      owned(id, 900 - i, {
        brand_id: brands[i % 2],
        slug: `bench-product-${i}`,
        name: `Bench Product ${i + 1}`,
      }),
    ),
  );
  const plans = products.flatMap((product, i) => [
    { id: `pln_bench${pad(i, 2)}y`, product, name: "Annual", interval: "year" },
    { id: `pln_bench${pad(i, 2)}l`, product, name: "Lifetime", interval: null },
  ]);
  add(
    "plans",
    plans.map(({ id, product, name, interval }) =>
      owned(id, 900, {
        product_id: product,
        name,
        interval,
        activation_limit: 10,
        price_amount: interval ? 4900 : 19900,
        renewal_amount: interval ? 3900 : null,
        currency: "USD",
      }),
    ),
  );
  add(
    "plan_grants",
    plans.map(({ id, product }) =>
      owned(id.replace("pln", "pgr"), 900, { plan_id: id, product_id: product }),
    ),
  );
  add(
    "releases",
    products.flatMap((product, p) =>
      range(15, (r) =>
        owned(`rel_bench${pad(p, 2)}${pad(r, 2)}`, 900 - r * 50, {
          product_id: product,
          version: `1.${r}.0`,
          channel: "stable",
          notes: `Synthetic notes ${r}`,
          released_at: at(900 - r * 50),
        }),
      ),
    ),
  );
  add(
    "release_assets",
    products.flatMap((_, p) =>
      range(15, (r) =>
        owned(`ast_bench${pad(p, 2)}${pad(r, 2)}`, 900 - r * 50, {
          release_id: `rel_bench${pad(p, 2)}${pad(r, 2)}`,
          filename: `bench-${p}.zip`,
          r2_key: `bench/${p}/${r}.zip`,
          sha256: hash(`${p}/${r}`),
          size: 4096,
        }),
      ),
    ),
  );

  const countries = ["US", "DE", "GB", "FR", null];
  add(
    "customers",
    range(customers, (i) =>
      owned(`cus_bench${pad(i)}`, 880 - (i * 870) / customers, {
        email: `bench-buyer-${pad(i)}@example.test`,
        name: i % 4 === 0 ? null : `Bench Buyer ${i}`,
        country: countries[i % countries.length],
      }),
    ),
  );

  // The first customers own several licenses each; ages follow the license index.
  const age = (i) => 870 - (i * 869) / licenses;
  const store = range(licenses, (i) => {
    const plan = plans[(i * 7) % plans.length];
    const brand = Number(plan.id.slice(9, 11)) % 2;
    const connection = connections[brand * 2 + (i % 3 === 0 ? 0 : 1)][0];
    const customer = i < customers ? i : (i - customers) % 60;
    const paidAt = age(i);
    const until = plan.interval ? paidAt - 365 * (i % 5 === 0 ? 1 : 2) : null;
    return { i, id: `lic_bench${pad(i)}`, plan, connection, customer, paidAt, until };
  });
  add(
    "licenses",
    store.map(({ i, id, plan, customer, connection, paidAt, until }) =>
      owned(id, paidAt, {
        key: `BENCH-${pad(i)}-KEY`,
        key_normalized: `BENCH${pad(i)}KEY`,
        product_id: plan.product,
        plan_id: plan.id,
        customer_id: `cus_bench${pad(customer)}`,
        paid_until: until === null ? null : at(until),
        activation_limit: 10,
        disabled_at: i % 40 === 0 ? at(paidAt / 2) : null,
        disabled_reason: i % 40 === 0 ? "refund" : null,
        source: { con_benchedd: "edd", con_benchlemon: "lemonsqueezy" }[connection] ?? "checkout",
        external_order_id: `order-${i}`,
      }),
    ),
  );
  const currency = (i) => (i % 6 === 0 ? "EUR" : "USD");
  const payment = (id, license, kind, daysAgo, imported) => {
    const amount = kind === "new" ? 4900 : 3900;
    return owned(id, daysAgo, {
      customer_id: `cus_bench${pad(license.customer)}`,
      license_id: license.id,
      connection_id: license.connection,
      external_payment_id: `bench-${id}`,
      external_subscription_id: license.plan.interval ? `bench-sub-${license.i}` : null,
      external_order_id: `order-${id}`,
      kind,
      amount,
      currency: currency(license.i),
      tax_amount: 0,
      fee_amount: 300,
      net_amount: license.i % 9 === 0 ? null : amount - 300,
      paid_at: at(daysAgo),
      imported_at: imported ? at(300) : null,
    });
  };
  add("payments", [
    ...store.map((license) =>
      payment(`pay_benchn${pad(license.i)}`, license, "new", license.paidAt, license.paidAt > 300),
    ),
    ...range(extraPayments, (i) => {
      const license = store[(i * 3) % licenses];
      return payment(
        `pay_benchr${pad(i)}`,
        license,
        "renewal",
        Math.max(0.01, license.paidAt - 365 * (1 + (i % 2))),
        false,
      );
    }),
  ]);
  add(
    "license_periods",
    store.map((license) =>
      owned(`per_bench${pad(license.i)}`, license.paidAt, {
        license_id: license.id,
        payment_id: `pay_benchn${pad(license.i)}`,
        starts_at: at(license.paidAt),
        ends_at: license.until === null ? null : at(license.until),
        interval: license.plan.interval,
        interval_count: license.plan.interval ? 1 : null,
      }),
    ),
  );
  add(
    "refunds",
    range(250, (i) => {
      const license = store[i * 20];
      return owned(`ref_bench${pad(i)}`, license.paidAt / 2, {
        payment_id: `pay_benchn${pad(license.i)}`,
        connection_id: license.connection,
        external_refund_id: `bench-refund-${i}`,
        kind: i % 10 === 0 ? "chargeback" : "refund",
        amount: 4900,
        currency: currency(license.i),
        net_amount: 4900,
        refunded_at: at(license.paidAt / 2),
      });
    }),
  );
  add(
    "subscriptions",
    store
      .filter(({ plan }) => plan.interval)
      .map((license) =>
        owned(`sub_bench${pad(license.i)}`, license.paidAt, {
          license_id: license.id,
          connection_id: license.connection,
          external_subscription_id: `bench-sub-${license.i}`,
          status: ["active", "active", "canceled", "past_due", "ended"][license.i % 5],
          amount: 3900,
          currency: currency(license.i),
          current_period_end: at(license.until),
        }),
      ),
  );
  add(
    "activations",
    range(activations, (i) => {
      const license = store[(i * 11) % licenses];
      const seen = license.paidAt * 0.9;
      const kind = ["production", "production", "staging", "local"][i % 4];
      return owned(`act_bench${pad(i)}`, seen, {
        license_id: license.id,
        product_id: license.plan.product,
        instance_id: `bench-instance-${i}`,
        site_url: `https://site-${i}.example.test`,
        site_url_normalized: `site-${i}.example.test`,
        kind,
        first_seen_at: at(seen),
        last_seen_at: at(seen / 3),
        deactivated_at: i % 7 === 0 ? at(seen / 4) : null,
      });
    }),
  );
  add(
    "provider_events",
    range(events, (i) => {
      const daysAgo = (i * 85) / events;
      const status = i % 250 === 3 ? "failed" : "processed";
      return owned(`evt_bench${pad(i)}`, daysAgo, {
        connection_id: connections[i % 3][0],
        external_event_id: `bench-event-${i}`,
        type: ["order.paid", "subscription.updated", "subscription_payment_succeeded"][i % 3],
        status,
        attempts: 1,
        received_at: at(daysAgo),
        processed_at: status === "processed" ? at(daysAgo) : null,
        error: status === "failed" ? "Synthetic price mapping error" : null,
        body: JSON.stringify({ synthetic: true, filler: "x".repeat(1500) }),
      });
    }),
  );
  add(
    "external_refs",
    store.flatMap(({ i, id, connection, paidAt }) =>
      ["license", "order", "customer"].map((kind) =>
        owned(`xrf_bench${kind[0]}${pad(i)}`, paidAt, {
          connection_id: connection,
          kind: `bench-${kind}`,
          external_id: `${kind}-${i}`,
          target_id: id,
        }),
      ),
    ),
  );
  add(
    "emails",
    range(400, (i) =>
      owned(`eml_bench${pad(i)}`, 1 + i / 4, {
        customer_id: `cus_bench${pad(customers - 1 - i)}`,
        brand_id: brands[i % 2],
        template: "license_issued",
        to: `bench-buyer-${pad(customers - 1 - i)}@example.test`,
        status: "sent",
        sent_at: at(1 + i / 4),
        attempts: 1,
      }),
    ),
  );
  add(
    "notifications",
    range(notifications, (i) =>
      owned(`ntf_bench${pad(i)}`, i / 3, {
        user_id: "usr_bench",
        kind: "sale",
        subject_id: `pay_benchn${pad(licenses - 1 - i)}`,
        amount: 4900,
        currency: "USD",
        dedupe_key: `bench-${i}`,
        read_at: i > 5 ? at(i / 3) : null,
        pushed_at: at(i / 3),
      }),
    ),
  );
  const expires = new Date(now + 7 * dayMs).toISOString();
  add("sessions", [
    owned("ses_bench", 0, {
      kind: "user",
      subject_id: "usr_bench",
      hash: hash(benchToken),
      expires_at: expires,
    }),
    ...buyerCodes.map((code, i) =>
      owned(`ses_benchbuyer${i}`, 0, {
        kind: "signin_code",
        subject_id: "cus_bench00000",
        hash: hash(code),
        expires_at: expires,
      }),
    ),
  ]);
  return lines.join("\n");
}
