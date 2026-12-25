import { expect, test } from "vitest";
import type { OverviewChart } from "../src/dashboard/api.ts";
import { revenueBars, seriesOf } from "../src/dashboard/screens/overview/bars.ts";

const none = { amount: 0, count: 0, missing_count: 0 };
const paid = (amount: number, count: number) => ({ amount, count, missing_count: 0 });
const bucket = (date: string, values: Partial<OverviewChart["buckets"][number]>) => ({
  date,
  days: 1,
  new: none,
  renewal: none,
  upgrade: none,
  refunds: none,
  products: [none, none],
  other: none,
  ...values,
});
const product = { logo_url: null, missing_count: 0, new_licenses: 0 };
const chart: OverviewChart = {
  period: "7d",
  ongoing: true,
  from: "2026-11-01T00:00:00.000Z",
  to: "2026-11-03T12:00:00.000Z",
  previous_from: "2026-10-29T00:00:00.000Z",
  previous_to: "2026-10-31T12:00:00.000Z",
  bucket: "day",
  currencies: ["USD"],
  currency: "USD",
  amount: 8100,
  previous_amount: 0,
  missing_count: 0,
  known_count: 5,
  previous_missing_count: 0,
  products: [
    { ...product, id: "prd_a", name: "Pro", amount: 9000, count: 3 },
    { ...product, id: "prd_b", name: "Pro", amount: 0, count: 1 },
  ],
  other: { ...none, products: 0, new_licenses: 0 },
  buckets: [
    bucket("2026-11-01", {
      new: paid(9000, 4),
      refunds: paid(-900, 1),
      products: [paid(9000, 3), paid(0, 1)],
    }),
    bucket("2026-11-02", {}),
    bucket("2026-11-03", { new: paid(0, 1), products: [none, paid(0, 1)] }),
  ],
};

test("says the payments and amount of every kind, their total, and which days had none", () => {
  const { read } = revenueBars(chart, seriesOf(chart, "kind"));
  expect(read(0)).toMatchObject({
    title: "Sun 1 Nov",
    rows: [
      { name: "New", value: "4 payments · $90.00" },
      { name: "Refunds", value: "1 refund · −$9.00" },
      { name: "Total", value: "$81.00" },
    ],
  });
  expect(read(1).rows).toEqual([{ name: "No payments", value: "" }]);
  expect(read(2)).toMatchObject({
    title: "Tue 3 Nov · today so far",
    rows: [{ name: "New", value: "1 payment · $0.00" }],
  });
});

test("keeps two products of one name apart in the bars and by name in the reading", () => {
  const series = seriesOf(chart, "product");
  const bars = revenueBars(chart, series);
  expect(new Set(bars.legend?.map(({ name }) => name)).size).toBe(series.length);
  expect(bars.read(0).rows.map(({ name }) => name)).toEqual(["Pro", "Pro", "Refunds", "Total"]);
});

test("calls the last day today only while the period includes it", () => {
  const past = revenueBars({ ...chart, period: null, ongoing: false }, seriesOf(chart, "kind"));
  expect(past.read(2).title).toBe("Tue 3 Nov");
});
