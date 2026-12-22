const OFFLINE_CACHE = 'chores-offline-v1';
const OFFLINE_URL = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(OFFLINE_CACHE)
      .then((cache) => cache.add(OFFLINE_URL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== OFFLINE_CACHE).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

// Minimal offline fallback for navigation only. Never cache authenticated HTML.
self.addEventListener('fetch', (event) => {
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE_URL)));
  }
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Chores', body: event.data?.text() || '' };
  }

  const title = data.title || 'Chores';
  const options = {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-72.png',
    tag: data.tag || undefined,
    renotify: Boolean(data.renotify),
    requireInteraction: Boolean(data.requireInteraction),
    vibrate: Array.isArray(data.vibrate) ? data.vibrate : undefined,
    actions: Array.isArray(data.actions) ? data.actions : [],
    data: data.data || { url: '/me' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const payloadData = event.notification.data || {};
  const action = event.action;

  if (action === 'done' && payloadData.occurrenceId) {
    event.waitUntil(
      fetch(`/api/occurrences/${payloadData.occurrenceId}/done`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ via: 'notification' }),
      })
        .then(async (res) => {
          if (res.status === 401) {
            return self.clients.openWindow('/login');
          }
          if (res.ok) {
            const json = await res.json();
            const isQc = json.occurrence?.status === 'pending_approval';
            return self.registration.showNotification(isQc ? '👀 Sent for check' : '🎉 Done', {
              body: json.occurrence?.title || '',
              icon: '/icons/icon-192.png',
              tag: `ack-${payloadData.occurrenceId}`,
            });
          }
          return self.clients.openWindow(payloadData.url || '/me');
        })
        .catch(() => self.clients.openWindow(payloadData.url || '/me'))
    );
    return;
  }

  if (action === 'approve' && payloadData.occurrenceId) {
    event.waitUntil(
      fetch(`/api/occurrences/${payloadData.occurrenceId}/approve`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
        .then((res) => {
          if (res.status === 401) {
            return self.clients.openWindow('/login');
          }
          if (res.ok) {
            return self.registration.showNotification('✅ Approved', {
              icon: '/icons/icon-192.png',
              tag: `ack-approve-${payloadData.occurrenceId}`,
            });
          }
          return self.clients.openWindow(payloadData.url || '/admin');
        })
        .catch(() => self.clients.openWindow(payloadData.url || '/admin'))
    );
    return;
  }

  if ((action === 'test_yes' || action === 'test_no') && payloadData.testPushId) {
    const responseVal = action === 'test_yes' ? 'yes' : 'no';
    event.waitUntil(
      fetch(`/api/push/tests/${payloadData.testPushId}/respond`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response: responseVal, via: 'notification' }),
      })
        .then((res) => {
          if (res.status === 401) {
            return self.clients.openWindow(
              `/login?next=${encodeURIComponent(payloadData.url || '/me')}`
            );
          }
          if (res.ok) {
            return self.registration
              .getNotifications({ tag: `test-push-${payloadData.testPushId}` })
              .then((notifications) => {
                for (const n of notifications) n.close();
              });
          }
          return self.clients.openWindow(payloadData.url || '/me');
        })
        .catch(() => self.clients.openWindow(payloadData.url || '/me'))
    );
    return;
  }

  const targetUrl = payloadData.url || '/me';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
