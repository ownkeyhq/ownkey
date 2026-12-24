import { sparkline } from "@reuse-sh/charts";
import { Chart } from "@reuse-sh/charts/react";
import { cn } from "../lib/utils.ts";
import type { Point } from "./sparkline-math.ts";

const dayLabel = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

/** The daily line of a stat card. The cards of a page read the same day together. */
export function StatSparkline({
  label,
  points,
  color,
  format,
}: {
  label: string;
  points: Point[];
  color: string;
  format?: (value: number) => string;
}) {
  return (
    <Chart
      group="stats"
      className="focus-visible:outline-primary"
      chart={sparkline({
        label,
        labels: points.map(({ date }) => dayLabel.format(new Date(date))),
        values: points.map(({ value }) => value),
        height: 32,
        color,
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
      className={cn("pointer-events-none shrink-0", className)}
      chart={{
        ...sparkline({
          label: "Revenue trend",
          values: points.map(({ value }) => value),
          height: 20,
          color: empty ? "var(--re-chart-line)" : color,
        }),
        count: 0,
      }}
    />
  );
}
