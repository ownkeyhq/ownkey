import type { DashboardInput } from "../../api.ts";
import { listQuery } from "../../query.ts";

type Filters = Pick<
  DashboardInput<"customers.listSummaries">,
  "product" | "status" | "sort" | "currency" | "q"
>;

export function customerList(
  brand: string | undefined,
  { product, status, sort, currency, q }: Filters,
) {
  const filters: DashboardInput<"customers.listSummaries"> = {
    basis: "revenue",
    ...(brand && { brand }),
    ...(product && { product }),
    ...(status && { status }),
    ...(sort && { sort }),
    ...(currency && { currency }),
    ...(q && { q }),
  };
  return listQuery({
    name: "customers.listSummaries",
    key: ["customers.listSummaries", "pages"],
    brand,
    filters,
    input: (before: typeof filters.before) => ({
      ...filters,
      limit: 50,
      ...(before && { before }),
    }),
    next: ({ next_cursor }) => next_cursor ?? undefined,
  });
}
