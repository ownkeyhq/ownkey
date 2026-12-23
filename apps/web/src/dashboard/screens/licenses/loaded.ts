import type { DashboardOutput } from "../../api.ts";
import { loaded } from "../../query.ts";

type List = DashboardOutput<"licenses.listForDashboard">;

/** The license's row from a list that already loaded. */
export function loadedLicense(id: string) {
  for (const { data } of loaded<{ pages: List[] }>("licenses.list", "pages")) {
    const row = data.pages.flatMap((page) => page.licenses).find((license) => license.id === id);
    if (row) return row;
  }
}
