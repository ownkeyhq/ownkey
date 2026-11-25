import { useId, useSyncExternalStore } from "react";
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { formatMoney, fractionDigits } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "../../components/ui/chart.tsx";
import { Select, Tabs } from "../../kit/index.ts";
import { formatShortDate, hasRevenueActivity, periodWords } from "./stats.tsx";

type Summary = Output<"overview.summary">;
type ChartMode = "revenue" | "licenses";
type Point = { date: string; value: number };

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
const chartHeight = "h-[232px] max-[760px]:h-[184px]";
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

export function useChartColor(primary: string | undefined) {
  const bg = useSyncExternalStore(subscribeToScheme, background);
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
  color,
  onMode,
  onCurrency,
}: {
  summary: Summary;
  mode: ChartMode;
  currency: string | undefined;
  color: string;
  onMode: (mode: ChartMode) => void;
  onCurrency: (currency: string) => void;
}) {
  const captionId = useId();
  const revenue =
    summary.revenue.find((entry) => entry.currency === currency) ?? summary.revenue[0];
  const currencies = summary.revenue.filter(
    (entry) => entry === revenue || hasRevenueActivity(entry),
  );
  const money = mode === "revenue" ? revenue?.currency : undefined;
  const period = periodWords(summary.period);
  const label = mode === "revenue" ? "Revenue" : "New licenses";
  const data: Point[] =
    mode === "revenue"
      ? (revenue?.daily ?? []).map(({ date, amount }) => ({ date, value: amount }))
      : summary.new_licenses.daily.map(({ date, count }) => ({ date, value: count }));
  const empty = data.every(({ value }) => value === 0);
  const total = mode === "revenue" ? (revenue?.amount ?? 0) : summary.new_licenses.count;
  const peak = data.reduce<Point | undefined>(
    (highest, point) => (!highest || point.value > highest.value ? point : highest),
    undefined,
  );
  const low = data.reduce<Point | undefined>(
    (lowest, point) => (!lowest || point.value < lowest.value ? point : lowest),
    undefined,
  );
  const formatValue = (value: number) =>
    money
      ? formatMoney(value, money)
      : mode === "licenses"
        ? `${value.toLocaleString("en")} ${value === 1 ? "new license" : "new licenses"}`
        : value.toLocaleString("en");
  const digits = money ? fractionDigits(money) : 0;
  const currencyAxis = money
    ? new Intl.NumberFormat("en", {
        style: "currency",
        currency: money,
        notation: "compact",
        minimumFractionDigits: 0,
        maximumFractionDigits: Math.max(1, digits),
      })
    : undefined;
  const axisValue = (value: number) =>
    (currencyAxis ? currencyAxis.format(value / 10 ** digits) : value.toLocaleString("en")).replace(
      "-",
      "−",
    );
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
        <figcaption id={captionId} className="sr-only">
          {label}
          {money ? ` in ${money}` : ""}, last {period}: {formatValue(total)} in total.
          {peak && peak.value > 0
            ? ` The most was ${formatValue(peak.value)} on ${formatShortDate(peak.date)}.`
            : ""}
          {low && low.value < 0
            ? ` The lowest revenue was ${formatValue(low.value)} on ${formatShortDate(low.date)}.`
            : ""}
          {!empty ? " Use the left and right arrow keys to read daily values." : ""}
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
            <AreaChart
              aria-label={label}
              aria-describedby={captionId}
              accessibilityLayer
              data={data}
              margin={{ top: 6, right: 22, bottom: 0, left: 0 }}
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
                cursor={{ stroke: "var(--muted)", strokeOpacity: 0.6 }}
                isAnimationActive={false}
                content={
                  <ChartTooltipContent
                    className="rounded-input p-2.5"
                    hideLabel
                    formatter={(_value, _name, item) => {
                      const { date, value } = item.payload as Point;
                      return (
                        <div role="status" className="grid gap-1">
                          <time dateTime={date} className="whitespace-nowrap text-muted">
                            {tooltipDate.format(new Date(date))} UTC
                          </time>
                          <span className="text-fg tabular-nums">
                            {formatValue(value)}
                            {money ? <span className="sr-only"> {money}</span> : null}
                          </span>
                        </div>
                      );
                    }}
                  />
                }
              />
              <Area
                dataKey="value"
                type="monotoneX"
                baseValue={0}
                stroke={color}
                strokeWidth={2}
                fill={color}
                fillOpacity={0.12}
                activeDot={{ r: 4, fill: color, stroke: "var(--bg)", strokeWidth: 2 }}
                isAnimationActive={false}
              />
            </AreaChart>
          </ChartContainer>
        )}
      </figure>
    </section>
  );
}
