self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

async function tellOpenTabs() {
  const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const tab of tabs) tab.postMessage({ type: "ownkey/notification" });
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {}
  const url = typeof payload.url === "string" && payload.url.startsWith("/") ? payload.url : "/";
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(payload.title || "Ownkey", {
        body: payload.body || "",
        tag: payload.tag || undefined,
        icon: "/icons/icon-192.png",
        data: { url },
      }),
      tellOpenTabs(),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((tabs) => {
      const tab = tabs.find((candidate) => "focus" in candidate);
      if (!tab) return self.clients.openWindow(target);
      return tab
        .navigate(target)
        .then((opened) => (opened ?? tab).focus())
        .catch(() => self.clients.openWindow(target));
    }),
  );
});
