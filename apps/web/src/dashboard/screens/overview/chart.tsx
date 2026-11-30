import { ArrowDown, ArrowUp } from "lucide-react";
import { type ReactNode, useId, useState, useSyncExternalStore } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, XAxis, YAxis } from "recharts";
import { fractionDigits } from "../../../shared/format.ts";
import type { OverviewChart as ChartData, ReportBasis } from "../../api.ts";
import { ChartContainer, ChartTooltip } from "../../components/ui/chart.tsx";
import { BrandLogoTile } from "../../kit/brand-logo.tsx";
import { count, Segmented, Select, Truncate } from "../../kit/index.ts";
import { cn } from "../../lib/utils.ts";
import { subscribeToTheme } from "../../theme.ts";
import { formatRevenue, missingRevenue } from "../payments/net.ts";
import { reportLabels } from "../payments/report-basis.tsx";
import { barWidth, type SegmentBox, segmentShape, valueTicks } from "./bars.ts";
import { formatShortDate, periodWords } from "./stats.tsx";

type Breakdown = "kind" | "product";
type Series = {
  key: string;
  name: string;
  color: string;
  logo?: { name: string; logo_url: string | null };
  amount: number;
  count: number;
  missing_count: number;
  newLicenses?: number;
};
type Row = { date: string; days: number } & Record<string, number | string>;

const breakdowns = [
  { value: "kind", label: "Kind" },
  { value: "product", label: "Product" },
] as const;
const tipDate = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const axisTick = { fill: "var(--muted)", fontSize: 12 };
const yWidth = 46;
const plotHeight = "h-[240px] max-[760px]:h-[200px]";
const narrowScreen = "(width < 760px)";
const productColors = [1, 2, 3, 4, 5].map((slot) => `var(--series-${slot})`);
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 0 });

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
  const bg = useSyncExternalStore(subscribeToTheme, background);
  if (!primary || !/^#[\da-f]{6}$/i.test(primary)) return "var(--chart)";
  const color = luminance(primary);
  const surface = luminance(bg);
  const contrast = (Math.max(color, surface) + 0.05) / (Math.min(color, surface) + 0.05);
  return contrast >= 3 ? primary : "var(--chart)";
}

function subscribeToNarrow(callback: () => void) {
  const media = matchMedia(narrowScreen);
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
}

const minus = (text: string) => text.replace("-", "−");

function seriesOf(chart: ChartData, breakdown: Breakdown): Series[] {
  const total = (
    pick: (bucket: ChartData["buckets"][number]) => ChartData["buckets"][number]["new"],
  ) =>
    chart.buckets.reduce(
      (sum, bucket) => ({
        amount: sum.amount + pick(bucket).amount,
        count: sum.count + pick(bucket).count,
        missing_count: sum.missing_count + pick(bucket).missing_count,
      }),
      { amount: 0, count: 0, missing_count: 0 },
    );
  const refunds = {
    key: "refund",
    name: "Refunds",
    color: "var(--series-refund)",
    ...total((b) => b.refunds),
  };
  if (breakdown === "kind") {
    return [
      { key: "new", name: "New", color: "var(--series-new)", ...total((b) => b.new) },
      {
        key: "renewal",
        name: "Renewals",
        color: "var(--series-renewal)",
        ...total((b) => b.renewal),
      },
      {
        key: "upgrade",
        name: "Upgrades",
        color: "var(--series-upgrade)",
        ...total((b) => b.upgrade),
      },
      refunds,
    ];
  }
  const products: Series[] = chart.products.map((product, index) => ({
    key: `product${index}`,
    name: product.name,
    color: productColors[index] ?? "var(--series-other)",
    logo: product,
    amount: product.amount,
    count: product.count,
    missing_count: product.missing_count,
    newLicenses: product.new_licenses,
  }));
  if (chart.other.amount !== 0 || chart.other.count !== 0) {
    products.push({
      key: "other",
      name: chart.other.products ? `Other (${count(chart.other.products, "product")})` : "Other",
      color: "var(--series-other)",
      amount: chart.other.amount,
      count: chart.other.count,
      missing_count: chart.other.missing_count,
      newLicenses: chart.other.new_licenses,
    });
  }
  return [...products, refunds];
}

function rowsOf(chart: ChartData, breakdown: Breakdown): Row[] {
  return chart.buckets.map((bucket) => {
    const row: Row = { date: bucket.date, days: bucket.days };
    const put = (key: string, value: ChartData["buckets"][number]["new"]) => {
      row[key] = value.amount;
      row[`${key}Count`] = value.count;
      row[`${key}Missing`] = value.missing_count;
    };
    if (breakdown === "kind") {
      put("new", bucket.new);
      put("renewal", bucket.renewal);
      put("upgrade", bucket.upgrade);
    } else {
      for (const [index, value] of bucket.products.entries()) put(`product${index}`, value);
      put("other", bucket.other);
    }
    put("refund", bucket.refunds);
    return row;
  });
}

