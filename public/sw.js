self.addEventListener("notificationclick", (event) => {
  const chatId = Number(event.notification.data?.chatId);
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows.find((item) => new URL(item.url).origin === self.location.origin);
    if (client) {
      await client.focus();
      if (Number.isSafeInteger(chatId) && chatId > 0) {
        client.postMessage({ type: "open-chat", chatId });
      }
      return;
    }
    await self.clients.openWindow("/");
  })());
});
