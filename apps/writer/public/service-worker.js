const CACHE_NAME = 'writer-v2-shell-v3';
const SHELL_URLS = [
  '/v2',
  '/v2/',
  '/v2/client.js',
  '/v2/client.css',
  '/writer.webmanifest',
  '/writer-icon.svg'
];

const DATABASE_NAME = 'writer-v2-local';

function assetKey(url) {
  const normalized = new URL(url.href);
  normalized.searchParams.delete('v');
  normalized.searchParams.sort();
  return normalized.href;
}

const DATABASE_VERSION = 2;
const OFFLINE_STORES = [
  ['catalog', 'key'],
  ['documents', 'key'],
  ['assets', 'key'],
  ['operations', 'id'],
  ['trash', 'id'],
  ['meta', 'key'],
  ['recovery', 'key']
];

function openOfflineDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const [name, keyPath] of OFFLINE_STORES) {
        if (!database.objectStoreNames.contains(name)) {
          database.createObjectStore(name, { keyPath });
        }
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error || new Error('IndexedDB indisponível'));
    request.onblocked = () => reject(new Error('Feche outras abas do Writer para atualizar o armazenamento offline.'));
  });
}

async function readAsset(key) {
  try {
    const database = await openOfflineDatabase();
    if (!database.objectStoreNames.contains('assets')) {
      database.close();
      return null;
    }
    const transaction = database.transaction('assets', 'readonly');
    const request = transaction.objectStore('assets').get(key);
    const result = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
    database.close();
    return result;
  } catch {
    return null;
  }
}

async function storeAsset(key, response) {
  const blob = await response.blob();
  const contentType = response.headers.get('Content-Type') || blob.type || 'application/octet-stream';
  const database = await openOfflineDatabase();
  if (!database.objectStoreNames.contains('assets')) {
    database.close();
    return;
  }
  await new Promise((resolve, reject) => {
    const transaction = database.transaction('assets', 'readwrite');
    transaction.objectStore('assets').put({
      key,
      blob,
      contentType,
      size: blob.size,
      cachedAt: Date.now()
    });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Falha ao salvar asset local'));
  });
  database.close();
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(SHELL_URLS.map(async (url) => {
      try {
        const response = await fetch(url, { cache: 'reload' });
        if (response.ok) await cache.put(url, response);
      } catch {
        // A partial shell is better than preventing the PWA from installing.
      }
    }));
  })());
});

// Do not call skipWaiting(): a new build waits until existing Writer tabs close,
// so an update cannot replace the app while a document is being edited.
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith('writer-v2-shell-') && key !== CACHE_NAME)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const isMediaRequest = url.pathname === '/api/post-image' ||
    url.pathname === '/api/post-banner' ||
    url.pathname === '/api/project-image' ||
    url.pathname === '/api/project-document/image-file';
  if (isMediaRequest) {
    event.respondWith((async () => {
      const key = assetKey(url);
      try {
        const response = await fetch(request);
        if (response.ok) {
          try { await storeAsset(key, response.clone()); } catch { /* binary cache is optional; preserve the network response */ }
        }
        return response;
      } catch {
        const cached = await readAsset(key);
        if (cached) return new Response(cached.blob, {
          status: 200,
          headers: {
            'Content-Type': cached.contentType || 'application/octet-stream',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store'
          }
        });
        return new Response('Imagem ou arquivo não disponível offline.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    })());
    return;
  }

  if ((url.pathname === '/v2' || url.pathname === '/v2/') && request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(url.pathname, response.clone());
        }
        return response;
      } catch {
        return (await caches.match(url.pathname)) || await caches.match(url.pathname === '/v2/' ? '/v2' : '/v2/') || new Response('Writer indisponível offline.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    })());
    return;
  }

  if (SHELL_URLS.includes(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      // While online, prefer the deployed shell so installed PWAs do not keep
      // running an older client bundle indefinitely. Keep the last good copy
      // for offline use; never touch the IndexedDB queue or document stores.
      try {
        const response = await fetch(request, { cache: 'no-store' });
        if (response.ok) {
          await cache.put(url.pathname, response.clone());
          return response;
        }
        const cached = await cache.match(url.pathname);
        return cached || response;
      } catch {
        const cached = await cache.match(url.pathname);
        return cached || new Response('Recurso do Writer indisponível offline.', { status: 503 });
      }
    })());
  }
});
