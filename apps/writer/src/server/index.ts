// Servidor local do Writer.
//
// Um app Hono enxuto que expõe:
//   - A interface (HTML/JS/CSS) em /  (cliente servido do disco)
//   - Uma API JSON que manipula content/ e executa Git
//
// Tudo roda na sua máquina; o Git é delegado ao Git CLI do sistema, que
// usa as credenciais já configuradas pelo usuário (SSH, gh auth,
// credential helper...). O Writer nunca armazena tokens de terceiros.

import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import path from 'node:path';
import { readFileSync, existsSync, readFile } from 'node:fs';
import {
  listPosts,
  readPost,
  readPostBanner,
  savePostBanner,
  removePostBanner,
  createPost,
  savePost,
  deletePost,
  duplicatePost,
  saveImage,
  readPostImage,
  readProjectImage,
  readProjectDocumentImage,
  listProjects,
  readProject,
  createProject,
  saveProject,
  saveProjectBanner,
  removeProjectBanner,
  saveProjectImage,
  readProjectDocument,
  createProjectDocument,
  saveProjectDocument,
  saveProjectProtection,
  saveProjectDocumentImage,
  saveDownloadAttachment,
} from './content.ts';
import { gitStatus, commit, push, canPush, pull } from './git.ts';
import type { PostMeta, ProjectDocumentKind, ProjectMeta, ProjectDocumentMeta } from '../shared/types.ts';
import { PORT, repoRoot, contentRoot, clientDir, setRepoRoot } from './fs.ts';

function clientAsset(filename: string, contentType: string) {
  const file = path.join(clientDir(), filename);
  if (!existsSync(file)) {
    throw new Error(
      `Cliente não compilado (falta ${file}). Rode \`npm run build:client\` no apps/writer.`,
    );
  }
  return new Response(readFileSync(file), {
    status: 200,
    headers: { 'Content-Type': contentType },
  });
}

const app = new Hono();

