import { currencySearch, reportBasisSearch } from "../overview/search.ts";

type ProductSearch = {
  tab?: "overview" | "plans" | "releases" | undefined;
  sort?: (typeof productSorts)[number] | undefined;
  currency?: string | undefined;
  basis?: "net" | undefined;
};

export const productSorts = ["newest", "oldest", "revenue", "valid"] as const;

function oneOf<const V extends string>(value: unknown, values: readonly V[]): V | undefined {
  return values.find((option) => option === value);
}

export function productSearch(search: Record<string, unknown>): ProductSearch {
  const tab = oneOf(search.tab, ["overview", "plans", "releases"]);
  const sort = oneOf(search.sort, productSorts);
  return {
    ...(tab && { tab }),
    sort,
    currency: currencySearch(search.currency),
    basis: reportBasisSearch(search.basis),
  };
}
