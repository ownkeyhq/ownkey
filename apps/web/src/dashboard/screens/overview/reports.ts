import type { DashboardInput } from "../../api.ts";
import { dayOf, reportPeriod, rollingPeriods } from "../../kit/period.ts";
import type { overviewSearch } from "./search.ts";

type OverviewSearch = Omit<ReturnType<typeof overviewSearch>, "by">;

export function reportInput(
  brand: string | undefined,
  { provider, currency, ...period }: OverviewSearch,
) {
  return {
    ...(brand && { brand }),
    ...reportPeriod(period),
    basis: "revenue",
    ...(provider && { provider }),
    ...(currency && { currency }),
  } satisfies DashboardInput<"overview.chart">;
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
  return {
    from: (report?.from ?? request.from ?? dayOf(now, 1 - days)).slice(0, 10),
    to: (report?.to ?? request.to ?? dayOf(now)).slice(0, 10),
    ...(brand && { brand }),
  };
}
