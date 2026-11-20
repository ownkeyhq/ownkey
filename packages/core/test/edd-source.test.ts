import { describe, expect, it } from "vitest";
import { parseEddExport } from "../src/providers/edd/source";
import fixture from "./fixtures/edd/source-v1.json";

function parse(input: unknown) {
  return parseEddExport(JSON.stringify(input));
}

describe("EDD source export v1", () => {
  it("preserves the PHP export, including source identifiers, timestamps and amounts", () => {
    const exported = parse(fixture);
    expect(exported).toEqual(fixture);
    expect(
      exported.licenses.map(({ id, license_key, expiration, activation_limit }) => [
        id,
        license_key,
        expiration,
        activation_limit,
      ]),
    ).toEqual([
      ["10", "aBcDeF0123456789abcdef0123456789", "1743839999", "7"],
      ["11", "00000000000000000000000000000011", "0", "7"],
      ["12", "00000000000000000000000000000012", null, "0"],
      ["9007199254740993", "00000000000000000000000000000013", "0", "0"],
    ]);
    expect(
      exported.license_meta
        .filter(({ meta_key }) => meta_key === "custom-note")
        .map(({ meta_value }) => meta_value),
    ).toEqual(["Café", 'a:1:{i:0;s:6:"bundle";}', null]);
    expect(
      exported.orders.map(({ id, status, subtotal, date_completed }) => [
        id,
        status,
        subtotal,
        date_completed,
      ]),
    ).toEqual([
      ["301", "complete", "21.111111111", "2022-04-04 15:00:01"],
      ["302", "complete", "40.000000000", "2023-04-04 15:00:03"],
      ["303", "edd_subscription", "30.000000000", "2024-04-04 15:00:02"],
    ]);
    expect(exported.activations.map(({ site_name, activated }) => [site_name, activated])).toEqual([
      ["https://customer.example.test/multisite/Subsite/", "1"],
      ["localhost:8080/test", "0"],
    ]);
    expect(exported.subscriptions).toMatchObject([
      {
        profile_id: "paddle-subscription-fixture",
        recurring_amount: "35.250000000",
        currency: null,
      },
    ]);
  });

  it("distinguishes an absent subscription table from a table with no matching subscriptions", () => {
    expect(parse({ ...fixture, subscriptions: null }).subscriptions).toBeNull();
    expect(parse({ ...fixture, subscriptions: [] }).subscriptions).toEqual([]);
  });

  it("accepts a complete empty export", () => {
    const empty = {
      ...fixture,
      licenses: [],
      license_meta: [],
      activations: [],
      customers: [],
      orders: [],
      order_items: [],
      order_meta: [],
      order_item_meta: [],
      transactions: [],
      subscriptions: null,
    };
    expect(parse(empty)).toEqual(empty);
  });

  it.each(["", "{", JSON.stringify(fixture).slice(0, -1)])(
    "rejects blank or truncated JSON",
    (input) => {
      expect(() => parseEddExport(input)).toThrow(/^Invalid EDD export JSON$/);
    },
  );

  it("rejects an unsupported version and an incomplete snapshot", () => {
    const incomplete: Partial<typeof fixture> = { ...fixture };
    delete incomplete.orders;
    expect(() => parse({ ...fixture, version: 2 })).toThrow(/^Invalid EDD export at version$/);
    expect(() => parse(incomplete)).toThrow(/^Invalid EDD export at orders$/);
  });

  it.each([
    ["license_key", "bad-secret-value"],
    ["id", Number("9007199254740993")],
    ["expiration", "lifetime"],
  ])("rejects an invalid %s without echoing the value", (field, value) => {
    const first = fixture.licenses[0];
    expect(() => parse({ ...fixture, licenses: [{ ...first, [field]: value }] })).toThrow(
      new RegExp(`^Invalid EDD export at licenses\\.0\\.${field}$`),
    );
  });

  it("rejects numeric money and an unexpected locked price", () => {
    const first = fixture.orders[0];
    expect(() => parse({ ...fixture, orders: [{ ...first, total: 21 }] })).toThrow(
      /^Invalid EDD export at orders\.0\.total$/,
    );
    expect(() =>
      parse({
        ...fixture,
        subscriptions: [{ ...fixture.subscriptions[0], locked_renewal_amount: "35.25" }],
      }),
    ).toThrow(/^Invalid EDD export at subscriptions\.0$/);
  });

  it("rejects duplicated source IDs and detached child rows", () => {
    expect(() =>
      parse({ ...fixture, licenses: [...fixture.licenses, fixture.licenses[0]] }),
    ).toThrow(/^Invalid EDD export at licenses\.4\.id$/);
    expect(() => parse({ ...fixture, licenses: [], license_meta: [] })).toThrow(
      /^Invalid EDD export at activations\.0\.license_id$/,
    );
  });

  it("retains source evidence when a customer record is missing", () => {
    const exported = parse(fixture);
    expect(exported.licenses.find(({ id }) => id === "12")?.customer_id).toBe("999");
    expect(exported.customers.map(({ id }) => id)).toEqual(["9", "10"]);
  });
});
