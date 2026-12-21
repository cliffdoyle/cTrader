// Nova Terminal service worker: makes the terminal installable and shows web-push notifications (IFVG stages, trades,
// price alerts). No offline cache: the network always answers, so a deploy is visible at once.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch (err) {
    d = { title: "Nova Terminal", body: e.data ? e.data.text() : "" };
  }
  e.waitUntil(self.registration.showNotification(d.title || "Nova Terminal", {
    body: d.body || "",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    icon: "/app/icon-192.png",
    badge: "/app/icon-192.png",
    data: { url: d.url || "/app/" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "/app/";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) {
      if (c.url.includes("/app/")) {
        c.focus();
        return c.navigate(url);
      }
    }
    return self.clients.openWindow(url);
  }));
});
