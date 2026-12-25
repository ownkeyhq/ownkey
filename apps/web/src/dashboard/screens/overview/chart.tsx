import { bucketFits, type ReportBucket } from "@ownkey/core/report-buckets";
import { Chart } from "@reuse-sh/charts/react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import type { OverviewChart as ChartData } from "../../api.ts";
import { BrandLogoTile } from "../../kit/brand-logo.tsx";
import { FilterMenu } from "../../kit/filter-menu.tsx";
import { Segmented, Select, Truncate } from "../../kit/index.ts";
import { cn } from "../../lib/utils.ts";
import { type Breakdown, revenueBars, revenueLine, seriesOf, showMoney } from "./bars.ts";
import { spanWords } from "./stats.tsx";

const points = [
  { value: "day", label: "Daily" },
  { value: "week", label: "Weekly" },
  { value: "month", label: "Monthly" },
] as const;
const breakdowns = [
  { value: "total", label: "Total" },
  { value: "kind", label: "Kind" },
  { value: "product", label: "Product" },
] as const;
const plotHeight = "h-[240px] max-[760px]:h-[200px]";
// Leaves room for a line of names, so the card keeps its height in every breakdown.
const namedPlotHeight = "h-[210px] max-[760px]:h-[170px]";
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 0 });

export function OverviewChart({
  chart,
  pendingCurrency,
  breakdown,
  onBreakdown,
  onCurrency,
  onCurrencyIntent,
  pendingPoints,
  onPoints,
  onPointsIntent,
  color,
}: {
  chart: ChartData;
  pendingCurrency: string | undefined;
  breakdown: Breakdown;
  onBreakdown: (breakdown: Breakdown) => void;
  onCurrency: (currency: string) => void;
  onCurrencyIntent: (currency: string) => void;
  pendingPoints: ReportBucket | undefined;
  onPoints: (points: string) => void;
  onPointsIntent: (points: string) => void;
  color: string;
}) {
  const captionId = useId();
  const metric = "Revenue";
  const [focus, setFocus] = useState<string | null>(null);
  const currency = chart.currency ?? "USD";
  const currencies =
    chart.currency && !chart.currencies.includes(chart.currency)
      ? [chart.currency, ...chart.currencies]
      : chart.currencies;
  const { span, prior } = spanWords(chart);
  const series = useMemo(() => seriesOf(chart, breakdown), [chart, breakdown]);
  const positive = series.reduce(
    (sum, entry) => (entry.key === "refund" ? sum : sum + Math.max(0, entry.amount)),
    0,
  );
  const show = (amount: number) => showMoney(amount, currency);
  const total = show(chart.amount);
  const change = ((chart.amount - chart.previous_amount) / Math.abs(chart.previous_amount)) * 100;
  const delta =
    chart.previous_amount === 0 || chart.missing_count > 0 || chart.previous_missing_count > 0
      ? undefined
      : Math.sign(change) * Math.round(Math.abs(change));

  const empty = series.every(({ count }) => count === 0);
  const compare = breakdown === "total";
  const drawn = useMemo(
    () => (compare ? revenueLine(chart, color) : revenueBars(chart, series)),
    [chart, series, compare, color],
  );
  const named = compare && (drawn.legend?.length ?? 0) > 1;
  const pointOptions = points.map((option) => ({
    ...option,
    disabled: !bucketFits(chart.from, chart.to, option.value),
  }));
  const legend = series.filter((entry) => entry.key !== "refund" || entry.count > 0);
  const hovered = !compare && legend.some((entry) => entry.key === focus) ? focus : null;

  return (
    <section>
      <div className="rounded-frame border border-border p-5 max-[760px]:p-4">
        <figure className="m-0">
          <figcaption id={captionId} className="sr-only">
            {metric} in {currency}
            {compare ? "" : ` by ${breakdown}`}, {span}: {total} in total.{" "}
            {legend.map((entry) => `${entry.name} ${show(entry.amount)}`).join(", ")}.
            {empty ? "" : " Use the left and right arrow keys to read each point's values."}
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
                {span}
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
                      {Math.abs(delta).toLocaleString("en")}%
                    </span>{" "}
                    vs {prior}
                  </>
                ) : chart.previous_amount !== 0 ? (
                  ` · ${show(chart.previous_amount)} ${chart.buckets.length === 1 ? "on" : "in"} ${prior}`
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
                  onIntent={onCurrencyIntent}
                />
              ) : null}
              {pointOptions.filter(({ disabled }) => !disabled).length > 1 ? (
                <FilterMenu
                  label="Points"
                  showLabel={false}
                  options={pointOptions}
                  value={pendingPoints ?? chart.bucket}
                  onChange={onPoints}
                  onIntent={onPointsIntent}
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
            <Chart
              key={`${currency} ${compare}`}
              chart={drawn}
              {...(named && { legend: "inline" })}
              focus={hovered}
              aria-describedby={captionId}
              // Product names need more room than the library's 280px beside a count and an amount.
              className={`${named ? namedPlotHeight : plotHeight} focus-visible:outline-primary [&_.re-chart-tip]:max-w-[min(440px,calc(100vw-16px))]`}
            />
          </div>
        </figure>
      </div>
      {empty ? null : (
        <ShareTable
          rows={legend.map((entry) => ({
            key: entry.key,
            color: compare ? undefined : entry.color,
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
            value: show(entry.amount),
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

type ShareRow = {
  key: string;
  color: string | undefined;
  name: ReactNode;
  share: number | undefined;
  value: string;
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
                  {row.color ? (
                    <span
                      aria-hidden="true"
                      className="inline-block size-2.5 shrink-0 rounded-[3px]"
                      style={{ background: row.color }}
                    />
                  ) : null}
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
              <td className={`${cell} text-right tabular-nums whitespace-nowrap`}>{row.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
