import { type ComponentType, useEffect, useState } from "react";
import { Button } from "../../kit/index.ts";
import type { OverviewChart } from "./chart.tsx";

type Chart = ComponentType<Parameters<typeof OverviewChart>[0]>;

let loaded: Chart | undefined;

export function loadChart() {
  return import("./chart.tsx").then(
    (module): Chart => {
      loaded = module.OverviewChart;
      return loaded;
    },
    () => ChartUnavailable,
  );
}

/** A release replaces the file this page would load, so only a reload brings the chart back. */
function ChartUnavailable() {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p className="ok-error" role="alert">
        The chart did not load.
      </p>
      <Button size="sm" onClick={() => location.reload()}>
        Reload page
      </Button>
    </div>
  );
}

// React.lazy would keep its fallback on screen for 300 ms even when the code is already here.
export function useChart() {
  const [chart, setChart] = useState(() => loaded);
  useEffect(() => {
    if (!chart) void loadChart().then((next) => setChart(() => next));
  }, [chart]);
  return chart;
}
