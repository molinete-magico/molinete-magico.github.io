import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import yaml from 'js-yaml';
import type {
  Post,
  PostListItem,
  PostMeta,
  Project,
  ProjectDocument,
  ProjectDocumentKind,
  ProjectDocumentListItem,
  ProjectDocumentMeta,
  ProjectListItem,
  ProjectMeta,
} from '../shared/types.ts';
import {
  GitHubApiError,
  GitHubAppProvider,
  githubRepositoryConfigFromEnv,
  validateRepositoryPath,
  type GitSnapshot,
} from './github-app-provider.js';

const SESSION_COOKIE = '__Host-writer_session';
const STATE_COOKIE = '__Host-writer_oauth_state';
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const OAUTH_STATE_TTL_SECONDS = 10 * 60;

type SessionPayload = { login: string; id: number; iat: number; exp: number };
type ParsedMarkdown = { body: string; data: Record<string, unknown> };

let cachedProvider: GitHubAppProvider | null = null;

function provider(): GitHubAppProvider {
  if (!cachedProvider) cachedProvider = new GitHubAppProvider(githubRepositoryConfigFromEnv());
  return cachedProvider;
}

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('A variável de ambiente ' + name + ' não foi configurada.');
  return value;
}

function sessionSecret(): string {
  const value = env('WRITER_SESSION_SECRET');
  if (value.length < 32) throw new Error('WRITER_SESSION_SECRET precisa ter pelo menos 32 caracteres.');
  return value;
}

function appOrigin(): string {
  const configured = new URL(env('WRITER_APP_ORIGIN'));
  const isLocalHttp = configured.protocol === 'http:' &&
    (configured.hostname === 'localhost' || configured.hostname === '127.0.0.1');
  if (configured.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('WRITER_APP_ORIGIN precisa usar HTTPS em produção.');
  }
  if (configured.username || configured.password || configured.pathname !== '/' || configured.search || configured.hash) {
    throw new Error('WRITER_APP_ORIGIN deve conter somente a origem, sem caminho ou credenciais.');
  }
  return configured.origin;
}

function signedValue(value: string): string {
  const payload = Buffer.from(value, 'utf8').toString('base64url');
  const signature = createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return payload + '.' + signature;
}

function verifySignedValue(value: string | undefined): string | null {
  if (!value) return null;
  const [payload, suppliedSignature] = value.split('.');
  if (!payload || !suppliedSignature) return null;
  const expected = createHmac('sha256', sessionSecret()).update(payload).digest();
  let actual: Buffer;
  try { actual = Buffer.from(suppliedSignature, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try { return Buffer.from(payload, 'base64url').toString('utf8'); } catch { return null; }
}

function readSession(request: Request): SessionPayload | null {
  const rawCookie = request.headers.get('cookie') ?? '';
  const match = rawCookie.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(SESSION_COOKIE + '='));
  const signed = match?.slice(SESSION_COOKIE.length + 1);
  const raw = verifySignedValue(signed);
  if (!raw) return null;
  try {
    const session = JSON.parse(raw) as SessionPayload;
    if (
      typeof session.login !== 'string' ||
      typeof session.id !== 'number' ||
      typeof session.exp !== 'number' ||
      session.exp <= Math.floor(Date.now() / 1000)
    ) return null;
    if (session.login.toLowerCase() !== env('WRITER_ALLOWED_GITHUB_USER').toLowerCase()) return null;
    return session;
  } catch {
    return null;
  }
}

function parseMarkdown(text: string): ParsedMarkdown {
  const source = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const opening = /^---[ \t]*\r?\n/.exec(source);
  if (!opening) return { body: source.trim(), data: {} };
  const closingPattern = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/gm;
  closingPattern.lastIndex = opening[0].length;
  const closing = closingPattern.exec(source);
  if (!closing) return { body: source.trim(), data: {} };
  const parsed = yaml.load(source.slice(opening[0].length, closing.index));
  const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
  return { body: source.slice(closing.index + closing[0].length).trim(), data };
}

function renderMarkdown(meta: Record<string, unknown>, body: string): string {
  return `---\n${yaml.dump(meta, { lineWidth: 90 }).trimEnd()}\n---\n\n${body.trim()}\n`;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function safePostId(id: string): string {
  if (
    !id || id.trim() !== id || id === '.' || id === '..' ||
    id.includes('/') || id.includes('\\') || id.includes('\0') ||
    id.length > 120
  ) throw new Error('Identificador de post inválido.');
  return id;
}

function safeProjectId(id: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,100}$/.test(id)) throw new Error('Identificador de projeto inválido.');
  return id;
}

function safeDocumentId(id: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,100}$/.test(id)) throw new Error('Identificador de documento inválido.');
  return id;
}

