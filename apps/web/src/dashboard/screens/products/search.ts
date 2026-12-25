import { type PeriodSearch, periodSearch, reportPeriod } from "../../kit/period.ts";
import { currencySearch } from "../overview/search.ts";

type ProductSearch = PeriodSearch & {
  tab?: "overview" | "plans" | "releases" | undefined;
  sort?: (typeof productSorts)[number] | undefined;
  currency?: string | undefined;
};

export const productSorts = ["newest", "oldest", "revenue", "valid"] as const;

function oneOf<const V extends string>(value: unknown, values: readonly V[]): V | undefined {
  return values.find((option) => option === value);
}

export function productSearch(search: Record<string, unknown>): ProductSearch {
  const tab = oneOf(search.tab, ["overview", "plans", "releases"]);
  const sort = oneOf(search.sort, productSorts);
  return {
    ...periodSearch(search, true),
    ...(tab && { tab }),
    sort,
    currency: currencySearch(search.currency),
  };
}

export function productStatsInput(
  brand: string | undefined,
  { currency, ...period }: PeriodSearch & { currency?: string | undefined },
) {
  return {
    basis: "revenue" as const,
    ...reportPeriod(period),
    ...(brand && { brand }),
    ...(currency && { currency }),
  };
}
