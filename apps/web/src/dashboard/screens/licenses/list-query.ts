import type { DashboardInput } from "../../api.ts";
import { parseList } from "../../kit/filter-values.ts";
import { listQuery } from "../../query.ts";
import { parseLicenseState } from "./status.tsx";

export const licensePageSize = 50;

export function licenseFilters({
  product,
  status,
}: {
  product?: string | undefined;
  status?: string | undefined;
}) {
  return {
    products: parseList(product, (item) => item),
    statuses: parseList(status, parseLicenseState),
  };
}

export function licenseList(
  brand: string | undefined,
  search: {
    product?: string | undefined;
    status?: string | undefined;
    sort?: "oldest" | "expires" | "sites" | undefined;
    q?: string | undefined;
  },
) {
  const { products, statuses } = licenseFilters(search);
  const filters: DashboardInput<"licenses.listForDashboard"> = {
    ...(brand && { brand }),
    ...(search.q && { q: search.q }),
    ...(products.length && { products }),
    ...(statuses.length && { statuses }),
    ...(search.sort && { sort: search.sort }),
  };
  return listQuery({
    name: "licenses.listForDashboard",
    key: ["licenses.list", "pages"],
    brand,
    filters,
    input: (before: { before: string; before_sites: number } | undefined) => ({
      ...filters,
      limit: licensePageSize + 1,
      ...before,
    }),
    next: ({ licenses }) => {
      const last = licenses.length > licensePageSize ? licenses[licensePageSize - 1] : undefined;
      return last && { before: last.id, before_sites: last.sites.production };
    },
  });
}

export function licenseHistoryInput(brand: string | undefined, products: string[]) {
  return { ...(brand && { brand }), ...(products.length && { products }) };
}
