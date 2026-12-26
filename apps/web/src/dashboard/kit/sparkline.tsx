import type { ReportBucket } from "@ownkey/core/report-buckets";
import { sparkline } from "@reuse-sh/charts";
import { Chart } from "@reuse-sh/charts/react";
import { cn } from "../lib/utils.ts";
import { formatDates } from "./period.ts";
import type { Point } from "./sparkline-math.ts";

const dayLabel = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

// A brand color can vanish on the system background of forced colors, so the line leaves it there.
const lineColor = (color: string) => `var(--sparkline, ${color})`;
const systemColor = "forced-colors:[--sparkline:CanvasText]";

/**
 * The daily line of a stat card. The cards of a page read the same day together, and one tooltip
 * marks each value with the color of its line. In forced colors all lines look the same, so the
 * marks are left out.
 */
export function StatSparkline({
  label,
  points,
  color,
  bucket = "day",
  format,
}: {
  label: string;
  points: Point[];
  /** How much time a point covers. */
  bucket?: ReportBucket;
  color: string;
  format?: (value: number) => string;
}) {
  return (
    <Chart
      group="stats"
      className={cn(
        "focus-visible:outline-primary forced-colors:[&_.re-chart-tip_i]:hidden",
        systemColor,
      )}
      chart={sparkline({
        label,
        labels: points.map(({ date }) =>
          bucket === "day"
            ? dayLabel.format(new Date(date))
            : `${bucket === "week" ? "Week" : "Month"} from ${formatDates(date, date)}`,
        ),
        values: points.map(({ value }) => value),
        height: 32,
        color: lineColor(color),
        ...(format && { format }),
      })}
    />
  );
}

/** A line beside a number in a table row. It has no points to read, and a click goes to the row. */
export function Sparkline({
  points,
  color,
  className,
}: {
  points: Point[];
  color: string;
  className?: string;
}) {
  const empty = points.every(({ value }) => value === 0);
  return (
    <Chart
      aria-hidden="true"
      className={cn("pointer-events-none shrink-0", systemColor, className)}
      chart={{
        ...sparkline({
          label: "Revenue trend",
          values: points.map(({ value }) => value),
          height: 20,
          color: empty ? "var(--re-chart-line)" : lineColor(color),
        }),
        count: 0,
      }}
    />
  );
}
