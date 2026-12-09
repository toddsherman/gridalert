// The site lives under /gridalert, which a plain script file can't import from lib/site.ts.
const BASE = '/gridalert';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function parsePayload(event) {
  const fallback = { title: 'GridAlert', body: '', url: `${BASE}/` };
  if (!event.data) return fallback;
  try {
    const parsed = event.data.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...fallback, ...parsed, title: parsed.title || fallback.title };
    }
    return { ...fallback, body: String(parsed ?? '') };
  } catch {
    return { ...fallback, body: event.data.text() };
  }
}

function isGridAlertUrl(href) {
  try {
    const u = new URL(href);
    return u.origin === self.location.origin && (u.pathname === BASE || u.pathname.startsWith(`${BASE}/`));
  } catch {
    return false;
  }
}

self.addEventListener('push', (event) => {
  const data = parsePayload(event);
  const actions = data.search ? [{ action: 'search', title: 'Search X' }] : [];
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: `${BASE}/app-icon/192`,
      data: { url: data.url, search: data.search },
      tag: data.title,
      requireInteraction: Boolean(data.urgent),
      actions,
    }),
  );
});

function resolveTarget(url) {
  try {
    return new URL(url || `${BASE}/`, self.location.origin).href;
  } catch {
    return new URL(`${BASE}/`, self.location.origin).href;
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { url, search } = event.notification.data ?? {};
  if (event.action === 'search' && search) {
    event.waitUntil(self.clients.openWindow(search));
    return;
  }
  const target = resolveTarget(url);
  event.waitUntil(
    (async () => {
      if (new URL(target).origin === self.location.origin) {
        const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const match = list.find((c) => c.url === target) ?? list.find((c) => isGridAlertUrl(c.url));
        if (match) {
          const client = match.url !== target && 'navigate' in match ? await match.navigate(target).catch(() => match) : match;
          if (client && 'focus' in client) return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })(),
  );
});
