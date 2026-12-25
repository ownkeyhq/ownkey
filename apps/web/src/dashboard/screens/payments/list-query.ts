import type { DashboardInput } from "../../api.ts";
import { parseList } from "../../kit/filter-values.ts";
import { type PeriodSearch, periodDates, shiftDays } from "../../kit/period.ts";
import { listQuery } from "../../query.ts";
import { paymentProviders, paymentTypes, rollingStart } from "./filters.ts";

export const paymentPageSize = 50;

export type PaymentSearch = PeriodSearch & {
  q?: string | undefined;
  provider?: string | undefined;
  product?: string | undefined;
  type?: string | undefined;
  sort?: "newest" | "oldest" | "amount" | undefined;
  currency?: string | undefined;
};

export function paymentFilters({ provider, product, type }: PaymentSearch) {
  return {
    providers: parseList(provider, (item) => paymentProviders.find((value) => value === item)),
    products: parseList(product, (item) => item),
    types: parseList(type, (item) => paymentTypes.find((value) => value === item)),
  };
}

export function paymentList(brand: string | undefined, search: PaymentSearch) {
  const { q, period, sort, currency } = search;
  const { from, to } = periodDates(search);
  const { providers, products, types } = paymentFilters(search);
  const filters: DashboardInput<"payments.listDashboard"> = {
    ...(brand && { brand }),
    ...(q && { q }),
    ...(providers.length && { providers }),
    ...(products.length && { products }),
    ...(types.length && { types }),
    ...(sort && { sort }),
    ...(currency && { currency }),
  };
  // A whole minute, so the next page loaded ahead is the page the button asks for.
  const start = rollingStart(period, Math.floor(Date.now() / 60_000) * 60_000);
  return listQuery({
    name: "payments.listDashboard",
    key: ["payments.listDashboard", "pages"],
    brand,
    filters: { ...filters, period, from, to },
    input: (before: string | undefined) => ({
      ...filters,
      ...(start ? { from: start } : from && { from: `${from}T00:00:00.000Z` }),
      ...(to && { to: shiftDays(Date.parse(to), 1) }),
      limit: paymentPageSize + 1,
      ...(before === undefined ? {} : { before }),
    }),
    next: ({ payments }) =>
      payments.length > paymentPageSize ? payments[paymentPageSize - 1]?.id : undefined,
  });
}
