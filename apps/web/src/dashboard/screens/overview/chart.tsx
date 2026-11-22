import { useSyncExternalStore } from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { formatMoney, fractionDigits } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "../../components/ui/chart.tsx";
import { Select, Tabs } from "../../kit/index.ts";
import { formatShortDate, hasRevenueActivity, periodWords } from "./stats.tsx";

type Summary = Output<"overview.summary">;
type ChartMode = "revenue" | "licenses";
type Point = { date: string; value: number; raw: number };

const tabs = [
  { value: "revenue", label: "Revenue" },
  { value: "licenses", label: "New licenses" },
] as const;
const tooltipDate = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
const axisTick = { fill: "var(--muted)", fontSize: 12 };
const chartHeight = "h-[220px] max-[760px]:h-[180px]";
const darkScheme = "(prefers-color-scheme: dark)";

function subscribeToScheme(callback: () => void) {
  const media = matchMedia(darkScheme);
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
}

function background() {
  return getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
}

function luminance(hex: string) {
  const fullHex = hex.length === 4 ? hex.replace(/[\da-f]/gi, (digit) => digit.repeat(2)) : hex;
  const channels = [1, 3, 5].map((position) => {
    const channel = Number.parseInt(fullHex.slice(position, position + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function chartColor(primary: string | undefined, bg: string) {
  if (!primary || !/^#[\da-f]{6}$/i.test(primary)) return "var(--chart)";
  const color = luminance(primary);
  const surface = luminance(bg);
  const contrast = (Math.max(color, surface) + 0.05) / (Math.min(color, surface) + 0.05);
  return contrast >= 3 ? primary : "var(--chart)";
}

function valueTicks(values: number[]) {
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const rough = Math.max((high - low) / 3, 1);
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = magnitude * ([1, 2, 5, 10].find((factor) => factor * magnitude >= rough) ?? 10);
  const first = Math.floor(low / step);
  const last = Math.max(Math.ceil(high / step), first + 1);
  return Array.from({ length: last - first + 1 }, (_, index) => (first + index) * step);
}

export function OverviewChart({
  summary,
  mode,
  currency,
  primary,
  onMode,
  onCurrency,
}: {
  summary: Summary;
  mode: ChartMode;
  currency: string | undefined;
  primary: string | undefined;
  onMode: (mode: ChartMode) => void;
  onCurrency: (currency: string) => void;
}) {
  const bg = useSyncExternalStore(subscribeToScheme, background);
  const revenue =
    summary.revenue.find((entry) => entry.currency === currency) ?? summary.revenue[0];
  const currencies = summary.revenue.filter(
    (entry) => entry === revenue || hasRevenueActivity(entry),
  );
  const money = mode === "revenue" ? revenue?.currency : undefined;
  const period = periodWords(summary.period);
  const label = mode === "revenue" ? "Revenue" : "New licenses";
  const divisor = money ? 10 ** fractionDigits(money) : 1;
  const data: Point[] =
    mode === "revenue"
      ? (revenue?.daily ?? []).map(({ date, amount }) => ({
          date,
          value: amount / divisor,
          raw: amount,
        }))
      : summary.new_licenses.daily.map(({ date, count }) => ({ date, value: count, raw: count }));
  const empty = data.every(({ raw }) => raw === 0);
  const total = mode === "revenue" ? (revenue?.amount ?? 0) : summary.new_licenses.count;
  const peak = data.reduce<Point | undefined>(
    (highest, point) => (!highest || point.raw > highest.raw ? point : highest),
    undefined,
  );
  const formatValue = (value: number) =>
    money ? formatMoney(value, money) : value.toLocaleString("en");
  const currencyAxis = money
    ? new Intl.NumberFormat("en", {
        style: "currency",
        currency: money,
        notation: "compact",
        minimumFractionDigits: 0,
        maximumFractionDigits: 1,
      })
    : undefined;
  const axisValue = (value: number) =>
    (currencyAxis ? currencyAxis.format(value) : value.toLocaleString("en")).replace("-", "\u2212");
  const yTicks = valueTicks(data.map(({ value }) => value));
  const tickCount = Math.min(data.length, 6);
  const tickStep = (data.length - 1) / Math.max(1, tickCount - 1);
  const ticks = Array.from(
    { length: tickCount },
    (_, index) => data[Math.round(index * tickStep)]?.date,
  ).filter((date) => date !== undefined);

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-2 [--tabs-top:0px]">
        <Tabs tabs={tabs} current={mode} label="Chart" onChange={onMode} />
        {mode === "revenue" && revenue && currencies.length > 1 ? (
          <Select
            label="Currency"
            value={revenue.currency}
            options={currencies.map(({ currency }) => ({ value: currency, label: currency }))}
            onChange={onCurrency}
          />
        ) : null}
      </div>
      <figure className="mt-4">
        <figcaption className="sr-only">
          {label}
          {money ? ` in ${money}` : ""}, last {period}: {formatValue(total)} in total
          {!empty && peak
            ? `, the most on ${formatShortDate(peak.date)} (${formatValue(peak.raw)}).`
            : "."}
        </figcaption>
        {empty ? (
          <div className={`${chartHeight} grid place-items-center text-muted`}>
            No {label.toLowerCase()} in the last {period}.
          </div>
        ) : (
          <ChartContainer
            className={`${chartHeight} aspect-auto w-full has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-primary`}
            config={{ value: { label } }}
          >
            <BarChart
              aria-label={label}
              accessibilityLayer
              data={data}
              margin={{ top: 4, right: 6, bottom: 0, left: 0 }}
            >
              <CartesianGrid vertical={false} stroke="var(--border)" />
              <XAxis
                dataKey="date"
                ticks={ticks}
                interval="preserveStartEnd"
                minTickGap={16}
                tickFormatter={formatShortDate}
                tick={axisTick}
                axisLine={false}
                tickLine={false}
                tickMargin={8}
              />
              <YAxis
                ticks={yTicks}
                domain={[yTicks[0] ?? 0, yTicks.at(-1) ?? 0]}
                tickFormatter={axisValue}
                tick={axisTick}
                axisLine={false}
                tickLine={false}
                tickMargin={8}
                width="auto"
                allowDecimals={false}
              />
              <ChartTooltip
                cursor={{ fill: "var(--hover)" }}
                isAnimationActive={false}
                content={
                  <ChartTooltipContent
                    className="rounded-input border-border bg-frame shadow-none"
                    labelFormatter={(date) => tooltipDate.format(new Date(String(date)))}
                    formatter={(_value, _name, item) => (
                      <span className="tabular-nums">
                        {formatValue((item.payload as Point).raw)}
                      </span>
                    )}
                  />
                }
              />
              <Bar
                dataKey="value"
                fill={chartColor(primary, bg)}
                radius={[2, 2, 0, 0]}
                isAnimationActive={false}
              />
            </BarChart>
          </ChartContainer>
        )}
      </figure>
    </section>
  );
}
