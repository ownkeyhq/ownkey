import { barChart, lineChart } from "@reuse-sh/charts";
import { formatMoney, fractionDigits } from "../../../shared/format.ts";
import type { OverviewChart } from "../../api.ts";
import { count } from "../../kit/index.ts";
import { dayOf, formatDates, formatShortDate } from "../../kit/period.ts";

export type Breakdown = "total" | "kind" | "product";
type Bucket = OverviewChart["buckets"][number];
type Series = {
  key: string;
  name: string;
  color: string;
  pick: (bucket: Bucket) => Bucket["new"] | undefined;
  logo?: { name: string; logo_url: string | null };
  amount: number;
  count: number;
  newLicenses?: number;
};

const tipDate = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const monthName = new Intl.DateTimeFormat("en-GB", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
const currentTick = { day: "Today", week: "This week", month: "This month" };
const productColors = [1, 2, 3, 4, 5].map((slot) => `var(--series-${slot})`);

export function showMoney(amount: number, currency: string) {
  return formatMoney(amount, currency).replace("-", "−");
}

export function seriesOf(chart: OverviewChart, breakdown: Breakdown): Series[] {
  const kind = (key: string, name: string, pick: (bucket: Bucket) => Bucket["new"]) => ({
    key,
    name,
    color: `var(--series-${key})`,
    pick,
    amount: chart.buckets.reduce((sum, bucket) => sum + pick(bucket).amount, 0),
    count: chart.buckets.reduce((sum, bucket) => sum + pick(bucket).count, 0),
  });
  const refunds = kind("refund", "Refunds", (bucket) => bucket.refunds);
  if (breakdown !== "product") {
    return [
      kind("new", "New", (bucket) => bucket.new),
      kind("renewal", "Renewals", (bucket) => bucket.renewal),
      kind("upgrade", "Upgrades", (bucket) => bucket.upgrade),
      refunds,
    ];
  }
  const products: Series[] = chart.products.map((product, index) => ({
    key: `product${index}`,
    name: product.name,
    color: productColors[index] ?? "var(--series-other)",
    pick: (bucket) => bucket.products[index],
    logo: product,
    amount: product.amount,
    count: product.count,
    newLicenses: product.new_licenses,
  }));
  if (chart.other.amount !== 0 || chart.other.count !== 0) {
    products.push({
      key: "other",
      name: chart.other.products ? `Other (${count(chart.other.products, "product")})` : "Other",
      color: "var(--series-other)",
      pick: (bucket) => bucket.other,
      amount: chart.other.amount,
      count: chart.other.count,
      newLicenses: chart.other.new_licenses,
    });
  }
  return [...products, refunds];
}

/** Names a week or a month by its days. A month the period cuts short is not called by its name. */
function daysName(from: string, to: string) {
  const whole = from.endsWith("-01") && dayOf(Date.parse(to), 1).endsWith("-01");
  return whole && from.slice(0, 7) === to.slice(0, 7)
    ? monthName.format(new Date(from))
    : formatDates(from, to);
}

function pointNames(chart: OverviewChart) {
  const current = chart.ongoing ? chart.buckets.length - 1 : undefined;
  return chart.buckets.map(({ date, days }, index) => {
    const start = new Date(date);
    const name =
      chart.bucket === "day"
        ? tipDate.format(start)
        : daysName(date, dayOf(start.getTime(), days - 1));
    const tick = chart.bucket === "month" ? monthName.format(start) : formatShortDate(date);
    if (index !== current) return { label: name, tick };
    return {
      label: `${name} · ${chart.bucket === "day" ? "today so far" : "so far"}`,
      tick: currentTick[chart.bucket],
    };
  });
}

/**
 * Revenue after refunds as one line, over the dashed line of the period before. One day makes no
 * line, so it stands as a bar beside the day it compares with.
 */
export function revenueLine(chart: OverviewChart, color: string) {
  const currency = chart.currency ?? "USD";
  const unit = 10 ** fractionDigits(currency);
  const names = pointNames(chart);
  const totals = chart.buckets.map(
    (bucket) =>
      bucket.new.amount + bucket.renewal.amount + bucket.upgrade.amount + bucket.refunds.amount,
  );
  const compared =
    chart.previous_amount !== 0 || chart.buckets.some(({ previous }) => previous?.amount);
  const active = chart.known_count + chart.missing_count > 0;
  const quiet = "var(--re-chart-quiet)";
  const empty = "No payments or refunds in this period.";
  if (chart.buckets.length === 1) {
    const before = compared ? chart.buckets[0]?.previous : undefined;
    const days = [
      ...(before
        ? [
            {
              label: tipDate.format(new Date(before.from)),
              tick: formatShortDate(before.from),
              amount: before.amount,
            },
          ]
        : []),
      ...names.map((name) => ({ ...name, amount: totals[0] ?? 0 })),
    ];
    return {
      ...barChart({
        label: `Revenue in ${currency}`,
        labels: days.map(({ label }) => label),
        ticks: days.map(({ tick }) => tick),
        series:
          active || compared
            ? [{ name: "Revenue", color, values: days.map(({ amount }) => amount / unit) }]
            : [],
        empty,
      }),
      read: (index: number) => ({
        title: days[index]?.label ?? "",
        rows: [{ name: "Revenue", color, value: showMoney(days[index]?.amount ?? 0, currency) }],
      }),
    };
  }
  return {
    ...lineChart({
      label: `Revenue in ${currency}`,
      labels: names.map(({ label }) => label),
      ticks: names.map(({ tick }) => tick),
      series:
        active || compared
          ? [
              {
                name: formatDates(chart.from, chart.to),
                color,
                values: totals.map((amount) => amount / unit),
              },
            ]
          : [],
      ...(compared && {
        previous: {
          label: formatDates(chart.previous_from, chart.previous_to),
          values: chart.buckets.map(({ previous }) => previous && previous.amount / unit),
        },
      }),
      empty,
    }),
    read(index: number) {
      const previous = compared ? chart.buckets[index]?.previous : undefined;
      return {
        title: names[index]?.label ?? "",
        rows: [
          { name: "Revenue", color, value: showMoney(totals[index] ?? 0, currency) },
          ...(previous
            ? [
                {
                  name: daysName(previous.from, previous.to),
                  color: quiet,
                  value: showMoney(previous.amount, currency),
                },
              ]
            : []),
        ],
      };
    },
  };
}

/** The bars of the revenue chart. A point also says how many payments made each amount. */
export function revenueBars(chart: OverviewChart, series: Series[]) {
  const currency = chart.currency ?? "USD";
  const unit = 10 ** fractionDigits(currency);
  const names = pointNames(chart);
  const bars = barChart({
    label: `Revenue in ${currency}`,
    labels: names.map(({ label }) => label),
    ticks: names.map(({ tick }) => tick),
    // The key stands for the name, because two products can share one.
    series: series.every((entry) => entry.count === 0)
      ? []
      : series.map(({ key, color, pick }) => ({
          name: key,
          color,
          values: chart.buckets.map((bucket) => (pick(bucket)?.amount ?? 0) / unit),
        })),
    // A lone series would fade every bar but the last, and refunds are never background.
    highlight: series.length === 1 || !chart.ongoing ? "none" : "last",
    empty: "No payments or refunds in this period.",
  });
  return {
    ...bars,
    read(index: number) {
      const bucket = chart.buckets[index];
      const rows = series.flatMap(({ key, name, color, pick }) => {
        const value = bucket && pick(bucket);
        if (!value || (!value.amount && !value.count)) return [];
        const payments = count(value.count, key === "refund" ? "refund" : "payment");
        const amount = showMoney(value.amount, currency);
        return [{ name, color, value: `${payments} · ${amount}`, amount: value.amount }];
      });
      const net = rows.reduce((sum, { amount }) => sum + amount, 0);
      const total = { name: "Total", value: showMoney(net, currency) };
      return {
        title: names[index]?.label ?? "",
        rows: rows.length
          ? [...rows, ...(rows.length > 1 ? [total] : [])]
          : [{ name: "No payments", value: "" }],
      };
    },
  };
}
