import { describe, expect, it } from "vitest";
import { planEddImport } from "../src/providers/edd/plan";
import { parseEddExport } from "../src/providers/edd/source";
import fixture from "./fixtures/edd/source-v1.json";

const mapping = {
  customers: [
    { sourceCustomerId: "9", customerId: "cus_buyer" },
    { sourceCustomerId: "10", customerId: "cus_subscriber" },
  ],
  products: [
    { downloadId: "41", priceId: "0", productId: "prd_sample", planId: "pln_first" },
    { downloadId: "41", priceId: "1", productId: "prd_sample", planId: "pln_second" },
    { downloadId: "42", priceId: null, productId: "prd_child", planId: "pln_child" },
  ],
  licenseDates: { timeZone: "Europe/Berlin", expiration: "wordpress-local" },
} as const;

function plan(input: unknown = fixture, options: Parameters<typeof planEddImport>[1] = mapping) {
  return planEddImport(parseEddExport(JSON.stringify(input)), options);
}

describe("EDD snapshot plan", () => {
  it("preserves original keys and one detached period for each resolved expiration", () => {
    const result = plan();
    expect(
      result.licenses.map(
        ({ source, key, keyNormalized, productId, planId, createdAt, period, activationLimit }) => [
          source.id,
          key,
          keyNormalized,
          productId,
          planId,
          createdAt,
          period,
          activationLimit,
        ],
      ),
    ).toEqual([
      [
        "10",
        "aBcDeF0123456789abcdef0123456789",
        "ABCDEF0123456789ABCDEF0123456789",
        "prd_sample",
        "pln_first",
        "2022-04-04T16:00:00.000Z",
        { endsAt: "2025-04-05T05:59:59.000Z", paymentId: null },
        { maximum: 7 },
      ],
      [
        "11",
        "00000000000000000000000000000011",
        "00000000000000000000000000000011",
        "prd_child",
        "pln_child",
        "2022-04-04T16:00:00.000Z",
        { endsAt: null, paymentId: null },
        { maximum: 7 },
      ],
      [
        "12",
        "00000000000000000000000000000012",
        "00000000000000000000000000000012",
        null,
        null,
        "2022-04-04T16:00:00.000Z",
        null,
        { maximum: null },
      ],
      [
        "9007199254740993",
        "00000000000000000000000000000013",
        "00000000000000000000000000000013",
        "prd_sample",
        "pln_second",
        "2022-04-04T16:00:00.000Z",
        { endsAt: null, paymentId: null },
        { maximum: null },
      ],
    ]);
  });

  it("rule-18 builds one payment per order regardless of input row order or number of linked licenses", () => {
    const shuffled = {
      ...fixture,
      licenses: fixture.licenses.toReversed(),
      license_meta: fixture.license_meta.toReversed(),
      activations: fixture.activations.toReversed(),
      customers: fixture.customers.toReversed(),
      orders: fixture.orders.toReversed(),
      order_items: fixture.order_items.toReversed(),
      order_meta: fixture.order_meta.toReversed(),
      order_item_meta: fixture.order_item_meta.toReversed(),
      transactions: fixture.transactions.toReversed(),
      subscriptions: fixture.subscriptions.toReversed(),
    };
    const result = plan();
    expect(plan(shuffled)).toEqual(result);
    expect(
      result.orders.map(({ source, payment, licenseLinks }) => [source.id, payment, licenseLinks]),
    ).toEqual([
      [
        "301",
        null,
        [
          { licenseId: "10", via: ["purchase"] },
          { licenseId: "11", via: ["purchase"] },
          { licenseId: "9007199254740993", via: ["purchase"] },
        ],
      ],
      [
        "302",
        { amount: 4000, currency: "EUR", paidAt: "2023-04-04T15:00:03.000Z", kind: "upgrade" },
        [{ licenseId: "10", via: ["license_history"] }],
      ],
      [
        "303",
        { amount: 3000, currency: "USD", paidAt: "2024-04-04T15:00:02.000Z", kind: "renewal" },
        [{ licenseId: "10", via: ["order_item"] }],
      ],
    ]);
    expect(result.issues).toContainEqual({
      entity: "order",
      id: "301",
      code: "multiple_order_licenses",
      relatedIds: ["10", "11", "9007199254740993"],
    });

    const exact = plan({
      ...fixture,
      orders: fixture.orders.map((row) => (row.id === "301" ? { ...row, tax: "1" } : row)),
    });
    expect(exact.orders[0]?.payment).toEqual({
      amount: 2000,
      currency: "USD",
      paidAt: "2022-04-04T15:00:01.000Z",
      kind: "new",
    });
    expect(exact.orders.filter((row) => row.source.id === "301")).toHaveLength(1);
  });

  it("plans normalized site paths, keeps inactive rows, and flags active collisions and malformed URLs", () => {
    const result = plan({
      ...fixture,
      activations: [
        ...fixture.activations,
        {
          id: "3",
          license_id: "10",
          site_name: "https://www.CUSTOMER.example.test/multisite/Subsite",
          activated: "1",
          is_local: "0",
        },
        {
          id: "4",
          license_id: "10",
          site_name: "https:///customer.example.test",
          activated: "1",
          is_local: "0",
        },
        {
          id: "5",
          license_id: "10",
          site_name: "https://customer.example.com",
          activated: "1",
          is_local: "1",
        },
      ],
    });
    expect(
      result.activations.map(({ instanceId, site, active }) => [
        instanceId,
        site?.normalized,
        site?.kind,
        active,
      ]),
    ).toEqual([
      ["edd-1", "customer.example.test/multisite/Subsite", "local", true],
      ["edd-2", "localhost:8080/test", "local", false],
      ["edd-3", "customer.example.test/multisite/Subsite", "local", true],
      ["edd-4", undefined, undefined, true],
      ["edd-5", "customer.example.com", "production", true],
    ]);
    expect(result.issues.filter(({ entity }) => entity === "activation")).toEqual([
      { entity: "activation", id: "1", code: "duplicate_active_site", relatedIds: ["1", "3"] },
      { entity: "activation", id: "4", code: "invalid_site_url", relatedIds: [] },
    ]);
  });

  it("uses explicit exact mappings and reports missing, duplicate and conflicting references", () => {
    const result = plan(
      {
        ...fixture,
        source: { ...fixture.source, home: "https://arbitrary.example.test" },
        customers: [
          ...fixture.customers,
          { id: "11", email: " BUYER@example.test ", name: "Duplicate", user_id: "0" },
        ],
        licenses: fixture.licenses.map((row) =>
          row.id === "11"
            ? { ...row, license_key: "ABCDEF0123456789ABCDEF0123456789", payment_id: "404" }
            : row,
        ),
        license_meta: [
          ...fixture.license_meta,
          { id: "7", license_id: "10", meta_key: "_edd_sl_payment_id", meta_value: "302" },
        ],
      },
      {
        ...mapping,
        customers: [...mapping.customers, { sourceCustomerId: "9", customerId: "cus_other" }],
        products: [
          ...mapping.products,
          { downloadId: "41", priceId: "0", productId: "prd_other", planId: "pln_other" },
        ],
      },
    );
    expect(result.sourceLabel).toBe("https://arbitrary.example.test");
    expect(result.licenses[0]).toMatchObject({ customerId: null, productId: null, planId: null });
    expect(result.issues.map(({ entity, id, code }) => [entity, id, code])).toEqual(
      expect.arrayContaining([
        ["customer", "9", "duplicate_email"],
        ["customer", "9", "ambiguous_customer_mapping"],
        ["license", "10", "duplicate_order_reference"],
        ["license", "10", "duplicate_key"],
        ["license", "10", "ambiguous_product_mapping"],
        ["license", "11", "missing_source_order"],
        ["license", "12", "missing_source_customer"],
        ["license", "12", "missing_product_mapping"],
        ["license", "12", "missing_customer_mapping"],
      ]),
    );
  });

  it("keeps a parent order as a candidate rather than assigning its licenses to a child payment", () => {
    const result = plan({
      ...fixture,
      order_item_meta: fixture.order_item_meta.filter(
        (row) => row.meta_key !== "_option_license_id",
      ),
      transactions: fixture.transactions.map((row) => ({
        ...row,
        transaction_id: "reused-fixture",
      })),
    });
    expect(result.orders[2]).toMatchObject({
      relatedOrders: ["301"],
      licenseLinks: [],
      candidateLicenseIds: ["10", "11", "9007199254740993"],
      payment: { amount: 3000, kind: "renewal" },
    });
    expect(result.issues).toContainEqual({
      entity: "order",
      id: "301",
      code: "reused_transaction_id",
      relatedIds: ["301", "303"],
    });
  });

  it("does not produce a payment for contradictory renewal and upgrade evidence or non-sale rows", () => {
    const result = plan({
      ...fixture,
      orders: fixture.orders.map((row) => {
        if (row.id === "301")
          return { ...row, type: "refund", parent: "302", total: "-20", tax: "0" };
        return row.id === "302" ? { ...row, mode: "test" } : row;
      }),
      order_item_meta: [
        ...fixture.order_item_meta,
        { id: "603", order_item_id: "402", meta_key: "_option_is_upgrade", meta_value: "1" },
      ],
    });
    expect(result.orders.map(({ payment }) => payment)).toEqual([null, null, null]);
    expect(result.issues).toContainEqual({
      entity: "order",
      id: "303",
      code: "unresolved_payment_kind",
      relatedIds: ["402"],
    });
  });

  it.each([
    ["JPY", "125.000000000", "5", 120],
    ["KWD", "1.234000000", "0.002", 1232],
    ["HUF", "20", "0", 2000],
    ["USD", "1.001", "0.001", 100],
    ["USD", "1.001", "0", null],
    ["USD", "90071992547409.92", "0", null],
    ["USD", "1", "2", null],
    ["XYZ", "12", "0", null],
    ["uſd", "12", "0", null],
  ])("converts %s %s before tax %s only when exact", (currency, total, tax, amount) => {
    const result = plan({
      ...fixture,
      orders: fixture.orders.map((row) =>
        row.id === "302" ? { ...row, currency, total, tax } : row,
      ),
    });
    expect(result.orders[1]?.payment?.amount ?? null).toBe(amount);
    expect(
      result.issues.some(({ id, code }) => id === "302" && code === "unresolved_payment_amount"),
    ).toBe(amount === null);
  });

  it.each([
    "2024-02-30 15:00:02",
    "0000-00-00 00:00:00",
    "2024-04-04 24:00:00",
    "2024-04-04 14:59:59",
    null,
  ])(
    "reports order completion %s without substituting the creation or transaction date",
    (date_completed) => {
      const result = plan({
        ...fixture,
        orders: fixture.orders.map((row) => (row.id === "303" ? { ...row, date_completed } : row)),
      });
      expect(result.orders[2]?.payment).toBeNull();
      expect(result.issues).toContainEqual({
        entity: "order",
        id: "303",
        code: "unresolved_payment_date",
        relatedIds: [],
      });
    },
  );

  it.each(["2024-03-31 02:30:00", "2024-10-27 02:30:00"])(
    "reports a nonexistent or repeated local wall time %s",
    (date_created) => {
      const expiration = String(Date.parse(`${date_created.replace(" ", "T")}Z`) / 1000);
      const result = plan({
        ...fixture,
        licenses: fixture.licenses.map((row) =>
          row.id === "10" ? { ...row, date_created, expiration } : row,
        ),
      });
      expect(result.licenses[0]).toMatchObject({ createdAt: null, period: null });
      expect(result.issues).toEqual(
        expect.arrayContaining([
          { entity: "license", id: "10", code: "unresolved_creation_date", relatedIds: [] },
          { entity: "license", id: "10", code: "unresolved_expiration", relatedIds: [] },
        ]),
      );
    },
  );

  it("requires date provenance and uses explicit fixed offsets or verified epoch seconds", () => {
    expect(plan(fixture, {}).licenses[0]).toMatchObject({ createdAt: null, period: null });
    expect(
      plan(fixture, { licenseDates: { timeZone: "+05:45", expiration: "unix" } }).licenses[0],
    ).toMatchObject({
      createdAt: "2022-04-04T12:15:00.000Z",
      period: { endsAt: "2025-04-05T07:59:59.000Z", paymentId: null },
    });
    expect(
      plan(fixture, { licenseDates: { timeZone: "Invalid/Zone", expiration: "wordpress-local" } })
        .licenses[0],
    ).toMatchObject({
      createdAt: null,
      period: null,
    });
  });

  it.each(["paddle", "owp_edd_paddle"])("requires verified renewal prices for %s", (gateway) => {
    const orders = fixture.orders.map((row) => ({ ...row, gateway }));
    const result = plan({
      ...fixture,
      orders,
      subscriptions: fixture.subscriptions.map((row) => ({
        ...row,
        gateway,
        customer_id: "9",
        currency: "USD",
      })),
    });
    expect(result.subscriptions).toMatchObject([
      {
        licenseId: "10",
        candidateLicenseIds: ["10"],
        source: {
          profile_id: "paddle-subscription-fixture",
          recurring_amount: "35.250000000",
          currency: "USD",
        },
      },
    ]);
    expect(result.billingIssues).toContainEqual({
      entity: "subscription",
      id: "801",
      code: "missing_verified_paddle_classic_price",
      relatedIds: [],
    });
    expect(plan().subscriptions?.[0]).toMatchObject({ licenseId: null });
    const without = plan({ ...fixture, orders, subscriptions: null });
    expect(without.subscriptions).toBeNull();
    expect(without.billingIssues).toContainEqual({
      entity: "order",
      id: "303",
      code: "missing_verified_paddle_classic_price",
      relatedIds: [],
    });
    expect(without.billingIssues.filter(({ entity }) => entity === "license")).toEqual([
      { entity: "license", id: "10", code: "unverified_renewal_billing", relatedIds: [] },
      { entity: "license", id: "12", code: "unverified_renewal_billing", relatedIds: [] },
    ]);
    expect(without.issues.map(({ code }) => code)).not.toContain(
      "missing_verified_paddle_classic_price",
    );
  });

  it("reports a Classic subscription profile repeated under a different gateway alias", () => {
    const profile = fixture.subscriptions[0]!;
    const result = plan({
      ...fixture,
      subscriptions: [profile, { ...profile, id: "802", gateway: "owp_edd_paddle" }],
    });
    expect(result.issues).toContainEqual({
      entity: "subscription",
      id: "801",
      code: "duplicate_subscription_profile",
      relatedIds: ["801", "802"],
    });
  });
});