const writerPwaManifest = "{\n  \"id\": \"/v2\",\n  \"name\": \"Writer · Molinas\",\n  \"short_name\": \"Writer\",\n  \"description\": \"Biblioteca pessoal de escrita e publicação.\",\n  \"start_url\": \"/v2\",\n  \"scope\": \"/\",\n  \"display\": \"standalone\",\n  \"background_color\": \"#171b1c\",\n  \"theme_color\": \"#171b1c\",\n  \"icons\": [\n    {\n      \"src\": \"/writer-icon.svg\",\n      \"sizes\": \"any\",\n      \"type\": \"image/svg+xml\",\n      \"purpose\": \"any maskable\"\n    }\n  ]\n}";
const writerPwaIcon = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 512 512\">\n  <rect width=\"512\" height=\"512\" rx=\"104\" fill=\"#171b1c\"/>\n  <path d=\"M142 112h178l50 50v238H142z\" fill=\"none\" stroke=\"#d9dedb\" stroke-width=\"22\" stroke-linejoin=\"round\"/>\n  <path d=\"M320 112v58h54M190 232h132M190 284h132M190 336h88\" fill=\"none\" stroke=\"#81a89d\" stroke-width=\"20\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>\n</svg>";
const writerPwaServiceWorker = "const CACHE_NAME = 'writer-v2-shell-v2';\nconst SHELL_URLS = [\n  '/v2',\n  '/v2/client.js',\n  '/v2/client.css',\n  '/writer.webmanifest',\n  '/writer-icon.svg'\n];\n\nconst DATABASE_NAME = 'writer-v2-local';\n\nfunction assetKey(url) {\n  const normalized = new URL(url.href);\n  normalized.searchParams.delete('v');\n  normalized.searchParams.sort();\n  return normalized.href;\n}\n\nfunction openOfflineDatabase() {\n  return new Promise((resolve, reject) => {\n    const request = indexedDB.open(DATABASE_NAME);\n    request.onsuccess = () => resolve(request.result);\n    request.onerror = () => reject(request.error || new Error('IndexedDB indisponível'));\n  });\n}\n\nasync function readAsset(key) {\n  try {\n    const database = await openOfflineDatabase();\n    if (!database.objectStoreNames.contains('assets')) {\n      database.close();\n      return null;\n    }\n    const transaction = database.transaction('assets', 'readonly');\n    const request = transaction.objectStore('assets').get(key);\n    const result = await new Promise((resolve, reject) => {\n      request.onsuccess = () => resolve(request.result || null);\n      request.onerror = () => reject(request.error);\n    });\n    database.close();\n    return result;\n  } catch {\n    return null;\n  }\n}\n\nasync function storeAsset(key, response) {\n  const blob = await response.blob();\n  const contentType = response.headers.get('Content-Type') || blob.type || 'application/octet-stream';\n  const database = await openOfflineDatabase();\n  if (!database.objectStoreNames.contains('assets')) {\n    database.close();\n    return;\n  }\n  await new Promise((resolve, reject) => {\n    const transaction = database.transaction('assets', 'readwrite');\n    transaction.objectStore('assets').put({\n      key,\n      blob,\n      contentType,\n      size: blob.size,\n      cachedAt: Date.now()\n    });\n    transaction.oncomplete = resolve;\n    transaction.onerror = () => reject(transaction.error);\n    transaction.onabort = () => reject(transaction.error || new Error('Falha ao salvar asset local'));\n  });\n  database.close();\n}\n\nself.addEventListener('install', (event) => {\n  event.waitUntil((async () => {\n    const cache = await caches.open(CACHE_NAME);\n    await Promise.all(SHELL_URLS.map(async (url) => {\n      try {\n        const response = await fetch(url, { cache: 'reload' });\n        if (response.ok) await cache.put(url, response);\n      } catch {\n        // A partial shell is better than preventing the PWA from installing.\n      }\n    }));\n  })());\n});\n\n// Do not call skipWaiting(): a new build waits until existing Writer tabs close,\n// so an update cannot replace the app while a document is being edited.\nself.addEventListener('activate', (event) => {\n  event.waitUntil((async () => {\n    const keys = await caches.keys();\n    await Promise.all(keys\n      .filter((key) => key.startsWith('writer-v2-shell-') && key !== CACHE_NAME)\n      .map((key) => caches.delete(key)));\n    await self.clients.claim();\n  })());\n});\n\nself.addEventListener('fetch', (event) => {\n  const request = event.request;\n  if (request.method !== 'GET') return;\n\n  const url = new URL(request.url);\n  if (url.origin !== self.location.origin) return;\n\n  const isMediaRequest = url.pathname === '/api/post-image' ||\n    url.pathname === '/api/post-banner' ||\n    url.pathname === '/api/project-image' ||\n    url.pathname === '/api/project-document/image-file';\n  if (isMediaRequest) {\n    event.respondWith((async () => {\n      const key = assetKey(url);\n      try {\n        const response = await fetch(request);\n        if (response.ok) {\n          try { await storeAsset(key, response.clone()); } catch { /* binary cache is optional; preserve the network response */ }\n        }\n        return response;\n      } catch {\n        const cached = await readAsset(key);\n        if (cached) return new Response(cached.blob, {\n          status: 200,\n          headers: {\n            'Content-Type': cached.contentType || 'application/octet-stream',\n            'X-Content-Type-Options': 'nosniff',\n            'Cache-Control': 'no-store'\n          }\n        });\n        return new Response('Imagem ou arquivo não disponível offline.', {\n          status: 503,\n          headers: { 'Content-Type': 'text/plain; charset=utf-8' }\n        });\n      }\n    })());\n    return;\n  }\n\n  if (url.pathname === '/v2' && request.mode === 'navigate') {\n    event.respondWith((async () => {\n      try {\n        const response = await fetch(request);\n        if (response.ok) {\n          const cache = await caches.open(CACHE_NAME);\n          await cache.put('/v2', response.clone());\n        }\n        return response;\n      } catch {\n        return (await caches.match('/v2')) || new Response('Writer indisponível offline.', {\n          status: 503,\n          headers: { 'Content-Type': 'text/plain; charset=utf-8' }\n        });\n      }\n    })());\n    return;\n  }\n\n  if (SHELL_URLS.includes(url.pathname)) {\n    event.respondWith((async () => {\n      const cache = await caches.open(CACHE_NAME);\n      const cached = await cache.match(url.pathname);\n      if (cached) return cached;\n      try {\n        const response = await fetch(request);\n        if (response.ok) await cache.put(url.pathname, response.clone());\n        return response;\n      } catch {\n        return new Response('Recurso do Writer indisponível offline.', { status: 503 });\n      }\n    })());\n  }\n});\n";

