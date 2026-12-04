// Service Worker：只负责「收到推送 → 弹通知」和「点通知 → 打开聊天」。
// 不拦截任何网络请求，所以不会让网页用到旧文件。

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "新消息";
  const options = {
    body: data.body || "",
    tag: data.id || "kandifu",
    data: { url: "./index.html#chat", kind: data.kind || "" },
  };
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, options);
      // 页面如果正开着，让它马上去收件箱取这条话。
      const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of list) client.postMessage({ type: "inbox" });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "./index.html";
  event.waitUntil(
    (async () => {
      const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of list) {
        if ("focus" in client) {
          client.postMessage({ type: "inbox" });
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    })(),
  );
});
