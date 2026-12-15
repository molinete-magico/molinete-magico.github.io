// Writer V2 remains installable, but its application shell and content are online-only.
// Deliberately do not cache pages, API responses, media, or assets. IndexedDB is
// not touched here: older local recovery records remain available to the client.
// Activate updates immediately so an old installed PWA cannot keep serving an old client.
self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith('writer-v2-shell-'))
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});