function paymentCount(key: string, value: number) {
  return key === "refund" ? count(value, "refund") : count(value, "payment");
}

function tipLabel(row: Row, weekly: boolean, last: boolean) {
  const start = tipDate.format(new Date(row.date));
  const label = weekly ? `Week of ${start.replace(/^\w+ /, "")}` : start;
  return last ? `${label} · ${weekly ? "so far" : "today so far"}` : label;
}

export function OverviewChart({
  chart,
  basis,
  pendingCurrency,
  breakdown,
  onBreakdown,
  onCurrency,
}: {
  chart: ChartData;
  basis: ReportBasis;
  pendingCurrency: string | undefined;
  breakdown: Breakdown;
  onBreakdown: (breakdown: Breakdown) => void;
  onCurrency: (currency: string) => void;
}) {
  const captionId = useId();
  const metric = reportLabels[basis];
  const narrow = useSyncExternalStore(subscribeToNarrow, () => matchMedia(narrowScreen).matches);
  const [focus, setFocus] = useState<string | null>(null);
  const currency = chart.currency ?? "USD";
  const currencies =
    chart.currency && !chart.currencies.includes(chart.currency)
      ? [chart.currency, ...chart.currencies]
      : chart.currencies;
  const period = periodWords(chart.period);
  const weekly = chart.bucket === "week";
  const series = seriesOf(chart, breakdown);
  const stack = series.map((entry) => entry.key);
  const rows = rowsOf(chart, breakdown);
  const positive = series.reduce(
    (sum, entry) => (entry.key === "refund" ? sum : sum + Math.max(0, entry.amount)),
    0,
  );
  const show = (amount: number, known: number, missing: number) =>
    minus(formatRevenue(amount, currency, known, missing));
  const total = show(chart.amount, chart.known_count, chart.missing_count);
  const digits = fractionDigits(currency);
  const change = ((chart.amount - chart.previous_amount) / Math.abs(chart.previous_amount)) * 100;
  const delta =
    chart.previous_amount === 0 || chart.missing_count > 0 || chart.previous_missing_count > 0
      ? undefined
      : Math.sign(change) * Math.round(Math.abs(change));

  const stacked = rows.flatMap((row) => {
    const amounts = stack.map((key) => Number(row[key]));
    return [
      amounts.reduce((sum, amount) => sum + Math.max(0, amount), 0),
      amounts.reduce((sum, amount) => sum + Math.min(0, amount), 0),
    ];
  });
  const empty = series.every(({ count }) => count === 0);
  const yTicks = valueTicks(stacked);
  const tickStep = ((yTicks[1] ?? 0) - (yTicks[0] ?? 0)) / 10 ** digits;
  const compact = new Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: Math.max(1, Math.ceil(-Math.log10(tickStep))),
  });
  const axisValue = (value: number) => minus(compact.format(value / 10 ** digits));
  const tickCount = Math.min(rows.length, narrow ? 4 : 6);
  const step = (rows.length - 1) / Math.max(1, tickCount - 1);
  const ticks = Array.from(
    { length: tickCount },
    (_, index) => rows[Math.round(index * step)]?.date,
  ).filter((date): date is string => date !== undefined);
  const last = rows.at(-1)?.date;
  const config = Object.fromEntries(
    series.map((entry) => [entry.key, { label: entry.name, color: entry.color }]),
  );
  const legend = series.filter((entry) => entry.key !== "refund" || entry.count > 0);
  const hovered = legend.some((entry) => entry.key === focus) ? focus : null;

  return (
    <section>
      <div className="rounded-frame border border-border p-5 max-[760px]:p-4">
        <figure className="m-0">
          <figcaption id={captionId} className="sr-only">
            {metric} in {currency} by {breakdown}, last {period}: {total} in total.{" "}
            {missingRevenue(chart.missing_count)}{" "}
            {legend
              .map(
                (entry) =>
                  `${entry.name} ${show(entry.amount, entry.count - entry.missing_count, entry.missing_count)}`,
              )
              .join(", ")}
            .{empty ? "" : " Use the left and right arrow keys to read each day's values."}
          </figcaption>
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <div className="min-w-0">
              <p className="text-[13px] text-muted">
                {metric} in {currency}
              </p>
              <p className="mt-0.5 text-[26px] leading-[1.15] tracking-[-0.03em] tabular-nums">
                {total}
              </p>
              <p className="mt-1 text-[13px] text-muted">
                Last {period}
                {chart.missing_count > 0 ? ` · ${missingRevenue(chart.missing_count)}` : null}
                {delta ? (
                  <>
                    {" · "}
                    <span className={delta > 0 ? "text-ok" : "text-danger"}>
                      {delta > 0 ? (
                        <ArrowUp
                          size={12}
                          className="mr-0.5 inline align-[-0.125em]"
                          aria-hidden="true"
                        />
                      ) : (
                        <ArrowDown
                          size={12}
                          className="mr-0.5 inline align-[-0.125em]"
                          aria-hidden="true"
                        />
                      )}
                      {Math.abs(delta)}%
                    </span>{" "}
                    vs prior {period}
                  </>
                ) : null}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {currencies.length > 1 ? (
                <Select
                  label="Currency"
                  value={
                    pendingCurrency && currencies.includes(pendingCurrency)
                      ? pendingCurrency
                      : currency
                  }
                  options={currencies.map((value) => ({ value, label: value }))}
                  onChange={onCurrency}
                />
              ) : null}
              <Segmented
                label="Breakdown"
                options={breakdowns}
                value={breakdown}
                onChange={onBreakdown}
              />
            </div>
          </div>
          <div className="mt-5">
            {empty ? (
              <div className={`${plotHeight} grid place-items-center text-muted`}>
                No payments or refunds in the last {period}.
              </div>
            ) : (
              <ChartContainer
                key={currency}
                config={config}
                className={`${plotHeight} aspect-auto w-full has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-primary`}
              >
                <BarChart
                  data={rows}
                  stackOffset="sign"
                  barCategoryGap="25%"
                  margin={{ top: 8, right: 0, bottom: 0, left: 0 }}
                  aria-label={`${metric} in ${currency}`}
                  aria-describedby={captionId}
                  accessibilityLayer
                >
                  <CartesianGrid vertical={false} stroke="var(--border)" />
                  <XAxis
                    dataKey="date"
                    ticks={ticks}
                    interval="preserveStartEnd"
                    tickFormatter={(date: string) =>
                      date === last ? (weekly ? "This week" : "Today") : formatShortDate(date)
                    }
                    tick={axisTick}
                    axisLine={false}
                    tickLine={false}
                    tickMargin={8}
                  />
                  <YAxis
                    orientation="right"
                    ticks={yTicks}
                    domain={[yTicks[0] ?? 0, yTicks.at(-1) ?? 0]}
                    tickFormatter={axisValue}
                    tick={axisTick}
                    axisLine={false}
                    tickLine={false}
                    tickMargin={6}
                    width={yWidth}
                    allowDecimals={false}
                  />
                  <ChartTooltip
                    cursor={{ fill: "var(--hover)" }}
                    isAnimationActive={false}
                    content={(props) => {
                      const row = props.payload?.[0]?.payload as Row | undefined;
                      if (!props.active || !row) return null;
                      const visible = series.filter(
                        (entry) => Number(row[entry.key]) || Number(row[`${entry.key}Count`]),
                      );
                      const net = visible.reduce((sum, entry) => sum + Number(row[entry.key]), 0);
                      const operations = visible.reduce(
                        (sum, entry) => sum + Number(row[`${entry.key}Count`]),
                        0,
                      );
                      const missing = visible.reduce(
                        (sum, entry) => sum + Number(row[`${entry.key}Missing`]),
                        0,
                      );
                      return (
                        <div
                          role="status"
                          data-slot="chart-tooltip-content"
                          className="grid min-w-[200px] gap-1.5 rounded-input bg-frame p-2.5 text-[13px] shadow-raised-md"
                        >
                          <span className="text-[12px] text-muted">
                            {tipLabel(row, weekly, row.date === last)}
                          </span>
                          {visible.length ? (
                            visible.map((entry) => (
                              <span key={entry.key} className="flex items-center gap-2">
                                <Dot color={entry.color} />
                                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                                <span className="whitespace-nowrap text-muted tabular-nums">
                                  {paymentCount(entry.key, Number(row[`${entry.key}Count`]))}
                                </span>
                                <span className="whitespace-nowrap tabular-nums">
                                  {show(
                                    Number(row[entry.key]),
                                    Number(row[`${entry.key}Count`]) -
                                      Number(row[`${entry.key}Missing`]),
                                    Number(row[`${entry.key}Missing`]),
                                  )}
                                </span>
                              </span>
                            ))
                          ) : (
                            <span className="text-muted">No payments</span>
                          )}
                          {missingRevenue(missing)}
                          {visible.length > 1 ? (
                            <span className="flex items-center justify-between gap-2 border-t border-border pt-1.5">
                              <span className="text-muted">Total</span>
                              <span className="tabular-nums">
                                {show(net, operations - missing, missing)}
                              </span>
                            </span>
                          ) : null}
                        </div>
                      );
                    }}
                  />
                  {stack.map((key) => {
                    const entry = series.find((item) => item.key === key);
                    return (
                      <Bar
                        key={key}
                        dataKey={key}
                        stackId="stack"
                        fill={entry?.color}
                        maxBarSize={barWidth}
                        isAnimationActive={false}
                        shape={(props: unknown) => (
                          <Segment
                            box={props as SegmentBox & { fill?: string }}
                            seriesKey={key}
                            order={stack}
                            dim={hovered !== null && hovered !== key}
                          />
                        )}
                      />
                    );
                  })}
                  {stacked.some((value) => value < 0) ? (
                    <ReferenceLine y={0} stroke="var(--muted)" strokeOpacity={0.5} />
                  ) : null}
                </BarChart>
              </ChartContainer>
            )}
          </div>
        </figure>
      </div>
      {empty ? null : (
        <ShareTable
          rows={legend.map((entry) => ({
            key: entry.key,
            color: entry.color,
            name: entry.logo ? (
              <span className="flex min-w-0 items-center gap-2">
                <BrandLogoTile brand={entry.logo} />
                <Truncate>{entry.name}</Truncate>
              </span>
            ) : (
              <Truncate>{entry.name}</Truncate>
            ),
            share:
              entry.key === "refund" || entry.amount <= 0 ? undefined : entry.amount / positive,
            value: show(entry.amount, entry.count - entry.missing_count, entry.missing_count),
            missing: missingRevenue(entry.missing_count),
            extra:
              breakdown === "product" && entry.key !== "refund"
                ? (entry.newLicenses ?? 0).toLocaleString("en")
                : undefined,
          }))}
          heads={
            breakdown === "product"
              ? ["Product", "Share", metric, "New licenses"]
              : ["Kind", "Share", metric]
          }
          focus={hovered}
          onFocus={setFocus}
        />
      )}
    </section>
  );
}