function postMeta(data: Record<string, unknown>, id: string): PostMeta {
  return {
    title: stringOr(data.title, id),
    description: typeof data.description === 'string' ? data.description : '',
    pubDate: stringOr(data.pubDate, ''),
    tags: Array.isArray(data.tags) ? data.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    draft: Boolean(data.draft),
    ...(typeof data.updatedDate === 'string' ? { updatedDate: data.updatedDate } : {}),
    ...(typeof data.bannerPosition === 'string' ? { bannerPosition: data.bannerPosition } : {}),
    ...(data.bannerFit === 'fill' ? { bannerFit: 'fill' as const } : {}),
  };
}

function projectMeta(data: Record<string, unknown>, id: string): ProjectMeta {
  return {
    ...data,
    title: stringOr(data.title, id),
    type: data.type === 'rpg' ? 'rpg' : 'story',
    description: typeof data.description === 'string' ? data.description : '',
    published: typeof data.published === 'boolean' ? data.published : false,
    showHomepage: typeof data.showHomepage === 'boolean' ? data.showHomepage : true,
    order: typeof data.order === 'number' ? data.order : 0,
    ...(typeof data.cover === 'string' ? { cover: data.cover } : {}),
    ...(typeof data.bannerPosition === 'string' ? { bannerPosition: data.bannerPosition } : {}),
  };
}

function documentMeta(data: Record<string, unknown>, id: string): ProjectDocumentMeta {
  return {
    ...data,
    title: stringOr(data.title, id || 'Documento principal'),
    published: typeof data.published === 'boolean' ? data.published : true,
    order: typeof data.order === 'number' ? data.order : 0,
  };
}

function postPath(snapshot: GitSnapshot, idValue: string): string {
  const id = safePostId(idValue);
  const flat = 'content/posts/' + id + '.md';
  const folder = 'content/posts/' + id + '/index.md';
  if (snapshot.byPath.has(flat)) return flat;
  if (snapshot.byPath.has(folder)) return folder;
  throw new Error('Post não encontrado: ' + id);
}

function projectPath(snapshot: GitSnapshot, idValue: string): string {
  const id = safeProjectId(idValue);
  const file = 'content/projects/' + id + '/project.md';
  if (!snapshot.byPath.has(file)) throw new Error('Projeto não encontrado: ' + id);
  return file;
}

function documentPath(
  snapshot: GitSnapshot,
  projectIdValue: string,
  kindValue: string,
  idValue: string,
): string {
  const projectId = safeProjectId(projectIdValue);
  if (!['document', 'chapter', 'supplement'].includes(kindValue)) throw new Error('Tipo de documento inválido.');
  const kind = kindValue as ProjectDocumentKind;
  if (kind === 'document') {
    if (idValue && idValue !== 'document') throw new Error('Identificador inválido para o documento principal.');
    const file = 'content/projects/' + projectId + '/document.md';
    if (!snapshot.byPath.has(file)) throw new Error('Documento principal não encontrado.');
    return file;
  }
  const id = safeDocumentId(idValue);
  const folder = kind === 'chapter' ? 'chapters' : 'supplements';
  const file = 'content/projects/' + projectId + '/' + folder + '/' + id + '.md';
  if (!snapshot.byPath.has(file)) throw new Error('Documento não encontrado.');
  return file;
}

async function readPost(
  gh: GitHubAppProvider,
  snapshot: GitSnapshot,
  idValue: string,
): Promise<Post> {
  const id = safePostId(idValue);
  const path = postPath(snapshot, id);
  const file = await gh.readFile(path, snapshot);
  if (!file) throw new Error('Post não encontrado.');
  const parsed = parseMarkdown(file.text);
  return { id, path, body: parsed.body, file: postMeta(parsed.data, id), _sha: file.sha } as Post;
}

async function readProjectDocuments(
  gh: GitHubAppProvider,
  snapshot: GitSnapshot,
  projectId: string,
): Promise<ProjectDocumentListItem[]> {
  const base = 'content/projects/' + safeProjectId(projectId) + '/';
  const paths = snapshot.entries.map((entry) => entry.path).filter((path) =>
    path.startsWith(base) &&
    (path === base + 'document.md' ||
      /^content\/projects\/[^/]+\/(?:chapters|supplements)\/[^/]+\.md$/.test(path)),
  );

  const rows = await Promise.all(paths.map(async (path): Promise<ProjectDocumentListItem | null> => {
    const file = await gh.readFile(path, snapshot);
    if (!file) return null;
    const idPart = path.split('/').pop()!.replace(/\.md$/, '');
    const kind: ProjectDocumentKind = path.endsWith('/document.md')
      ? 'document'
      : path.includes('/chapters/')
        ? 'chapter'
        : 'supplement';
    const id = kind === 'document' ? 'document' : idPart;
    const parsed = parseMarkdown(file.text);
    const meta = documentMeta(parsed.data, id);
    return {
      id,
      kind,
      title: meta.title,
      published: meta.published,
      order: meta.order,
      path,
    };
  }));

  const group = (kind: ProjectDocumentKind) => kind === 'document' ? 0 : kind === 'chapter' ? 1 : 2;
  return rows.filter((row): row is ProjectDocumentListItem => row !== null).sort((a, b) =>
    group(a.kind) - group(b.kind) ||
    a.order - b.order ||
    a.title.localeCompare(b.title, 'pt-BR'),
  );
}

