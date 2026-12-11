self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', function () { /* sem cache: sempre dados atuais */ });

self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data.json(); } catch (err) { d = { title: 'Portaria', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Portaria', {
    body: d.body || '',
    tag: d.tag || 'portaria',
    renotify: true,
    requireInteraction: true,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    vibrate: [300, 150, 300, 150, 600],
    data: { url: d.url || '/admin' }
  }));
});

// se o navegador trocar a inscrição de avisos, registra a nova sozinho (sem precisar abrir o painel)
function b64(s) { var p = '='.repeat((4 - s.length % 4) % 4); var r = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); var a = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) a[i] = r.charCodeAt(i); return a; }
self.addEventListener('pushsubscriptionchange', function (e) {
  e.waitUntil(
    fetch('/api/push/key', { credentials: 'same-origin' }).then(function (r) { return r.json(); })
      .then(function (k) { return self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(k.key) }); })
      .then(function (sub) {
        return fetch('/api/push/subscribe', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub.toJSON()) });
      }).catch(function () {})
  );
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var alvo = (e.notification.data && e.notification.data.url) || '/admin';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (lista) {
    for (var i = 0; i < lista.length; i++) {
      if (new URL(lista[i].url).pathname === new URL(alvo, self.location.origin).pathname && 'focus' in lista[i]) return lista[i].focus();
    }
    return self.clients.openWindow(alvo);
  }));
});
