import type { DashboardInput, DashboardOutput } from "../../api.ts";
import { loaded } from "../../query.ts";

type Summaries = DashboardOutput<"customers.listSummaries">;

/** The customer's row from a list that already loaded with the same brand. */
export function loadedCustomer(id: string, brand: string | undefined) {
  for (const { filters, data } of loaded<{ pages: Summaries[] }>(
    "customers.listSummaries",
    "pages",
  )) {
    if ((filters as DashboardInput<"customers.listSummaries">).brand !== brand) continue;
    const row = data.pages.flatMap((page) => page.customers).find((customer) => customer.id === id);
    if (row) return row;
  }
}
