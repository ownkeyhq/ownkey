import type { DashboardOutput } from "../../api.ts";
import { loaded } from "../../query.ts";

type List = DashboardOutput<"payments.listDashboard">;
type OfCustomer = DashboardOutput<"payments.listByCustomerWithMoney">;

/** The payment from a list or a customer that already loaded. */
export function loadedPayment(id: string): DashboardOutput<"payments.get"> | undefined {
  for (const { data } of loaded<{ pages: List[] }>("payments.listDashboard", "pages")) {
    const row = data.pages.flatMap((page) => page.payments).find((payment) => payment.id === id);
    if (row) return row;
  }
  for (const { data } of loaded<OfCustomer>("payments.listByCustomerWithMoney")) {
    const row = data.payments.find((payment) => payment.id === id);
    if (row) {
      return {
        ...row,
        customer_name: null,
        customer_email: null,
        import_provider: null,
        dashboard_order_id: null,
      };
    }
  }
}
