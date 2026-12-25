import { expect, test } from "vitest";
import type { OverviewChart } from "../src/dashboard/api.ts";
import { revenueBars, revenueLine, seriesOf } from "../src/dashboard/screens/overview/bars.ts";

/** Intl puts thin spaces around the dash of a range. */
const plain = (text: string | undefined) => text?.replaceAll("\u2009", " ");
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
  previous: null,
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

test("draws revenue after refunds over the period before, and names both in the reading", () => {
  const compared = {
    ...chart,
    previous_amount: 5000,
    buckets: chart.buckets.map((point, index) => ({
      ...point,
      // The last day has no earlier one, as 31 December has none in November.
      previous:
        index === 2 ? null : { from: "2026-10-29", to: "2026-10-30", amount: index ? 5000 : 0 },
    })),
  };
  const line = revenueLine(compared, "blue");
  expect(line.legend?.map(({ name }) => plain(name))).toEqual([
    "1 – 3 Nov 2026",
    "29 – 31 Oct 2026",
  ]);
  const reading = line.read(0);
  expect(reading.title).toBe("Sun 1 Nov");
  expect(reading.rows.map(({ name, value }) => [plain(name), value])).toEqual([
    ["Revenue", "$81.00"],
    ["29 – 30 Oct 2026", "$0.00"],
  ]);
  expect(line.read(2).rows).toHaveLength(1);
  expect(revenueLine(chart, "blue").legend).toHaveLength(1);
});

test("draws a single day beside the day it compares with", () => {
  const day = {
    ...chart,
    from: "2026-11-03T00:00:00.000Z",
    previous_from: "2026-11-02T00:00:00.000Z",
    previous_to: "2026-11-02T12:00:00.000Z",
    previous_amount: 5000,
    buckets: [
      bucket("2026-11-03", {
        new: paid(9000, 1),
        previous: { from: "2026-11-02", to: "2026-11-02", amount: 5000 },
      }),
    ],
  };
  const { count, read } = revenueLine(day, "blue");
  expect(count).toBe(2);
  expect([0, 1].map((index) => [read(index).title, read(index).rows[0]?.value])).toEqual([
    ["Mon 2 Nov", "$50.00"],
    ["Tue 3 Nov · today so far", "$90.00"],
  ]);
  expect(
    revenueLine({ ...day, previous_amount: 0, buckets: [bucket("2026-11-03", {})] }, "blue").count,
  ).toBe(1);
});

test("calls a month by its name only when the period covers all of it", () => {
  const points = [
    { ...bucket("2026-09-15", {}), days: 16 },
    {
      ...bucket("2026-10-01", {
        previous: { from: "2025-10-01", to: "2025-10-31", amount: 100 },
      }),
      days: 31,
    },
    { ...bucket("2026-11-01", {}), days: 3 },
  ];
  const { read } = revenueLine({ ...chart, bucket: "month", buckets: points }, "blue");
  expect(read(1).rows[1]?.name).toBe("Oct 2025");
  expect([0, 1, 2].map((index) => plain(read(index).title))).toEqual([
    "15 – 30 Sept 2026",
    "Oct 2026",
    "1 – 3 Nov 2026 · so far",
  ]);
});
