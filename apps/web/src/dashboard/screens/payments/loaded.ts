import type { DashboardOutput } from "../../api.ts";
import { loaded } from "../../query.ts";

type List = DashboardOutput<"payments.listDashboard">;

/** The payment from a list that already loaded. */
export function loadedPayment(id: string) {
  for (const { data } of loaded<{ pages: List[] }>("payments.listDashboard", "pages")) {
    const row = data.pages.flatMap((page) => page.payments).find((payment) => payment.id === id);
    if (row) return row;
  }
}
