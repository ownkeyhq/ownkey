import { useMutation, useMutationState } from "@tanstack/react-query";
import { type DashboardInput, type DashboardOutput, op } from "../../api.ts";
import { opQuery, queryClient } from "../../query.ts";
import { notificationList } from "./list-query.ts";
import { withRead } from "./read-state.ts";

type Mark = DashboardInput<"notifications.markRead">;
type Page = DashboardOutput<"notifications.list">;

const mutationKey = ["notifications.markRead"];

export const unreadQuery = opQuery("notifications.list", { limit: 1 });

export function useMarkRead() {
  return useMutation({
    mutationKey,
    mutationFn: (mark: Mark) => op("notifications.markRead", mark),
    onSuccess: ({ unread }, mark) => {
      const read = (page: Page) => ({
        ...withRead(page, [mark]),
        unread,
      });
      queryClient.setQueryData<Page>(unreadQuery.queryKey, (page) => page && read(page));
      queryClient.setQueryData(
        notificationList.options.queryKey,
        (list) => list && { ...list, pages: list.pages.map(read) },
      );
      void queryClient.invalidateQueries({ queryKey: ["notifications.list"] });
    },
  });
}

/** The marks still on their way, so a screen can show them at once and drop one that fails. */
export function usePendingMarks() {
  return useMutationState({
    filters: { mutationKey, status: "pending" },
    select: ({ state }) => state.variables as Mark,
  });
}