app.get('/writer.webmanifest', (c) => c.body(writerPwaManifest, 200, {
  'Content-Type': 'application/manifest+json; charset=utf-8',
  'Cache-Control': 'no-cache',
}));
app.get('/writer-icon.svg', (c) => c.body(writerPwaIcon, 200, {
  'Content-Type': 'image/svg+xml; charset=utf-8',
  'Cache-Control': 'public, max-age=86400',
}));
app.get('/service-worker.js', (c) => c.body(writerPwaServiceWorker, 200, {
  'Content-Type': 'text/javascript; charset=utf-8',
  'Cache-Control': 'no-cache',
  'Service-Worker-Allowed': '/',
}));


// The Writer is a local desktop tool with filesystem and Git privileges.
// Never enable wildcard CORS here. Reject browser requests whose Origin is
// not the same loopback origin as the request Host (including simple form posts).
app.use('/api/*', async (c, next) => {
  const origin = c.req.header('origin');
  if (!origin) return next();

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return c.json({ error: 'Origem da requisição inválida.' }, 403);
  }

  const host = c.req.header('host') ?? new URL(c.req.url).host;
  const originHostname = parsedOrigin.hostname.replace('[', '').replace(']', '').toLowerCase();
  const isLoopback = originHostname === 'localhost' ||
    originHostname === '127.0.0.1' ||
    originHostname === '::1';
  const sameHost = parsedOrigin.host.toLowerCase() === host.toLowerCase();
  const isHttp = parsedOrigin.protocol === 'http:';

  if (!isLoopback || !sameHost || !isHttp) {
    return c.json({ error: 'Origem não autorizada para o Writer local.' }, 403);
  }
  await next();
});

// --- Página e estáticos -------------------------------------------------

function shellHtml(): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Meu Writer</title>
  <link rel="stylesheet" href="/client.css" />
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/client.js"></script>
  <script>
    // Pequenos aprimoramentos de interface que não precisam participar
    // do bundle principal do editor.
    window.addEventListener('DOMContentLoaded', () => {
      const toolbar = document.createElement('div');
      toolbar.className = 'editor-toolbar';
      toolbar.innerHTML = [
        '<span class="toolbar-label">FORMATAÇÃO</span>',
        '<button type="button" data-md="bold" title="Negrito (Ctrl+B)"><b>B</b></button>',
        '<button type="button" data-md="italic" title="Itálico (Ctrl+I)"><i>I</i></button>',
        '<button type="button" data-md="heading" title="Título">H</button>',
        '<button type="button" data-md="list" title="Lista">•</button>',
        '<button type="button" data-md="quote" title="Citação">❯</button>',
        '<button type="button" data-md="code" title="Código">&lt;/&gt;</button>',
        '<span class="toolbar-spacer"></span>',
        '<span class="toolbar-hint">Ctrl+S salva</span>',
        '<a href="/v2" class="writer-v2-entry" style="margin-left:12px;padding:4px 8px;border:1px solid var(--green-500);color:var(--green-300);text-decoration:none;font:12px var(--font-mono)">Testar novo Writer ↗</a>',
      ].join('');

      const paneLabel = document.querySelector('.pane-label');
      if (paneLabel) paneLabel.after(toolbar);

      const sendShortcut = (key) => {
        const editor = document.querySelector('.cm-content');
        if (!editor) return;
        editor.focus();
        editor.dispatchEvent(new KeyboardEvent('keydown', {
          key,
          code: key,
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
        }));
      };

      toolbar.querySelectorAll('[data-md]').forEach((button) => {
        button.addEventListener('click', () => {
          const action = button.getAttribute('data-md');
          if (action === 'bold') sendShortcut('b');
          else if (action === 'italic') sendShortcut('i');
          else if (action === 'heading') sendShortcut('1');
          else if (action === 'list') sendShortcut('l');
          else if (action === 'quote') sendShortcut('q');
          else if (action === 'code') sendShortcut(String.fromCharCode(96));
        });
      });
    });
  </script>
