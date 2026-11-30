import { paymentProviders } from "../payments/filters.ts";

type OverviewSearch = {
  provider?: (typeof paymentProviders)[number] | undefined;
  period?: "7d" | "90d" | "12m" | undefined;
  by?: "product" | undefined;
  currency?: string | undefined;
  basis?: "net" | undefined;
};

function oneOf<const V extends string>(value: unknown, values: readonly V[]): V | undefined {
  return values.find((option) => option === value);
}

export function currencySearch(value: unknown) {
  return typeof value === "string" && /^[A-Za-z]{3}$/.test(value) ? value.toUpperCase() : undefined;
}

export function reportBasisSearch(value: unknown): "net" | undefined {
  return value === "net" ? value : undefined;
}

export function overviewSearch(search: Record<string, unknown>): OverviewSearch {
  const provider = oneOf(search.provider, paymentProviders);
  const period = oneOf(search.period, ["7d", "90d", "12m"]);
  const by = oneOf(search.by, ["product"]);
  const currency = currencySearch(search.currency);
  return { provider, period, by, currency, basis: reportBasisSearch(search.basis) };
}