async function readProject(
  gh: GitHubAppProvider,
  snapshot: GitSnapshot,
  idValue: string,
): Promise<Project> {
  const id = safeProjectId(idValue);
  const path = projectPath(snapshot, id);
  const file = await gh.readFile(path, snapshot);
  if (!file) throw new Error('Projeto não encontrado.');
  const parsed = parseMarkdown(file.text);
  return {
    id,
    path,
    body: parsed.body,
    file: projectMeta(parsed.data, id),
    documents: await readProjectDocuments(gh, snapshot, id),
    _sha: file.sha,
  } as Project;
}

async function readProjectDocument(
  gh: GitHubAppProvider,
  snapshot: GitSnapshot,
  projectIdValue: string,
  kindValue: string,
  idValue: string,
): Promise<ProjectDocument> {
  const projectId = safeProjectId(projectIdValue);
  const kind = kindValue as ProjectDocumentKind;
  const path = documentPath(snapshot, projectId, kindValue, idValue);
  const file = await gh.readFile(path, snapshot);
  if (!file) throw new Error('Documento não encontrado.');
  const id = kind === 'document' ? 'document' : idValue;
  const parsed = parseMarkdown(file.text);
  return {
    projectId,
    id,
    kind,
    path,
    body: parsed.body,
    file: documentMeta(parsed.data, id),
    _sha: file.sha,
  } as ProjectDocument;
}

function imageMime(name: string): string {
  const extension = name.slice(name.lastIndexOf('.')).toLowerCase();
  const mimes: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
  };
  const type = mimes[extension];
  if (!type) throw new Error('Formato de imagem não suportado.');
  return type;
}

function safeImageName(nameValue: string): string {
  const name = nameValue.trim();
  if (!name || name !== name.split('/').pop() || name.includes('\\') || name === '.' || name === '..') {
    throw new Error('Nome de imagem inválido.');
  }
  imageMime(name);
  return name;
}

function dateStamp(): string {
  const date = new Date();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return date.getFullYear() + '-' + mm + '-' + dd;
}

function serialisePostMeta(file: Record<string, unknown>, existing: Record<string, unknown>, changeDate: boolean): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    ...file,
    pubDate: changeDate && typeof file.pubDate === 'string' ? file.pubDate : existing.pubDate,
    updatedDate: file.draft ? file.updatedDate : dateStamp(),
  };
  return {
    title: stringOr(meta.title, 'Sem título'),
    description: typeof meta.description === 'string' ? meta.description : '',
    pubDate: stringOr(meta.pubDate, ''),
    ...(Array.isArray(meta.tags) && meta.tags.length ? { tags: meta.tags } : {}),
    draft: Boolean(meta.draft),
    ...(typeof meta.updatedDate === 'string' && meta.updatedDate ? { updatedDate: meta.updatedDate } : {}),
    ...(typeof meta.bannerPosition === 'string' && meta.bannerPosition ? { bannerPosition: meta.bannerPosition } : {}),
    ...(meta.bannerFit === 'fill' ? { bannerFit: 'fill' } : {}),
  };
}

export function operationMarkdown(
  operation: Record<string, unknown>,
  existingText: string,
  routeValue: string,
): string {
  const parsed = parseMarkdown(existingText);
  const body = typeof operation.body === 'string' ? operation.body : '';
  const file = operation.file && typeof operation.file === 'object'
    ? operation.file as Record<string, unknown>
    : {};
  // The queued operation body contains only the save payload; its API route
  // lives on the outer queue record and must be passed separately.
  const route = routeValue;

  if (route === '/api/post/save') {
    return renderMarkdown(
      serialisePostMeta(file, parsed.data, Boolean(operation.changeDate)),
      body,
    );
  }

  if (route === '/api/project/save') {
    const next: Record<string, unknown> = {
      ...parsed.data,
      ...file,
      title: stringOr(file.title, 'Projeto'),
      type: file.type === 'rpg' ? 'rpg' : 'story',
      description: typeof file.description === 'string' ? file.description : '',
      published: Boolean(file.published),
      showHomepage: typeof file.showHomepage === 'boolean' ? file.showHomepage : true,
      order: typeof file.order === 'number' ? file.order : 0,
    };
    if (typeof next.cover !== 'string' || !next.cover.trim()) delete (next as Record<string, unknown>).cover;
    if (typeof next.bannerPosition !== 'string' || !next.bannerPosition.trim()) delete (next as Record<string, unknown>).bannerPosition;
    return renderMarkdown(next, body);
  }

  if (route === '/api/project-document/save') {
    const next = {
      ...parsed.data,
      ...file,
      title: stringOr(file.title, 'Documento'),
      published: Boolean(file.published),
      order: Number.isFinite(file.order) ? Number(file.order) : 0,
    };
    return renderMarkdown(next, body);
  }

  throw new Error('Tipo de operação cloud ainda não suportado: ' + route);
}