function Segment({
  box,
  seriesKey,
  order,
  dim,
}: {
  box: SegmentBox & { fill?: string };
  seriesKey: string;
  order: string[];
  dim: boolean;
}) {
  const shape = segmentShape(box, seriesKey, order);
  if (!shape) return null;
  if (shape.kind === "dot") {
    return <circle cx={shape.cx} cy={shape.cy} r={shape.r} fill="var(--muted)" fillOpacity={0.3} />;
  }
  return <path d={shape.d} fill={box.fill} fillOpacity={dim ? 0.25 : 1} />;
}

function Dot({ color, square }: { color: string; square?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block shrink-0",
        square ? "size-2.5 rounded-[3px]" : "size-2 rounded-full",
      )}
      style={{ background: color }}
    />
  );
}

type ShareRow = {
  key: string;
  color: string;
  name: ReactNode;
  share: number | undefined;
  value: string;
  missing: string | undefined;
  extra: string | undefined;
};

function ShareTable({
  rows,
  heads,
  focus,
  onFocus,
}: {
  rows: ShareRow[];
  heads: [string, string, string, string?];
  focus: string | null;
  onFocus: (key: string | null) => void;
}) {
  const cell = "border-b border-border py-(--row-pad)";
  return (
    <div className="mt-6 overflow-x-auto">
      <table className="w-full border-separate border-spacing-0 text-left">
        <thead>
          <tr className="text-[13px] text-muted">
            <th className="border-b border-border pr-4 pb-2 font-normal">{heads[0]}</th>
            <th className="w-[1%] border-b border-border pr-4 pb-2 text-right font-normal">
              {heads[1]}
            </th>
            {heads[3] ? (
              <th className="w-[1%] border-b border-border pr-4 pb-2 text-right font-normal whitespace-nowrap max-[480px]:hidden">
                {heads[3]}
              </th>
            ) : null}
            <th className="w-[1%] border-b border-border pb-2 text-right font-normal sm:whitespace-nowrap">
              {heads[2]}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.key}
              onPointerEnter={() => onFocus(row.key)}
              onPointerLeave={() => onFocus(null)}
              className={cn(focus && focus !== row.key && "opacity-45")}
            >
              <td className={`${cell} max-w-0 pr-4`}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <Dot color={row.color} square />
                  {row.name}
                </span>
              </td>
              <td className={`${cell} pr-4 text-right text-muted tabular-nums`}>
                {row.share === undefined ? "" : percent.format(row.share)}
              </td>
              {heads[3] ? (
                <td className={`${cell} pr-4 text-right tabular-nums max-[480px]:hidden`}>
                  {row.extra}
                </td>
              ) : null}
              <td className={`${cell} text-right tabular-nums`}>
                <span className="whitespace-nowrap">{row.value}</span>
                {row.missing ? (
                  <span className="block text-[12px] text-muted sm:whitespace-nowrap">
                    {row.missing}
                  </span>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