</body>
</html>`;
}

app.get('/', (c) => c.html(shellHtml()));
app.get('/client.js', (c) => {
  try {
    return clientAsset('main.js', 'text/javascript');
  } catch (err) {
    return c.text((err as Error).message, 500);
  }
});
app.get('/client.css', (c) => {
  try {
    return clientAsset('main.css', 'text/css');
  } catch (err) {
    return c.text((err as Error).message, 500);
  }
});

// Nova interface em paralelo: o Writer legado continua disponível em /.
app.get('/v2', (c) => c.html(`<!doctype html>
<html lang="pt-BR" data-writer-palette="site">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="dark light" />
  <meta name="theme-color" content="#171b1c" />
  <title>Writer · Biblioteca e editor</title>
  <link rel="manifest" href="/writer.webmanifest" />
  <link rel="icon" href="/writer-icon.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="/v2/client.css" />
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/v2/client.js"></script>
  <script>
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('/service-worker.js', { scope: '/' })
          .catch((error) => console.warn('[Writer PWA] Não foi possível registrar o Service Worker:', error));
      });
    }
  </script>
</body>
</html>`));
app.get('/v2/client.js', (c) => {
  try { return clientAsset('v2/main.js', 'text/javascript'); }
  catch (err) { return c.text((err as Error).message, 500); }
});
app.get('/v2/client.css', (c) => {
  try { return clientAsset('v2/main.css', 'text/css'); }
  catch (err) { return c.text((err as Error).message, 500); }
});

// --- Configuração -------------------------------------------------------

app.get('/api/settings', (c) =>
  c.json({ workspace: { root: repoRoot(), contentRoot: contentRoot() } }),
);

app.post('/api/workspace', async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as { path?: unknown };
    let target = typeof body.path === 'string' ? body.path : '';
    if (!target) {
      const pick = (globalThis as Record<string, unknown>).__writerWorkspacePicker;
      if (typeof pick === 'function') {
        target = String(await (pick as () => Promise<unknown>)());
      }
    }
    if (!target) return c.json({ ok: false, error: 'Nenhuma pasta informada.' }, 400);
    const root = setRepoRoot(target);
    return c.json({ ok: true, root, contentRoot: contentRoot() });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 400);
  }
});

// --- Conteúdo -------------------------------------------------------------


app.get('/api/posts', async (c) => c.json(await listPosts()));

app.get('/api/post-image', async (c) => {
  try {
    const image = await readPostImage(c.req.query('post') ?? '', c.req.query('name') ?? '');
    return new Response(new Uint8Array(image.buffer), { status: 200, headers: { 'Content-Type': image.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  } catch (err) { return c.json({ error: (err as Error).message }, 404); }
});

app.get('/api/project-image', async (c) => {
  try {
    const image = await readProjectImage(c.req.query('project') ?? '', c.req.query('name') ?? '');
    return new Response(new Uint8Array(image.buffer), { status: 200, headers: { 'Content-Type': image.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  } catch (err) { return c.json({ error: (err as Error).message }, 404); }
});

app.get('/api/project-document/image-file', async (c) => {
  const kind = c.req.query('kind') ?? '';
  if (!['document', 'chapter', 'supplement'].includes(kind)) return c.json({ error: 'Tipo de documento inválido.' }, 400);
  try {
    const image = await readProjectDocumentImage(c.req.query('project') ?? '', kind as ProjectDocumentKind, c.req.query('id') ?? '', c.req.query('name') ?? '');
    return new Response(new Uint8Array(image.buffer), { status: 200, headers: { 'Content-Type': image.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  } catch (err) { return c.json({ error: (err as Error).message }, 404); }
});

// --- Projetos ------------------------------------------------------------

app.get('/api/projects', async (c) => {
  try {
    return c.json(await listProjects());
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.get('/api/project/:id', async (c) => {
  try {
    return c.json(await readProject(c.req.param('id')));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post('/api/project', async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as { title?: unknown; type?: unknown };
    const type = body.type === 'rpg' ? 'rpg' : 'story';
    return c.json(await createProject(String(body.title ?? 'Novo projeto'), type), 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post('/api/project/:id/image', async (c) => {
  try {
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) return c.json({ error: 'Escolha uma imagem.' }, 400);
    if (!file.type.startsWith('image/')) return c.json({ error: 'O arquivo precisa ser uma imagem.' }, 400);
    if (file.size === 0 || file.size > 15 * 1024 * 1024) return c.json({ error: 'A imagem deve ter até 15 MB.' }, 400);
    const name = await saveProjectImage(c.req.param('id'), file.name, Buffer.from(await file.arrayBuffer()));
    return c.json({ name, alt: path.basename(name, path.extname(name)) }, 201);
  } catch (err) { return c.json({ error: (err as Error).message }, 400); }
});

app.delete('/api/project/:id/banner', async (c) => {
  try {
    await removeProjectBanner(c.req.param('id'));
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post('/api/project/:id/banner', async (c) => {
  try {
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) return c.json({ error: 'Escolha uma imagem para o banner.' }, 400);
    if (!file.type.startsWith('image/')) return c.json({ error: 'O arquivo precisa ser uma imagem.' }, 400);
    if (file.size > 15 * 1024 * 1024) return c.json({ error: 'A imagem deve ter até 15 MB.' }, 400);

    const cover = await saveProjectBanner(
      c.req.param('id'),
      file.name,
      Buffer.from(await file.arrayBuffer()),
    );
    return c.json({ cover }, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post('/api/project/save', async (c) => {
  try {
    const body = (await c.req.json()) as {
      id?: unknown;
      file?: ProjectMeta;
      body?: unknown;
    };
    if (typeof body.id !== 'string' || !body.file) {
      return c.json({ error: 'Projeto ou metadados ausentes.' }, 400);
    }
    return c.json(await saveProject(body.id, body.file, String(body.body ?? '')));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.get('/api/project-document', async (c) => {
  try {
    const project = c.req.query('project') ?? '';
    const kind = c.req.query('kind') ?? 'document';
    const id = c.req.query('id') ?? 'document';
    if (!['document', 'chapter', 'supplement'].includes(kind)) {
      return c.json({ error: 'Tipo de documento inválido.' }, 400);
    }
    return c.json(await readProjectDocument(project, kind as ProjectDocumentKind, id));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post('/api/project-document', async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as {
      projectId?: unknown;
      kind?: unknown;
      title?: unknown;
    };
    if (typeof body.projectId !== 'string' || !['chapter', 'supplement'].includes(String(body.kind))) {
      return c.json({ error: 'Projeto ou tipo de documento inválido.' }, 400);
    }
    return c.json(
      await createProjectDocument(
        body.projectId,
        body.kind as 'chapter' | 'supplement',
        String(body.title ?? ''),
      ),
      201,
    );
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post('/api/project-document/image', async (c) => {
  try {
    const form = await c.req.formData();
    const file = form.get('file');
    const projectId = String(form.get('projectId') ?? '');
    const kind = String(form.get('kind') ?? '');
    const id = String(form.get('id') ?? '');
    if (!(file instanceof File)) return c.json({ error: 'Escolha uma imagem.' }, 400);
    if (!file.type.startsWith('image/')) return c.json({ error: 'O arquivo precisa ser uma imagem.' }, 400);
    if (file.size === 0 || file.size > 15 * 1024 * 1024) return c.json({ error: 'A imagem deve ter até 15 MB.' }, 400);
    if (!projectId || !['document', 'chapter', 'supplement'].includes(kind) || !id) {
      return c.json({ error: 'Projeto ou documento inválido.' }, 400);
    }
    const name = await saveProjectDocumentImage(
      projectId, kind as ProjectDocumentKind, id, file.name,
      Buffer.from(await file.arrayBuffer()),
    );
    return c.json({ name, alt: path.basename(name, path.extname(name)) }, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});


app.post('/api/project/protection', async (c) => {
  try {
    const body = await c.req.json() as {
      projectId?: unknown;
      access?: unknown;
      documents?: Array<{ kind?: unknown; id?: unknown; file?: ProjectDocumentMeta; body?: unknown }>;
    };
    if (typeof body.projectId !== 'string' || !Array.isArray(body.documents)) {
      return c.json({ error: 'Projeto ou lista de documentos ausente.' }, 400);
    }
    const access = body.access === null ? null
      : body.access && typeof body.access === 'object' ? body.access as Record<string, unknown>
      : undefined;
    if (access === undefined) return c.json({ error: 'Metadados de proteção inválidos.' }, 400);
    const documents = body.documents.map((doc) => {
      if (!['document', 'chapter', 'supplement'].includes(String(doc.kind)) || typeof doc.id !== 'string' || !doc.file) {
        throw new Error('Um dos documentos possui metadados inválidos.');
      }
      return { kind: doc.kind as ProjectDocumentKind, id: doc.id, file: doc.file, body: String(doc.body ?? '') };
    });
    return c.json(await saveProjectProtection(body.projectId, access, documents));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post('/api/project-document/save', async (c) => {
  try {
    const body = (await c.req.json()) as {
      projectId?: unknown;
      kind?: unknown;
      id?: unknown;
      file?: ProjectDocumentMeta;
      body?: unknown;
    };
    if (
      typeof body.projectId !== 'string' ||
      typeof body.id !== 'string' ||
      !['document', 'chapter', 'supplement'].includes(String(body.kind)) ||
      !body.file
    ) {
      return c.json({ error: 'Documento ou metadados ausentes.' }, 400);
    }
    return c.json(
      await saveProjectDocument(
        body.projectId,
        body.kind as ProjectDocumentKind,
        body.id,
        body.file,
        String(body.body ?? ''),
      ),
    );
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});


app.get('/api/post/:id', async (c) => {
  try {
    return c.json(await readPost(c.req.param('id')));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});


// O id vai por query string para não depender do encoding de ':' ou
// outros caracteres presentes no slug gerado pelo Writer.
app.get('/api/post-banner', async (c) => {
  try {
    const id = c.req.query('post');
    if (!id) return c.json({ error: 'Post não informado.' }, 400);

    const banner = await readPostBanner(id);

    return new Response(new Uint8Array(banner.buffer), {
      status: 200,
      headers: {
        'Content-Type': banner.contentType,
        'Cache-Control': 'no-store',
        'X-Writer-Banner': banner.name,
      },
    });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post('/api/post', async (c) => {
  const { title } = await c.req.json();
  return c.json(await createPost(String(title ?? 'Sem título')), 201);
});

app.post('/api/post/save', async (c) => {
  const { id, file, body, changeDate } = await c.req.json();
  try {
    return c.json(await savePost(id, file, body, Boolean(changeDate)));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.post('/api/post/delete', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { id?: unknown };
  const id = typeof body.id === 'string' ? body.id : '';
  if (!id) return c.json({ error: 'Nenhum post informado.' }, 400);
  try {
    await deletePost(id);
    const subject = await commit(`post: delete ${id}`);
    await push();
    return c.json({ ok: true, subject });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 500);
  }
});

app.post('/api/post/duplicate', async (c) => {
  const { id } = await c.req.json();
  return c.json(await duplicatePost(String(id)), 201);
});

app.delete('/api/post/:id/banner', async (c) => {
  try {
    await removePostBanner(c.req.param('id'));
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post('/api/post/:id/banner', async (c) => {
  try {
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) return c.json({ error: 'Escolha uma imagem para o banner.' }, 400);
    if (!file.type.startsWith('image/')) return c.json({ error: 'O arquivo precisa ser uma imagem.' }, 400);
    if (file.size === 0 || file.size > 15 * 1024 * 1024) {
      return c.json({ error: 'A imagem deve ter até 15 MB.' }, 400);
    }

    const name = await savePostBanner(
      c.req.param('id'),
      file.name,
      Buffer.from(await file.arrayBuffer()),
    );
    return c.json({ name }, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post('/api/post/:id/image', async (c) => {
  try {
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) return c.json({ error: 'Escolha uma imagem.' }, 400);
    if (!file.type.startsWith('image/')) return c.json({ error: 'O arquivo precisa ser uma imagem.' }, 400);
    if (file.size === 0 || file.size > 15 * 1024 * 1024) return c.json({ error: 'A imagem deve ter até 15 MB.' }, 400);
    const name = await saveImage(c.req.param('id'), file.name, Buffer.from(await file.arrayBuffer()));
    return c.json({ name, alt: path.basename(name, path.extname(name)) }, 201);
  } catch (err) { return c.json({ error: (err as Error).message }, 400); }
});


app.post('/api/attachment', async (c) => {
  try {
    const form = await c.req.formData();
    const file = form.get('file');
    const scope = String(form.get('scope') ?? '');
    const id = String(form.get('id') ?? '');
    const projectId = String(form.get('projectId') ?? '');
    const kind = String(form.get('kind') ?? 'document') as ProjectDocumentKind;
    if (!(file instanceof File)) return c.json({ error: 'Escolha um arquivo para anexar.' }, 400);
    if (!['post', 'project', 'document'].includes(scope) || !id) return c.json({ error: 'Documento de destino inválido.' }, 400);
    if (file.size === 0 || file.size > 25 * 1024 * 1024) return c.json({ error: 'O arquivo deve ter até 25 MB.' }, 413);
    if (scope === 'document' && (!projectId || !['document', 'chapter', 'supplement'].includes(kind))) {
      return c.json({ error: 'Projeto ou documento inválido.' }, 400);
    }
    const saved = await saveDownloadAttachment(scope as 'post' | 'project' | 'document', id, file.name, Buffer.from(await file.arrayBuffer()), projectId, kind);
    return c.json(saved, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

// --- Git ------------------------------------------------------------------

app.get('/api/git/status', async (c) => c.json(await gitStatus()));

app.post('/api/git/commit', async (c) => {
  try {
    const { message } = await c.req.json();
    const subject = await commit(typeof message === 'string' ? message : '');
    return c.json({ ok: true, subject });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 500);
  }
});

app.post('/api/git/push', async (c) => {
  try {
    return c.json({ ok: true, output: await push() });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 501);
  }
});

app.post('/api/git/pull', async (c) => {
  try {
    return c.json({ ok: true, output: await pull() });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 501);
  }
});

app.post('/api/git/check', async (c) => c.json(await canPush()));

// --- Publicação -----------------------------------------------------------

app.post('/api/publish', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    id?: unknown;
    file?: unknown;
    body?: unknown;
    changeDate?: unknown;
  };
  const id = typeof body.id === 'string' ? body.id : '';
  try {
    await savePost(
      id,
      {
        ...(body.file as Record<string, unknown>),
        draft: false,
      } as unknown as PostMeta,
      String(body.body ?? ''),
      Boolean(body.changeDate),
    );
    const file = (body.file as { title?: unknown }) ?? {};
    const subject = await commit(`post: ${String(file.title ?? id)}`);
    await push();
    return c.json({ ok: true, subject });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 500);
  }
});

export { app };

export async function startWriterServer(
  opts: { port?: number; repoRoot?: string } = {},
) {
  if (opts.repoRoot) setRepoRoot(opts.repoRoot);
  const port = opts.port ?? PORT;
  const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, (info) => {
    console.log(`\n  ✍  Writer rodando em http://localhost:${info.port}`);
    console.log(`  Conteúdo: ${contentRoot()}\n`);
  });
  return server;
}

export default app;