import type { DashboardInput, DashboardOutput } from "../../api.ts";

type Page = DashboardOutput<"notifications.list">;

/** A page of notifications as it looks once `marks` are saved. */
export function withRead(page: Page, marks: DashboardInput<"notifications.markRead">[]): Page {
  const ids = new Set(marks.map(({ notification }) => notification));
  if (ids.size === 0) return page;
  const all = ids.has(undefined);
  return {
    unread: all ? 0 : Math.max(0, page.unread - ids.size),
    notifications: page.notifications.map((notification) =>
      notification.read_at === null && (all || ids.has(notification.id))
        ? { ...notification, read_at: new Date().toISOString() }
        : notification,
    ),
  };
}
