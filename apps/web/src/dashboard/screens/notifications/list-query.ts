import { listQuery } from "../../query.ts";

export const notificationPageSize = 30;

export const notificationList = listQuery({
  name: "notifications.list",
  key: ["notifications.list", "pages"],
  filters: {},
  input: (before: string | undefined) => ({
    limit: notificationPageSize + 1,
    ...(before === undefined ? {} : { before }),
  }),
  next: ({ notifications }) =>
    notifications.length > notificationPageSize
      ? notifications[notificationPageSize - 1]?.id
      : undefined,
});
