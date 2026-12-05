self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'CTWT Inbox',
    body: 'Nuevo mensaje en WhatsApp',
    url: '/dashboard/',
    conversationId: null,
    tag: 'ctwt-inbox',
  };

  if (event.data) {
    try {
      payload = Object.assign(payload, event.data.json());
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  const options = {
    body: payload.body,
    icon: '/dashboard/logo.png',
    badge: '/dashboard/logo.png',
    tag: payload.tag || (payload.conversationId ? `conv-${payload.conversationId}` : 'ctwt-inbox'),
    renotify: true,
    vibrate: [200, 100, 200],
    data: {
      url: payload.url || '/dashboard/',
      conversationId: payload.conversationId || null,
    },
  };

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/dashboard/';
  const conversationId = event.notification.data?.conversationId || null;

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windowClients) {
        if (client.url.includes('/dashboard')) {
          if (conversationId) {
            client.postMessage({ type: 'OPEN_CONVERSATION', conversationId });
          }
          return client.focus();
        }
      }

      return self.clients.openWindow(targetUrl);
    })()
  );
});
