import { InfiniteQueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { op } from "../src/dashboard/api.ts";
import { opQuery, prefetchList, prefetchOp, queryClient } from "../src/dashboard/query.ts";
import { notificationList } from "../src/dashboard/screens/notifications/list-query.ts";
import { withRead } from "../src/dashboard/screens/notifications/read-state.ts";

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

function stubOps() {
  const waiting: { name: string; answer: (body: object, status?: number) => void }[] = [];
  vi.stubGlobal(
    "fetch",
    (path: string) =>
      new Promise<Response>((resolve) =>
        waiting.push({
          name: path.replace("/app/ops/", ""),
          answer: (body, status = 200) => resolve(Response.json(body, { status })),
        }),
      ),
  );
  return async (name: string) => {
    await vi.waitFor(() => expect(waiting.map((call) => call.name)).toContain(name));
    const [call] = waiting.splice(
      waiting.findIndex((item) => item.name === name),
      1,
    );
    if (!call) throw new Error(`${name} was not requested`);
    return call.answer;
  };
}

const key = opQuery("brands.list", {}).queryKey;

it("reads again what a write overtook", async () => {
  const next = stubOps();
  const loading = prefetchOp("brands.list", {});
  const answerOld = await next("brands.list");
  const writing = op("notifications.markRead", {});
  (await next("notifications.markRead"))({ unread: 0 });
  await writing;
  answerOld({ brands: ["old"] });
  (await next("brands.list"))({ brands: ["new"] });
  await loading;
  expect(queryClient.getQueryData(key)).toEqual({ brands: ["new"] });
  expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
});

it("shows what it has when writes never stop", async () => {
  const next = stubOps();
  const loading = prefetchOp("brands.list", {});
  for (const version of [1, 2, 3]) {
    const answer = await next("brands.list");
    const writing = op("notifications.markRead", {});
    (await next("notifications.markRead"))({ unread: 0 });
    await writing;
    answer({ brands: [version] });
  }
  await loading;
  expect(queryClient.getQueryData(key)).toEqual({ brands: [3] });
  expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
});

it("keeps a list stale when only its next page was read after a write", async () => {
  const next = stubOps();
  const { queryKey } = notificationList.options;
  const ids = Array.from({ length: 31 }, (_, index) => ({ id: `ntf_${index}` }));
  const loading = prefetchList(notificationList);
  (await next("notifications.list"))({ notifications: ids, unread: 1 });
  await loading;
  expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
  const writing = op("notifications.markRead", {});
  (await next("notifications.markRead"))({ unread: 0 });
  await writing;
  const observer = new InfiniteQueryObserver(queryClient, {
    ...notificationList.options,
    enabled: false,
  });
  const more = observer.fetchNextPage();
  (await next("notifications.list"))({ notifications: [], unread: 0 });
  expect((await more).data?.pages).toHaveLength(2);
  expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
});

it("treats loaded data as stale after a write that failed", async () => {
  const next = stubOps();
  const loading = prefetchOp("brands.list", {});
  (await next("brands.list"))({ brands: [] });
  await loading;
  const writing = op("notifications.markRead", {}).catch(() => undefined);
  (await next("notifications.markRead"))({ error: { code: "internal", message: "" } }, 500);
  await writing;
  expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
});

it("shows notifications as read while their marks are on the way", () => {
  const notification = (id: string, read_at: string | null) => ({
    ...{ id, read_at, kind: "sale" as const, title: id, body: "", url: "/payments" },
    ...{ amount: null, currency: null, created_at: "2026-01-01T00:00:00.000Z" },
  });
  const seen = "2026-01-02T00:00:00.000Z";
  // The unread count covers notifications beyond this page.
  const page = {
    unread: 5,
    notifications: [notification("a", null), notification("b", null), notification("c", seen)],
  };
  const unreadIds = (marks: Parameters<typeof withRead>[1]) => {
    const { unread, notifications } = withRead(page, marks);
    return [unread, notifications.filter(({ read_at }) => read_at === null).map(({ id }) => id)];
  };
  expect(unreadIds([])).toEqual([5, ["a", "b"]]);
  expect(unreadIds([{ notification: "a" }, { notification: "a" }])).toEqual([4, ["b"]]);
  expect(unreadIds([{ notification: "a" }, {}])).toEqual([0, []]);
  expect(withRead(page, [{}]).notifications[2]?.read_at).toBe(seen);
});
