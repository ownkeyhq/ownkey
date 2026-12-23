import type { DashboardInput } from "../../api.ts";
import { listQuery } from "../../query.ts";

export const eventPageSize = 50;

export function eventList(
  brand: string | undefined,
  {
    connection,
    status,
    sort,
  }: {
    connection?: string | undefined;
    status?: "pending" | "processed" | "failed" | undefined;
    sort?: "oldest" | undefined;
  },
) {
  const filters: DashboardInput<"providerEvents.listForDashboard"> = {
    ...(brand && { brand }),
    ...(connection && { connection }),
    ...(status && { status }),
    ...(sort && { sort }),
  };
  return listQuery({
    name: "providerEvents.listForDashboard",
    key: ["providerEvents.list", "pages"],
    brand,
    filters,
    input: (before: string | undefined) => ({
      ...filters,
      limit: eventPageSize + 1,
      ...(before === undefined ? {} : { before }),
    }),
    next: ({ events }) =>
      events.length > eventPageSize ? events[eventPageSize - 1]?.id : undefined,
  });
}

export function matchQueueInput(
  brand: string | undefined,
  {
    resolved = false,
    connection,
    sort,
  }: {
    resolved?: boolean | undefined;
    connection?: string | undefined;
    sort?: "oldest" | undefined;
  },
): DashboardInput<"matchQueue.listForDashboard"> {
  return {
    resolved,
    ...(brand && { brand }),
    ...(connection && { connection }),
    ...(sort && { sort }),
  };
}
