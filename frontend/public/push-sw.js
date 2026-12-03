// Push-only service worker: shows the notification and tells open tabs so
// they can ring the in-page alarm. No fetch handler, no caching.
self.addEventListener('push', (event) => {
  let p = {};
  try {
    p = event.data ? event.data.json() : {};
  } catch (e) {
    p = {};
  }
  const title = p.title || 'GeoAlert';
  const url = p.url || '/';
  const work = Promise.all([
    self.registration.showNotification(title, {
      body: p.body,
      tag: p.tag,
      renotify: Boolean(p.renotify),
      requireInteraction: Boolean(p.require_interaction),
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url, alarm: p.alarm || null },
    }),
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((list) => {
        list.forEach((c) =>
          c.postMessage({ type: 'geoalert-alarm', alarm: p.alarm, title, body: p.body, url })
        );
      }),
  ]);
  event.waitUntil(work);
});

// A link from the server is only followed on this site; anything else goes home.
function safeUrl(raw) {
  const home = self.location.origin + '/';
  try {
    const u = new URL(raw || '/', self.location.origin);
    return u.origin === self.location.origin ? u.href : home;
  } catch (e) {
    return home;
  }
}

// The page a tap opens is told which alarm this was (?alarm_seen=<key>): it
// was seen on the lock screen, so that page must not ring it again.
function withSeenKey(url, alarm) {
  const key = alarm && typeof alarm.key === 'string' ? alarm.key : '';
  if (!key) return url;
  const hashAt = url.indexOf('#');
  const base = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : url.slice(hashAt);
  const sep = base.indexOf('?') === -1 ? '?' : '&';
  return safeUrl(base + sep + 'alarm_seen=' + encodeURIComponent(key) + hash);
}

// A tapped or swiped-away alert has been seen on this device: the server sends
// it no more reminders. Only an alert's key ('<zone id>:<severity>'); no cookies,
// so a signed-in session's CSRF check doesn't apply. Never fails the event.
const ALERT_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(Red|Orange|Green)$/;
function markSeen(alarm) {
  const key = alarm && typeof alarm.key === 'string' ? alarm.key : '';
  if (!ALERT_KEY.test(key)) return Promise.resolve();
  return Promise.resolve()
    .then(() => self.registration.pushManager.getSubscription())
    .then((sub) => sub && self.fetch('/api/push/subscriptions/seen/', {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint, keys: [key] }),
    }))
    .catch(() => undefined);
}

self.addEventListener('notificationclose', (event) => {
  const data = event.notification.data || {};
  event.waitUntil(markSeen(data.alarm));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = safeUrl(data.url);
  const opened = withSeenKey(url, data.alarm);
  const seen = markSeen(data.alarm);
  event.waitUntil(Promise.all([seen,
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((list) => {
        const mine = list.find((c) => c.url && c.url.indexOf(self.location.origin) === 0);
        if (mine) {
          return mine.focus().then((c) => {
            const target = c || mine;
            return target.url !== url && target.navigate ? target.navigate(opened) : undefined;
          });
        }
        return self.clients.openWindow(opened);
      }),
  ]));
});
