import { describe, expect, it } from "vitest";
import {
  lemonSqueezyPaymentMoney,
  lemonSqueezyRefundSnapshotMoney,
} from "../src/providers/lemonsqueezy/money";
import { polarPaymentMoney, polarRefundSnapshotMoney } from "../src/providers/polar/money";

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

describe("Polar refund snapshot money", () => {
  it("uses the cumulative pretax and tax fields of a partial refund", () => {
    const snapshot = {
      currency: "eur",
      refunded_amount: 711,
      refunded_tax_amount: 143,
      platform_fee_amount: 250,
      platform_fee_currency: "usd",
    };
    expect(polarRefundSnapshotMoney(snapshot, "inclusive")).toEqual({
      amount: 711,
      taxAmount: 143,
      feeAmount: null,
      netAmount: null,
      currency: "EUR",
      taxBehavior: "inclusive",
    });
  });

  it("preserves a tax-only refund", () => {
    expect(
      polarRefundSnapshotMoney({ currency: "usd", refunded_amount: 0, refunded_tax_amount: 75 }),
    ).toMatchObject({ amount: 0, taxAmount: 75 });
  });

  it("leaves unreported refunded tax unavailable", () => {
    expect(polarRefundSnapshotMoney({ currency: "usd", refunded_amount: 711 })).toMatchObject({
      amount: 711,
      taxAmount: null,
      taxBehavior: null,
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

describe("Lemon Squeezy refund snapshot money", () => {
  const invoice = { currency: "GBP", total: 2400, tax: 400, tax_inclusive: true };

  it("leaves the split of a taxable partial refund unavailable", () => {
    const snapshot = { ...invoice, status: "partial_refund", refunded_amount: 470 };
    expect(lemonSqueezyRefundSnapshotMoney(snapshot)).toEqual({
      amount: null,
      taxAmount: null,
      feeAmount: null,
      netAmount: null,
      currency: "GBP",
      taxBehavior: "inclusive",
    });
  });

  it("uses the exact refund amount for a tax-free partial refund", () => {
    const snapshot = { ...invoice, tax: 0, status: "partial_refund", refunded_amount: 470 };
    expect(lemonSqueezyRefundSnapshotMoney(snapshot)).toMatchObject({
      amount: 470,
      taxAmount: 0,
    });
  });

  it("uses the original split for a confirmed full refund of the charged total", () => {
    const snapshot = { ...invoice, status: "refunded", refunded_amount: 2400 };
    expect(lemonSqueezyRefundSnapshotMoney(snapshot)).toEqual({
      amount: 2000,
      taxAmount: 400,
      feeAmount: null,
      netAmount: null,
      currency: "GBP",
      taxBehavior: "inclusive",
    });
  });

  it.each([
    { status: "refunded", refunded_amount: 2000 },
    { status: "refunded", refunded_amount: undefined },
    { status: "partial_refund", refunded_amount: 2400 },
    { status: "chargeback", refunded_amount: 0 },
  ])("requires evidence for the full refund split (%j)", (refund) => {
    expect(lemonSqueezyRefundSnapshotMoney({ ...invoice, ...refund })).toMatchObject({
      amount: null,
      taxAmount: null,
    });
  });
});