const app = new Hono();

app.use('/api/*', async (c, next) => {
  const path = c.req.path;
  const publicPath = [
    '/api/health',
    '/api/settings',
    '/api/auth/github',
    '/api/auth/github/callback',
    '/api/auth/session',
  ].includes(path);

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
    const expected = appOrigin();
    const origin = c.req.header('origin');
    let validOrigin = false;
    if (origin) {
      try { validOrigin = new URL(origin).origin === expected; }
      catch { validOrigin = false; }
    }
    if (!validOrigin) return c.json({ error: 'Origem não autorizada.' }, 403);
  }

  if (!publicPath && !readSession(c.req.raw)) {
    return c.json({ error: 'Sessão GitHub ausente ou expirada.' }, 401);
  }
  await next();
});

app.get('/api/health', (c) => c.json({ ok: true, service: 'writer-cloud' }));

app.get('/api/settings', (c) => c.json({
  mode: 'cloud',
  workspace: { root: null, contentRoot: 'content' },
  repository: {
    owner: process.env.GITHUB_REPO_OWNER ?? null,
    repo: process.env.GITHUB_REPO_NAME ?? null,
    branch: process.env.GITHUB_BRANCH ?? 'main',
  },
}));

app.get('/api/auth/session', (c) => {
  const session = readSession(c.req.raw);
  return c.json(session
    ? { authenticated: true, login: session.login, expiresAt: session.exp }
    : { authenticated: false });
});

app.get('/api/auth/github', (c) => {
  const state = randomBytes(32).toString('hex');
  const origin = appOrigin();
  const callback = process.env.GITHUB_OAUTH_CALLBACK_URL?.trim() ||
    new URL('/api/auth/github/callback', origin).toString();
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', env('GITHUB_APP_CLIENT_ID'));
  url.searchParams.set('redirect_uri', callback);
  url.searchParams.set('state', state);
  url.searchParams.set('allow_signup', 'false');

  setCookie(c, STATE_COOKIE, signedValue(state), {
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    maxAge: OAUTH_STATE_TTL_SECONDS,
  });
  return c.redirect(url.toString(), 302);
});

app.get('/api/auth/github/callback', async (c) => {
  const state = c.req.query('state') ?? '';
  const signedState = getCookie(c, STATE_COOKIE);
  const expectedState = verifySignedValue(signedState);
  setCookie(c, STATE_COOKIE, '', { path: '/', httpOnly: true, secure: true, sameSite: 'Lax', maxAge: 0 });

  if (!state || !expectedState || state !== expectedState) {
    return c.text('A validação OAuth falhou. Feche a janela e tente entrar novamente.', 400);
  }
  const code = c.req.query('code');
  if (!code) return c.text('O GitHub não retornou um código de autorização.', 400);

  const clientId = env('GITHUB_APP_CLIENT_ID');
  const clientSecret = env('GITHUB_APP_CLIENT_SECRET');
  const callback = process.env.GITHUB_OAUTH_CALLBACK_URL?.trim() ||
    new URL('/api/auth/github/callback', appOrigin()).toString();
  const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: callback,
      state,
    }),
  });
  const tokenData = await tokenResponse.json() as { access_token?: string; error_description?: string };
  if (!tokenResponse.ok || !tokenData.access_token) {
    return c.text(tokenData.error_description || 'Não foi possível autenticar no GitHub.', 401);
  }

  const userResponse = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: 'Bearer ' + tokenData.access_token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  const user = await userResponse.json() as { id?: number; login?: string };
  if (!userResponse.ok || !user.id || !user.login) return c.text('Não foi possível validar a conta GitHub.', 401);
  if (user.login.toLowerCase() !== env('WRITER_ALLOWED_GITHUB_USER').toLowerCase()) {
    return c.text('Esta conta GitHub não está autorizada a acessar o Writer.', 403);
  }

  const now = Math.floor(Date.now() / 1000);
  const session: SessionPayload = {
    login: user.login,
    id: user.id,
    iat: now,
    exp: now + SESSION_TTL_SECONDS,
  };
  setCookie(c, SESSION_COOKIE, signedValue(JSON.stringify(session)), {
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    maxAge: SESSION_TTL_SECONDS,
  });
  return c.redirect(new URL('/v2/', appOrigin()).toString(), 302);
});

app.post('/api/auth/logout', (c) => {
  setCookie(c, SESSION_COOKIE, '', { path: '/', httpOnly: true, secure: true, sameSite: 'Lax', maxAge: 0 });
  return c.json({ ok: true });
});

