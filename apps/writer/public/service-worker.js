// Writer V2 remains installable, but its application shell and content are online-only.
// Deliberately do not cache pages, API responses, media, or assets. IndexedDB is
// not touched here: older local recovery records remain available to the client.
self.addEventListener('install', () => {
  // Let the browser activate the worker after existing Writer tabs are closed.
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
