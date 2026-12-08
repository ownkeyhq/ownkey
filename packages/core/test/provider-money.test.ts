import { describe, expect, it } from "vitest";
import { lemonSqueezyPaymentMoney } from "../src/providers/lemonsqueezy/money";
import { polarPaymentMoney } from "../src/providers/polar/money";

describe("Polar payment money", () => {
  const order = {
    currency: "usd",
    net_amount: 4100,
    tax_amount: 820,
    platform_fee_amount: 260,
    platform_fee_currency: "USD",
    applied_balance_amount: 0,
  };

  it("uses the pretax order amount when tax is added at checkout", () => {
    expect(polarPaymentMoney(order, "exclusive")).toEqual({
      amount: 4100,
      taxAmount: 820,
      feeAmount: 260,
      netAmount: 3840,
      currency: "USD",
      taxBehavior: "exclusive",
    });
  });

  it("leaves the tax already removed by Polar out of an inclusive order", () => {
    const inclusive = { ...order, net_amount: 3417, tax_amount: 683, total_amount: 4100 };
    expect(polarPaymentMoney(inclusive, "inclusive")).toEqual({
      amount: 3417,
      taxAmount: 683,
      feeAmount: 260,
      netAmount: 3157,
      currency: "USD",
      taxBehavior: "inclusive",
    });
  });

  it.each([undefined, "location", "location_based"])(
    "leaves the effective tax behavior unavailable for %s",
    (behavior) => {
      expect(polarPaymentMoney(order, behavior).taxBehavior).toBeNull();
    },
  );

  it.each(["gbp", null])("leaves fee and net unavailable with fee currency %s", (feeCurrency) => {
    expect(polarPaymentMoney({ ...order, platform_fee_currency: feeCurrency })).toEqual({
      amount: 4100,
      taxAmount: 820,
      feeAmount: null,
      netAmount: null,
      currency: "USD",
      taxBehavior: null,
    });
  });

  it.each([undefined, -350, 350])(
    "requires a known zero balance adjustment for net (%s)",
    (balance) => {
      const money = polarPaymentMoney({ ...order, applied_balance_amount: balance });
      expect(money.feeAmount).toBe(260);
      expect(money.netAmount).toBeNull();
    },
  );

  it("preserves an explicit zero fee and tax", () => {
    expect(polarPaymentMoney({ ...order, platform_fee_amount: 0, tax_amount: 0 })).toEqual({
      amount: 4100,
      taxAmount: 0,
      feeAmount: 0,
      netAmount: 4100,
      currency: "USD",
      taxBehavior: null,
    });
  });

  it("preserves a negative net when the fee exceeds the pretax amount", () => {
    expect(polarPaymentMoney({ ...order, net_amount: 100 }).netAmount).toBe(-160);
  });

  it("leaves invalid or omitted amounts unavailable without discarding an intact pretax amount", () => {
    expect(
      polarPaymentMoney({ ...order, tax_amount: 1.5, platform_fee_amount: undefined }),
    ).toEqual({
      amount: 4100,
      taxAmount: null,
      feeAmount: null,
      netAmount: null,
      currency: "USD",
      taxBehavior: null,
    });
    expect(
      polarPaymentMoney({ ...order, net_amount: Number.MAX_SAFE_INTEGER + 1 }).amount,
    ).toBeNull();
  });

  it("does not assign monetary values to a missing transaction currency", () => {
    expect(polarPaymentMoney({ ...order, currency: undefined }, "exclusive")).toEqual({
      amount: null,
      taxAmount: null,
      feeAmount: null,
      netAmount: null,
      currency: null,
      taxBehavior: "exclusive",
    });
  });
});

describe("Lemon Squeezy order and invoice money", () => {
  const order = {
    currency: "EUR",
    subtotal: 4600,
    discount_total: 500,
    setup_fee: 200,
    total: 4920,
    tax: 820,
    tax_inclusive: false,
    total_usd: 5350,
    tax_usd: 890,
    currency_rate: "1.0874",
  };

  it.each([
    { ...order, tax_inclusive: false, behavior: "exclusive", amount: 4100 },
    { ...order, total: 4100, tax: 683, tax_inclusive: true, behavior: "inclusive", amount: 3417 },
  ])("uses transaction-currency amounts for $behavior pricing", (sale) => {
    expect(lemonSqueezyPaymentMoney(sale)).toEqual({
      amount: sale.amount,
      taxAmount: sale.tax,
      feeAmount: null,
      netAmount: null,
      currency: "EUR",
      taxBehavior: sale.behavior,
    });
  });

  it("does not substitute USD totals or treat omitted tax as zero", () => {
    expect(lemonSqueezyPaymentMoney({ ...order, total: undefined }).amount).toBeNull();
    expect(lemonSqueezyPaymentMoney({ ...order, tax: undefined, tax_inclusive: "false" })).toEqual({
      amount: null,
      taxAmount: null,
      feeAmount: null,
      netAmount: null,
      currency: "EUR",
      taxBehavior: null,
    });
  });
});
