import { type ReportBucket, reportBuckets } from "@ownkey/core/report-buckets";
import { type PeriodSearch, periodSearch } from "../../kit/period.ts";
import { paymentProviders } from "../payments/filters.ts";

type OverviewSearch = PeriodSearch & {
  provider?: (typeof paymentProviders)[number] | undefined;
  by?: "kind" | "product" | undefined;
  /** How much time one point of the chart covers, when the period does not decide. */
  points?: ReportBucket | undefined;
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
  const by = oneOf(search.by, ["kind", "product"]);
  const points = oneOf(search.points, reportBuckets);
  const currency = currencySearch(search.currency);
  return { ...periodSearch(search, true), provider, by, points, currency };
}