app.get('/api/posts', async (c) => {
  try {
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    const ids = new Set<string>();
    for (const entry of snapshot.entries) {
      const flat = /^content\/posts\/([^/]+)\.md$/.exec(entry.path);
      const folder = /^content\/posts\/([^/]+)\/index\.md$/.exec(entry.path);
      if (flat) ids.add(flat[1]);
      if (folder) ids.add(folder[1]);
    }
    const posts = await Promise.all([...ids].map(async (id): Promise<PostListItem | null> => {
      try {
        const post = await readPost(gh, snapshot, id);
        return {
          id,
          title: post.file.title,
          pubDate: post.file.pubDate,
          draft: post.file.draft,
          tags: post.file.tags,
          updatedDate: post.file.updatedDate,
        };
      } catch {
        return null;
      }
    }));
    return c.json(posts.filter((post): post is PostListItem => post !== null)
      .sort((a, b) => String(b.pubDate).localeCompare(String(a.pubDate))));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Não foi possível listar os posts.' }, 502);
  }
});

app.get('/api/post/:id', async (c) => {
  try {
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    return c.json(await readPost(gh, snapshot, c.req.param('id')));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Post não encontrado.' }, 404);
  }
});

app.get('/api/post-banner', async (c) => {
  try {
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    const postFile = postPath(snapshot, c.req.query('post') ?? '');
    const folder = postFile.endsWith('/index.md')
      ? postFile.slice(0, -'index.md'.length).replace(/\/$/, '')
      : 'content/posts/' + (c.req.query('post') ?? '');
    const folders = folder === 'content/posts' ? [folder] : [folder, 'content/posts'];
    const fixedNames = ['banner.webp', 'banner.png', 'banner.jpg', 'banner.jpeg', 'banner.gif', 'banner.avif'];
    for (const candidate of folders) {
      const versionedNames = snapshot.entries
        .filter((entry) => entry.path.startsWith(candidate + '/'))
        .map((entry) => entry.path.slice(candidate.length + 1))
        .filter((name) => /^banner-\d+\.(?:jpe?g|png|webp|gif|avif)$/i.test(name))
        .sort((a, b) => b.localeCompare(a));
      for (const name of [...versionedNames, ...fixedNames]) {
        const file = await gh.readFile(candidate + '/' + name, snapshot);
        if (file) return new Response(new Uint8Array(file.bytes), {
          headers: { 'Content-Type': imageMime(name), 'Cache-Control': 'private, max-age=300', 'X-Writer-Banner': name },
        });
      }
    }
    return c.json({ error: 'Este post não possui banner.' }, 404);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Banner não encontrado.' }, 404);
  }
});

