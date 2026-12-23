import type { DashboardOutput } from "../../api.ts";
import { loaded, opQuery, queryClient } from "../../query.ts";

type List = DashboardOutput<"licenses.listForDashboard">;

/** The license's row from a list that already loaded. */
export function loadedLicense(id: string) {
  for (const { data } of loaded<{ pages: List[] }>("licenses.list", "pages")) {
    const row = data.pages.flatMap((page) => page.licenses).find((license) => license.id === id);
    if (row) return row;
  }
}

/** The license from its customer's drawer, which has no state or site counts. */
export function loadedCustomerLicense(id: string, customer: string) {
  return queryClient
    .getQueryData<DashboardOutput<"licenses.listByCustomer">>(
      opQuery("licenses.listByCustomer", { customer }).queryKey,
    )
    ?.licenses.find((license) => license.id === id);
}
