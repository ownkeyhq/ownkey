import type { DashboardInput } from "../../api.ts";
import { dayOf, reportPeriod, rollingPeriods } from "../../kit/period.ts";
import type { overviewSearch } from "./search.ts";

type OverviewSearch = ReturnType<typeof overviewSearch>;

export function reportInput(
  brand: string | undefined,
  { provider, currency, period, from, to }: Omit<OverviewSearch, "by" | "points">,
) {
  return {
    ...(brand && { brand }),
    ...reportPeriod({ period, from, to }),
    basis: "revenue",
    ...(provider && { provider }),
    ...(currency && { currency }),
  } satisfies DashboardInput<"overview.summaryForDashboard">;
}

export function chartInput(
  request: ReturnType<typeof reportInput>,
  points: OverviewSearch["points"],
): DashboardInput<"overview.chart"> {
  return { ...request, ...(points && { bucket: points }) };
}

/**
 * The days of a report's histories. Until the report says which it covers, they are worked out
 * here, so the histories load beside it. The two differ when this clock is wrong near midnight.
 */
export function historyInput(
  brand: string | undefined,
  request: ReturnType<typeof reportInput>,
  report?: { from: string; to: string },
) {
  const now = Date.now();
  const days = rollingPeriods.find(({ value }) => value === request.period)?.days ?? 1;
  const from = (report?.from ?? request.from ?? dayOf(now, 1 - days)).slice(0, 10);
  return {
    ...(request.period !== "all" && { from }),
    to: (report?.to ?? request.to ?? dayOf(now)).slice(0, 10),
    ...(brand && { brand }),
  };
}
