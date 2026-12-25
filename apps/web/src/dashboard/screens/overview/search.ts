import { type PeriodSearch, periodSearch } from "../../kit/period.ts";
import { paymentProviders } from "../payments/filters.ts";

type OverviewSearch = PeriodSearch & {
  provider?: (typeof paymentProviders)[number] | undefined;
  by?: "product" | undefined;
  currency?: string | undefined;
};

function oneOf<const V extends string>(value: unknown, values: readonly V[]): V | undefined {
  return values.find((option) => option === value);
}

export function currencySearch(value: unknown) {
  return typeof value === "string" && /^[A-Za-z]{3}$/.test(value) ? value.toUpperCase() : undefined;
}

export function overviewSearch(search: Record<string, unknown>): OverviewSearch {
  const provider = oneOf(search.provider, paymentProviders);
  const by = oneOf(search.by, ["product"]);
  const currency = currencySearch(search.currency);
  return { ...periodSearch(search, true), provider, by, currency };
}
