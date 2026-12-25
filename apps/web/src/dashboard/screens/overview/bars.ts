import { barChart } from "@reuse-sh/charts";
import { formatMoney, fractionDigits } from "../../../shared/format.ts";
import type { OverviewChart } from "../../api.ts";
import { count } from "../../kit/index.ts";
import { formatShortDate } from "./stats.tsx";

export type Breakdown = "kind" | "product";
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
  if (breakdown === "kind") {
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

/** The bars of the revenue chart. A point also says how many payments made each amount. */
export function revenueBars(chart: OverviewChart, series: Series[]) {
  const currency = chart.currency ?? "USD";
  const unit = 10 ** fractionDigits(currency);
  const weekly = chart.bucket === "week";
  const current = chart.ongoing ? chart.buckets.length - 1 : undefined;
  const labels = chart.buckets.map(({ date }, index) => {
    const start = tipDate.format(new Date(date));
    const label = weekly ? `Week of ${start.replace(/^\w+ /, "")}` : start;
    return index === current ? `${label} · ${weekly ? "so far" : "today so far"}` : label;
  });
  const bars = barChart({
    label: `Revenue in ${currency}`,
    labels,
    ticks: chart.buckets.map(({ date }, index) =>
      index === current ? (weekly ? "This week" : "Today") : formatShortDate(date),
    ),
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
        title: labels[index] ?? "",
        rows: rows.length
          ? [...rows, ...(rows.length > 1 ? [total] : [])]
          : [{ name: "No payments", value: "" }],
      };
    },
  };
}