app.get('/api/post-image', async (c) => {
  try {
    const postId = c.req.query('post') ?? '';
    const name = safeImageName(c.req.query('name') ?? '');
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    const postFile = postPath(snapshot, postId);
    const folder = postFile.endsWith('/index.md') ? postFile.slice(0, -'index.md'.length).replace(/\/$/, '') : 'content/posts';
    const file = await gh.readFile(folder + '/' + name, snapshot);
    if (!file) return c.json({ error: 'Imagem não encontrada.' }, 404);
    return new Response(new Uint8Array(file.bytes), {
      headers: { 'Content-Type': imageMime(name), 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Imagem não encontrada.' }, 404);
  }
});

app.get('/api/projects', async (c) => {
  try {
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    const ids = new Set<string>();
    for (const entry of snapshot.entries) {
      const match = /^content\/projects\/([^/]+)\/project\.md$/.exec(entry.path);
      if (match) ids.add(match[1]);
    }
    const projects = await Promise.all([...ids].map(async (id): Promise<ProjectListItem | null> => {
      const path = 'content/projects/' + id + '/project.md';
      const file = await gh.readFile(path, snapshot);
      if (!file) return null;
      const parsed = parseMarkdown(file.text);
      const meta = projectMeta(parsed.data, id);
      return {
        id,
        title: meta.title,
        type: meta.type,
        description: meta.description,
        published: meta.published,
        ...(meta.cover ? { cover: meta.cover } : {}),
        documents: await readProjectDocuments(gh, snapshot, id),
      };
    }));
    return c.json(projects.filter((item): item is ProjectListItem => item !== null)
      .sort((a, b) => Number(b.published) - Number(a.published) || a.title.localeCompare(b.title, 'pt-BR')));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Não foi possível listar projetos.' }, 502);
  }
});

app.get('/api/project/:id', async (c) => {
  try {
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    return c.json(await readProject(gh, snapshot, c.req.param('id')));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Projeto não encontrado.' }, 404);
  }
});

app.get('/api/project-document', async (c) => {
  try {
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    return c.json(await readProjectDocument(
      gh,
      snapshot,
      c.req.query('project') ?? '',
      c.req.query('kind') ?? 'document',
      c.req.query('id') ?? 'document',
    ));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Documento não encontrado.' }, 404);
  }
});

app.get('/api/project-image', async (c) => {
  try {
    const projectId = safeProjectId(c.req.query('project') ?? '');
    const name = safeImageName(c.req.query('name') ?? '');
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    projectPath(snapshot, projectId);
    const file = await gh.readFile('apps/blog/public/projects/' + projectId + '/' + name, snapshot)
      ?? await gh.readFile('content/projects/' + projectId + '/' + name, snapshot);
    if (!file) return c.json({ error: 'Imagem não encontrada.' }, 404);
    return new Response(new Uint8Array(file.bytes), {
      headers: { 'Content-Type': imageMime(name), 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Imagem não encontrada.' }, 404);
  }
});

app.get('/api/project-document/image-file', async (c) => {
  try {
    const projectId = c.req.query('project') ?? '';
    const kind = c.req.query('kind') ?? '';
    const id = c.req.query('id') ?? '';
    const name = safeImageName(c.req.query('name') ?? '');
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    const path = documentPath(snapshot, projectId, kind, id);
    const file = await gh.readFile(path.slice(0, path.lastIndexOf('/') + 1) + name, snapshot);
    if (!file) return c.json({ error: 'Imagem não encontrada.' }, 404);
    return new Response(new Uint8Array(file.bytes), {
      headers: { 'Content-Type': imageMime(name), 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Imagem não encontrada.' }, 404);
  }
});

app.get('/api/git/status', async (c) => {
  try {
    const snapshot = await provider().getSnapshot();
    const commit = snapshot.commit as { commit?: { author?: { date?: string }; message?: string } };
    return c.json({
      branch: provider().config.branch,
      dirty: [],
      behind: 0,
      ahead: 0,
      lastCommit: {
        hash: snapshot.refSha.slice(0, 7),
        date: commit.commit?.author?.date ?? '',
        subject: (commit.commit?.message ?? '').split('\n')[0],
      },
    });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Não foi possível ler o estado remoto.' }, 502);
  }
});

app.post('/api/git/check', async (c) => {
  try {
    await provider().getSnapshot();
    return c.json({ ok: true });
  } catch (error) {
    return c.json({ ok: false, error: error instanceof Error ? error.message : 'GitHub indisponível.' }, 502);
  }
});

type CloudOperationType = 'update' | 'create' | 'delete' | 'asset';

export function normalizeIncomingCloudOperation(operation: Record<string, unknown>): CloudOperationType | null {
  const rawType = String(operation.type ?? operation.action ?? operation.operation ?? '').trim().toLowerCase();
  const body = operation.body && typeof operation.body === 'object'
    ? operation.body as Record<string, unknown>
    : {};
  const route = String(operation.url ?? operation.route ?? '');
  const hasBase = typeof operation.baseSha === 'string' && operation.baseSha.length > 0;

  if (rawType === 'update' || rawType === 'create' || rawType === 'delete' || rawType === 'asset') return rawType;
  if (['remove', 'trash', 'delete-file', 'delete_file', 'remove-file', 'remove_file'].includes(rawType)) return 'delete';
  if (['upload', 'file-upload', 'file_upload', 'binary', 'create-asset', 'create_asset'].includes(rawType)) return 'asset';
  if (['save', 'publish', 'write', 'upsert', 'mutation', 'update-file', 'update_file',
    'insert', 'new', 'create-file', 'create_file', 'post', 'project', 'document'].includes(rawType)) {
    return hasBase ? 'update' : 'create';
  }
  if (operation.trashId && (route.startsWith('/api/post/') || route.startsWith('/api/project') ||
      route.startsWith('/api/project-document'))) return 'delete';
  if (['/api/post/save', '/api/project/save', '/api/project-document/save'].includes(route)) {
    return hasBase ? 'update' : 'create';
  }
  if (typeof body.content === 'string' && (rawType === '' || rawType === 'file')) return 'asset';
  return null;
}

app.post('/api/write', async (c) => {
  try {
    const contentLength = Number(c.req.header('content-length') ?? 0);
    if (Number.isFinite(contentLength) && contentLength > 4 * 1024 * 1024) {
      return c.json({ error: 'O lote de sincronização excede o limite de 4 MB.' }, 413);
    }
    const payload = await c.req.json() as { operations?: Array<Record<string, unknown>>; message?: string };
    if (!Array.isArray(payload.operations) || payload.operations.length === 0) {
      return c.json({ error: 'Não há operações pendentes para sincronizar.' }, 400);
    }
    if (payload.operations.length > 100) {
      return c.json({ error: 'Sincronize no máximo 100 arquivos por lote.' }, 413);
    }
    const gh = provider();
    const snapshot = await gh.getSnapshot();
    const writes = [];
    let totalBytes = 0;

    for (const rawOperation of payload.operations) {
      const normalizedType = normalizeIncomingCloudOperation(rawOperation);
      if (!normalizedType) {
        const receivedType = String(rawOperation.type ?? rawOperation.action ?? rawOperation.operation ?? 'ausente');
        return c.json({
          error: 'Tipo de operação cloud não suportado: "' + receivedType + '". A operação foi preservada; nenhum arquivo foi enviado.',
        }, 422);
      }
      const operation = { ...rawOperation, type: normalizedType } as Record<string, unknown> & { type: CloudOperationType };
      const path = validateRepositoryPath(String(operation.path ?? ''));
      const baseSha = typeof operation.baseSha === 'string' ? operation.baseSha : null;
      const existing = await gh.readFile(path, snapshot);
      const body = operation.body && typeof operation.body === 'object'
        ? operation.body as Record<string, unknown>
        : {};

      if (operation.type === 'asset') {
        const isImage = /^(?:content\/posts\/(?:[a-z0-9][a-z0-9-]{0,100}\/)?[A-Za-z0-9._-]+|content\/projects\/[a-z0-9][a-z0-9-]{0,100}\/(?:[A-Za-z0-9._-]+|(?:chapters|supplements)\/[A-Za-z0-9._-]+)|apps\/blog\/public\/projects\/[a-z0-9][a-z0-9-]{0,100}\/[A-Za-z0-9._-]+)\.(?:jpe?g|png|webp|gif|avif)$/i.test(path);
        const isDownload = /^apps\/blog\/public\/downloads\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/i.test(path);
        const encoded = typeof body.content === 'string' ? body.content : '';
        if ((!isImage && !isDownload) || !encoded || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
          return c.json({ error: 'Arquivo ou caminho de upload inválido.' }, 400);
        }
        const bytes = Buffer.from(encoded, 'base64');
        if (!bytes.length || bytes.length > 2 * 1024 * 1024 || bytes.toString('base64') !== encoded) {
          return c.json({ error: 'Cada arquivo deve ter entre 1 byte e 2 MB.' }, 413);
        }
        if (existing || baseSha !== null) {
          return c.json({ error: 'Já existe um arquivo neste caminho. Escolha outro nome antes de sincronizar.' }, 409);
        }
        totalBytes += bytes.length;
        if (totalBytes > 3 * 1024 * 1024) return c.json({ error: 'O lote excede 3 MB. Sincronize menos arquivos por vez.' }, 413);
        writes.push({
          id: String(operation.id ?? ''),
          path,
          baseSha: null,
          action: 'put' as const,
          content: encoded,
          encoding: 'base64' as const,
        });
        continue;
      }
      if (operation.type === 'create') {
        const route = String(operation.url ?? '');
        const id = String(body.id ?? '');
        const projectId = String(body.projectId ?? '');
        const kind = String(body.kind ?? '');
        const expectedPath = route === '/api/post/save'
          ? (path === 'content/posts/' + id + '.md' ? 'content/posts/' + id + '.md' : 'content/posts/' + id + '/index.md')
          : route === '/api/project/save'
            ? 'content/projects/' + id + '/project.md'
            : route === '/api/project-document/save' && ['document', 'chapter', 'supplement'].includes(kind)
              ? 'content/projects/' + projectId + '/' + (kind === 'document' ? 'document.md' : (kind === 'chapter' ? 'chapters' : 'supplements') + '/' + id + '.md')
              : '';
        const validId = /^[a-z0-9][a-z0-9-]{0,100}$/.test(id);
        const validProjectId = /^[a-z0-9][a-z0-9-]{0,100}$/.test(projectId);
        if (!expectedPath || expectedPath !== path || !validId ||
            (route === '/api/project-document/save' && !validProjectId)) {
          return c.json({ error: 'O caminho não corresponde à identidade do documento que está sendo criado.' }, 400);
        }
        if (existing || baseSha !== null) {
          return c.json({ error: 'Já existe um arquivo neste caminho. Atualize a biblioteca e resolva o conflito antes de sincronizar.' }, 409);
        }
      } else if (operation.type === 'delete') {
        const route = String(operation.url ?? '');
        const id = String(body.id ?? '');
        const projectId = String(body.projectId ?? '');
        const kind = String(body.kind ?? '');
        let expectedPath = '';
        if (route === '/api/post/' + encodeURIComponent(id) && /^[a-z0-9][a-z0-9-]{0,100}$/.test(id)) {
          expectedPath = path === 'content/posts/' + id + '.md'
            ? 'content/posts/' + id + '.md'
            : 'content/posts/' + id + '/index.md';
        } else if (route === '/api/project/' + encodeURIComponent(id) && id === projectId &&
            /^[a-z0-9][a-z0-9-]{0,100}$/.test(id)) {
          expectedPath = 'content/projects/' + id + '/project.md';
        } else if (route.startsWith('/api/project-document?')) {
          const target = new URL(route, 'https://writer.invalid');
          const targetProject = target.searchParams.get('project') ?? '';
          const targetKind = target.searchParams.get('kind') ?? '';
          const targetId = target.searchParams.get('id') ?? '';
          const validProject = /^[a-z0-9][a-z0-9-]{0,100}$/.test(projectId);
          const validDocument = targetKind === 'document'
            ? targetId === 'document'
            : /^[a-z0-9][a-z0-9-]{0,100}$/.test(targetId);
          const folder = targetKind === 'document' ? 'document.md'
            : targetKind === 'chapter' ? 'chapters/' + targetId + '.md'
            : targetKind === 'supplement' ? 'supplements/' + targetId + '.md' : '';
          if (validProject && validDocument && targetProject === projectId && targetId === id &&
              targetKind === kind && folder) {
            expectedPath = 'content/projects/' + projectId + '/' + folder;
          }
        }
        if (!expectedPath || expectedPath !== path) {
          return c.json({ error: 'O caminho não corresponde à identidade do documento que está sendo excluído.' }, 400);
        }
        if (!existing || !baseSha) return c.json({ error: 'O documento remoto já não existe. Atualize a biblioteca antes de sincronizar.' }, 409);
        if (existing.sha !== baseSha) return c.json({ error: 'O documento mudou remotamente. Resolva o conflito antes de sincronizar a exclusão.' }, 409);
        writes.push({
          id: String(operation.id ?? ''),
          path,
          baseSha,
          action: 'delete' as const,
        });
        continue;
      } else {
        if (!existing || !baseSha) return c.json({ error: 'O documento base não foi encontrado no repositório remoto.' }, 409);
        if (existing.sha !== baseSha) return c.json({ error: 'O documento mudou remotamente. Atualize e resolva o conflito antes de sincronizar.' }, 409);
      }
      const content = operationMarkdown(body, existing?.text ?? '', String(operation.url ?? ''));
      totalBytes += Buffer.byteLength(content, 'utf8');
      if (totalBytes > 3 * 1024 * 1024) return c.json({ error: 'O lote excede 3 MB. Divida a sincronização em lotes menores.' }, 413);
      writes.push({
        id: String(operation.id ?? ''),
        path,
        baseSha: operation.type === 'create' ? null : baseSha,
        action: 'put' as const,
        content,
        encoding: 'utf-8' as const,
      });
    }

    const result = await gh.writeOperations(
      writes,
      typeof payload.message === 'string' ? payload.message : 'Writer: sincronização manual',
    );
    return c.json({ ok: true, ...result });
  } catch (error) {
    const status: 409 | 502 = error instanceof GitHubApiError && error.status === 409 ? 409 : 502;
    return c.json({ error: error instanceof Error ? error.message : 'Falha ao sincronizar com o GitHub.' }, status);
  }
});

app.post('/api/git/commit', (c) => c.json({
  error: 'No modo cloud, o commit acontece exclusivamente em /api/write após a comparação das versões remotas.',
}, 409));

app.post('/api/git/push', (c) => c.json({
  error: 'No modo cloud, o envio acontece exclusivamente em /api/write após a comparação das versões remotas.',
}, 409));

app.post('/api/workspace', (c) => c.json({ error: 'O workspace local não pode ser alterado no modo cloud.' }, 403));


async function serveWriterStatic(c: Context, file: string) {
  const contentTypes: Record<string, string> = {
    html: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    svg: 'image/svg+xml',
    webmanifest: 'application/manifest+json',
  };
  try {
    const bytes = await readFile('public/' + file);
    const extension = file.split('.').pop() ?? '';
    const headers = new Headers({
      'Content-Type': contentTypes[extension] ?? 'application/octet-stream',
      'Cache-Control': file.endsWith('.html') || file === 'service-worker.js'
        ? 'no-cache'
        : 'public, max-age=300',
    });
    if (file === 'service-worker.js') headers.set('Service-Worker-Allowed', '/');
    return new Response(bytes, { headers });
  } catch {
    return c.json({ error: 'Arquivo estático do Writer não encontrado.' }, 404);
  }
}

app.get('/', (c) => serveWriterStatic(c, 'index.html'));
app.get('/index.html', (c) => serveWriterStatic(c, 'index.html'));
app.get('/v2', (c) => serveWriterStatic(c, 'v2/index.html'));
app.get('/v2/', (c) => serveWriterStatic(c, 'v2/index.html'));
app.get('/v2/*', (c) => {
  const asset = c.req.path.slice('/v2/'.length);
  if (!asset || asset.includes('..') || asset.includes('\\')) {
    return c.json({ error: 'Caminho estático inválido.' }, 400);
  }
  return serveWriterStatic(c, 'v2/' + asset);
});
app.get('/writer.webmanifest', (c) => serveWriterStatic(c, 'writer.webmanifest'));
app.get('/writer-icon.svg', (c) => serveWriterStatic(c, 'writer-icon.svg'));
app.get('/service-worker.js', (c) => serveWriterStatic(c, 'service-worker.js'));

app.notFound((c) => c.json({ error: 'Rota do Writer cloud não encontrada.' }, 404));
app.onError((error, c) => {
  console.error('[writer-cloud]', error);
  return c.json({ error: 'O servidor cloud encontrou um erro ao processar a solicitação.' }, 500);
});

export default app;
