import { expect, test } from "vitest";
import { displayPayment, formatRevenue } from "../src/dashboard/screens/payments/net.ts";
import { formatMinor, parseMinor } from "../src/dashboard/screens/products/money.ts";

test.each([
  { currency: "USD", input: " 49.5 ", minor: 4950, displayed: "49.50" },
  { currency: "JPY", input: "4900", minor: 4900, displayed: "4900" },
  { currency: "KWD", input: "0.007", minor: 7, displayed: "0.007" },
])("converts $currency input using the currency's precision", (example) => {
  expect(parseMinor(example.input, example.currency)).toBe(example.minor);
  expect(formatMinor(example.minor, example.currency)).toBe(example.displayed);
});

test("keeps the sign and leading zero when formatting a negative minor amount", () => {
  expect(formatMinor(-7, "USD")).toBe("-0.07");
});

test.each([
  { input: "100.1", currency: "JPY" },
  { input: "0.001", currency: "USD" },
  { input: "49", currency: "ZZZ" },
  { input: "90071992547409.92", currency: "USD" },
])("rejects unrepresentable input $input $currency", ({ input, currency }) => {
  expect(parseMinor(input, currency)).toBeNull();
});

test.each([
  { amount: 0, known: 0, missing: 3, expected: "Not reported" },
  { amount: 0, known: 1, missing: 1, expected: "$0.00" },
  { amount: 3700, known: 1, missing: 2, expected: "$37.00" },
])(
  "formats confirmed proceeds for $known known and $missing missing amounts",
  ({ amount, known, missing, expected }) => {
    expect(formatRevenue(amount, "USD", known, missing)).toBe(expected);
  },
);

test.each([
  { net_amount: null, value: "$39.00", label: "Sale amount" },
  { net_amount: 0, value: "$0.00", label: "Net proceeds" },
  { net_amount: 2570, value: "$25.70", label: "Net proceeds" },
])("labels recorded payment amounts with their actual basis", ({ net_amount, value, label }) => {
  expect(displayPayment({ amount: 3900, currency: "USD", net_amount })).toEqual({ value, label });
});
