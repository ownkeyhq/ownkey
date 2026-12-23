import type { DashboardInput } from "../../api.ts";
import { shiftDays } from "../payments/filters.ts";
import type { overviewSearch } from "./search.ts";

type OverviewSearch = Omit<ReturnType<typeof overviewSearch>, "by">;

const periodDays = { "7d": 7, "30d": 30, "90d": 90, "12m": 365 } as const;

export function reportInput(
  brand: string | undefined,
  { period, provider, currency }: OverviewSearch,
) {
  return {
    ...(brand && { brand }),
    period: period ?? "30d",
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
  period: keyof typeof periodDays,
  report?: { from: string; to: string },
) {
  const now = Date.now();
  return {
    from: (report?.from ?? shiftDays(now, 1 - periodDays[period])).slice(0, 10),
    to: (report?.to ?? shiftDays(now, 0)).slice(0, 10),
    ...(brand && { brand }),
  };
}
