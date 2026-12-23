import './styles.css';
import { BlockEditor } from '../client/block-editor';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import type { Post, PostListItem, PostMeta, Project, ProjectListItem, ProjectDocument, ProjectDocumentKind, ProjectMeta, ProjectDocumentMeta, GitStatus } from '../shared/types';
import { createDocumentEncryption, decryptDocumentBody, encryptDocumentBody, unlockDocument } from './document-crypto';

type OpenItem = 'post' | 'project' | ProjectDocumentKind;
type Palette = 'site' | 'paper' | 'mono' | 'graphite';
const $ = <T extends HTMLElement>(selector: string, root: ParentNode = document) => root.querySelector<T>(selector);
function storageGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* persistent storage can be unavailable */ }
}
function storageRemove(key: string): void {
  try { localStorage.removeItem(key); } catch { /* persistent storage can be unavailable */ }
}
const app = $('#app')!;

let backendMode: 'local' | 'cloud' = storageGet('writer-v2-backend-mode') === 'cloud' ? 'cloud' : 'local';
const state: {
  posts: PostListItem[]; projects: ProjectListItem[]; currentPost: Post | null;
  currentProject: Project | null; currentDoc: ProjectDocument | null;
  kind: OpenItem | null; editor: BlockEditor | null; dirty: boolean; saving: boolean; editRevision: number;
  palette: Palette; focus: boolean; preview: boolean; git: GitStatus | null; tags: string[];
  bannerAvailable: boolean; documentKey: CryptoKey | null; projectKey: CryptoKey | null; projectKeyId: string | null;
} = {
  posts: [], projects: [], currentPost: null, currentProject: null, currentDoc: null,
  kind: null, editor: null, dirty: false, saving: false, editRevision: 0,
  palette: (['site', 'paper', 'mono', 'graphite'] as Palette[]).includes(storageGet('writer-v2-palette') as Palette) ? storageGet('writer-v2-palette') as Palette : 'site',
  focus: false, preview: false, git: null, tags: [], bannerAvailable: false, documentKey: null, projectKey: null, projectKeyId: null,
};

function esc(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function slugDate(value: string): string {
  if (!value) return '';
  const parts = value.slice(0, 10).split('-');
  return parts.length === 3 ? parts[2] + '/' + parts[1] + '/' + parts[0] : value;
}
function formatError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? 'Erro desconhecido.');
  const message = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (/failed to fetch|networkerror|fetch failed|econnrefused|socket hang up/i.test(message)) {
    return 'Não foi possível conectar ao Writer. Verifique se o servidor continua aberto e tente novamente.';
  }
  if (/non-fast-forward|fetch first|rejected.*push|updates were rejected|failed to push some refs/i.test(message)) {
    return 'O envio foi recusado porque o repositório remoto tem alterações que ainda não estão nesta cópia. Suas alterações locais foram preservadas. Use “Atualizar do Git” e tente enviar novamente; se houver divergência, o Git informará sem sobrescrever commits.';
  }
  if (/would be overwritten by merge|you have unmerged paths|merge conflict|conflict/i.test(message)) {
    return 'O Git encontrou alterações conflitantes. Nenhum reset ou sobrescrita foi executado; resolva os conflitos no repositório e tente novamente.';
  }
  if (/authentication failed|permission denied \(publickey\)|could not read username|repository not found/i.test(message)) {
    return 'O Git não conseguiu autenticar ou acessar o remoto. Confira sua autenticação e as permissões do repositório.';
  }
  if (/no tracking information|no upstream configured|has no upstream branch/i.test(message)) {
    return 'Esta branch não possui uma branch remota configurada. Configure o upstream no Git antes de enviar ou atualizar.';
  }
  if (/not a git repository/i.test(message)) {
    return 'A pasta configurada não é um repositório Git válido. Confira o workspace nas configurações.';
  }
  return message || 'Ocorreu um erro inesperado. Tente novamente.';
}
type OnlineWrite = { type: 'create' | 'update' | 'delete' | 'asset'; path: string; baseSha: string | null; url: string; body: Record<string, unknown> };
async function writeOnline(operations: OnlineWrite[]): Promise<void> {
  await api('POST', '/api/write', { operations, message: 'Writer: salvar alterações' });
}
async function createOnline<T>(url: string, targetUrl: string, path: string, body: Record<string, unknown>): Promise<T> {
  await writeOnline([{ type: 'create', url, path, baseSha: null, body }]);
  return api<T>('GET', targetUrl);
}
async function deleteProjectDocument(projectId: string, kind: ProjectDocumentKind, id: string) {
  const target = '/api/project-document?' + new URLSearchParams({ project: projectId, kind, id }).toString();
  const doc = await api<ProjectDocument & { _sha?: string }>('GET', target);
  if (!doc._sha) throw new Error('Versão remota indisponível.');
  await writeOnline([{ type: 'delete', url: target, path: doc.path, baseSha: doc._sha, body: { projectId, kind, id } }]);
}
async function deletePostOnline(id: string) {
  const target = '/api/post/' + encodeURIComponent(id);
  const post = await api<Post & { _sha?: string }>('GET', target);
  if (!post._sha) throw new Error('Versão remota indisponível.');
  await writeOnline([{ type: 'delete', url: target, path: post.path, baseSha: post._sha, body: { id } }]);
}
async function deleteProjectOnline(id: string) {
  const target = '/api/project/' + encodeURIComponent(id);
  const project = await api<Project & { _sha?: string }>('GET', target);
  const operations: OnlineWrite[] = [];
  for (const item of project.documents) {
    const url = '/api/project-document?' + new URLSearchParams({ project: id, kind: item.kind, id: item.id }).toString();
    const doc = await api<ProjectDocument & { _sha?: string }>('GET', url);
    if (!doc._sha) throw new Error('Versão remota indisponível.');
    operations.push({ type: 'delete', url, path: doc.path, baseSha: doc._sha, body: { projectId: id, kind: item.kind, id: item.id } });
  }
  if (!project._sha) throw new Error('Versão remota indisponível.');
  operations.push({ type: 'delete', url: target, path: project.path, baseSha: project._sha, body: { id, projectId: id } });
  await writeOnline(operations);
}
async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  if (backendMode === 'cloud' && !navigator.onLine) throw new Error('O Writer está no modo online. Conecte-se à internet para acessar ou alterar a biblioteca.');
  if (backendMode === 'cloud' && method === 'POST' && ['/api/post/save', '/api/project/save', '/api/project-document/save'].includes(url)) {
    const current = url === '/api/post/save' ? state.currentPost : url === '/api/project/save' ? state.currentProject : state.currentDoc;
    const sha = (current as (typeof current & { _sha?: string }))?._sha;
    if (!current || !sha) throw new Error('Versão remota indisponível. Reabra o documento antes de salvar.');
    let target: string;
    if (url === '/api/post/save') target = '/api/post/' + encodeURIComponent(current.id);
    else if (url === '/api/project/save') target = '/api/project/' + encodeURIComponent(current.id);
    else {
      const doc = state.currentDoc!;
      target = '/api/project-document?' + new URLSearchParams({ project: doc.projectId, kind: doc.kind, id: doc.id }).toString();
    }
    await writeOnline([{ type: 'update', url, path: current.path, baseSha: sha, body: body as Record<string, unknown> }]);
    return await api<T>('GET', target);
  }
  const headers: Record<string, string> = {};
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  let response: Response;
  try {
    response = await fetch(url, { method, headers, body: payload });
  } catch (error) {
    throw new Error(formatError(error));
  }

  const contentType = response.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');
  let result: unknown = '';
  try {
    result = isJson ? await response.json() : await response.text();
  } catch {
    result = '';
  }
  if (!response.ok) {
    const jsonError = typeof result === 'object' && result !== null && 'error' in result
      ? String(result.error).trim()
      : '';
    const textError = !isJson && contentType.includes('text/plain') && typeof result === 'string'
      ? result.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
      : '';
    const detail = jsonError || textError;

    if (response.status >= 500 && !jsonError) {
      throw new Error('O servidor encontrou um erro ao processar a solicitação. Suas alterações não foram descartadas; tente novamente e confira o terminal do Writer se o problema persistir.');
    }
    if (detail) throw new Error(formatError(detail));

    const knownStatus: Record<number, string> = {
      400: 'A solicitação contém dados inválidos. Confira os campos e tente novamente.',
      401: 'A sessão não foi autorizada. Confira a configuração e tente novamente.',
      403: 'A operação foi bloqueada por falta de autorização.',
      404: 'O conteúdo ou recurso solicitado não foi encontrado. Atualize a biblioteca e tente novamente.',
      409: 'A operação entrou em conflito com o estado atual do conteúdo. Atualize os dados antes de tentar novamente.',
      413: 'O arquivo é grande demais para ser enviado.',
      415: 'O formato do arquivo não é aceito.',
      422: 'Alguns dados não passaram pela validação. Confira os campos e tente novamente.',
      429: 'Muitas solicitações em pouco tempo. Aguarde um instante e tente novamente.',
    };
    throw new Error(knownStatus[response.status] || `Falha na solicitação (HTTP ${response.status}).`);
  }
  return result as T;
}
function status(message: string, mode: 'ok' | 'warn' | 'error' = 'ok') {
  const node = $('#status-line');
  if (!node) return;
  node.textContent = message;
  node.dataset.state = mode;
}
function askText(title: string, label: string, initial = '', placeholder = ''): Promise<string | null> {
  return new Promise((resolve) => {
    const root = $('#dialog-root')!;
    root.insertAdjacentHTML('beforeend', '<div class="dialog-backdrop action-dialog-overlay"><section class="settings-dialog action-dialog" role="dialog" aria-modal="true" aria-labelledby="action-dialog-title"><div class="dialog-heading"><h2 id="action-dialog-title">' + esc(title) + '</h2><button type="button" class="icon-button" data-dialog-cancel aria-label="Fechar">×</button></div><form id="text-dialog-form"><label>' + esc(label) + '<input id="text-dialog-value" value="' + esc(initial) + '" placeholder="' + esc(placeholder) + '" autocomplete="off" required></label><div class="settings-actions"><button type="button" class="button" data-dialog-cancel>Cancelar</button><button type="submit" class="button button-primary">Continuar</button></div></form></section></div>');
    const overlay = root.lastElementChild as HTMLElement;
    const finish = (value: string | null) => { overlay.remove(); resolve(value); };
    root.querySelectorAll('[data-dialog-cancel]').forEach((button) => button.addEventListener('click', () => finish(null)));
    $('#text-dialog-form')!.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = ($('#text-dialog-value') as HTMLInputElement).value.trim();
      finish(value || null);
    });
    ($('#text-dialog-value') as HTMLInputElement).focus();
  });
}
function askChoice<T extends string>(title: string, label: string, options: Array<{value:T; label:string}>): Promise<T | null> {
  return new Promise((resolve) => {
    const root = $('#dialog-root')!;
    root.insertAdjacentHTML('beforeend', '<div class="dialog-backdrop action-dialog-overlay"><section class="settings-dialog action-dialog" role="dialog" aria-modal="true" aria-labelledby="choice-dialog-title"><div class="dialog-heading"><h2 id="choice-dialog-title">' + esc(title) + '</h2><button type="button" class="icon-button" data-dialog-cancel aria-label="Fechar">×</button></div><form id="choice-dialog-form"><label>' + esc(label) + '<select id="choice-dialog-value">' + options.map((option) => '<option value="' + esc(option.value) + '">' + esc(option.label) + '</option>').join('') + '</select></label><div class="settings-actions"><button type="button" class="button" data-dialog-cancel>Cancelar</button><button type="submit" class="button button-primary">Continuar</button></div></form></section></div>');
    const overlay = root.lastElementChild as HTMLElement;
    const finish = (value: T | null) => { overlay.remove(); resolve(value); };
    root.querySelectorAll('[data-dialog-cancel]').forEach((button) => button.addEventListener('click', () => finish(null)));
    $('#choice-dialog-form')!.addEventListener('submit', (event) => {
      event.preventDefault();
      finish((($('#choice-dialog-value') as HTMLSelectElement).value || null) as T | null);
    });
    ($('#choice-dialog-value') as HTMLSelectElement).focus();
  });
}
function showActionMenu(title: string, actions: Array<{label:string; danger?:boolean; run:()=>void | Promise<void>}>) {
  const root = $('#dialog-root')!;
  root.innerHTML = '<div class="dialog-backdrop"><section class="settings-dialog action-dialog" role="dialog" aria-modal="true" aria-labelledby="menu-dialog-title"><div class="dialog-heading"><h2 id="menu-dialog-title">' + esc(title) + '</h2><button type="button" class="icon-button" data-menu-close aria-label="Fechar">×</button></div><div class="action-menu-list">' + actions.map((action, index) => '<button type="button" class="action-menu-item ' + (action.danger ? 'danger-text' : '') + '" data-action-index="' + index + '">' + esc(action.label) + '<span>→</span></button>').join('') + '</div></section></div>';
  root.querySelectorAll('[data-menu-close]').forEach((button) => button.addEventListener('click', () => root.replaceChildren()));
  root.querySelectorAll<HTMLButtonElement>('[data-action-index]').forEach((button) => button.addEventListener('click', () => {
    const action = actions[Number(button.dataset.actionIndex)];
    root.replaceChildren();
    if (action) void Promise.resolve(action.run()).catch((err) => status(formatError(err), 'error'));
  }));
}
function bodyNow() { return state.editor?.getMarkdown() ?? ''; }
function activeId() {
  if (state.kind === 'post') return state.currentPost?.id ?? '';
  if (state.kind === 'project') return state.currentProject?.id ?? '';
  return state.currentDoc?.id ?? '';
}
function activeTitle() {
  if (state.kind === 'post') return state.currentPost?.file.title ?? '';
  if (state.kind === 'project') return state.currentProject?.file.title ?? '';
  return state.currentDoc?.file.title ?? '';
}
let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
let previewTimer: ReturnType<typeof setTimeout> | null = null;
let editorMetricsTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleRecovery() {
  if (recoveryTimer) clearTimeout(recoveryTimer);
  recoveryTimer = setTimeout(() => {
    recoveryTimer = null;
    persistRecovery();
  }, 400);
}
function scheduleEditorMetrics() {
  if (editorMetricsTimer) clearTimeout(editorMetricsTimer);
  editorMetricsTimer = setTimeout(() => {
    editorMetricsTimer = null;
    renderHeadingOutline();
    updateWritingStats();
  }, 120);
}
function schedulePreviewRender() {
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    previewTimer = null;
    renderPreview();
  }, 120);
}
function markDirty() {
  state.editRevision += 1;
  state.dirty = true;
  status('Alterações não salvas', 'warn');
  scheduleRecovery();
  if (state.preview) schedulePreviewRender();
}
function persistRecovery() {
  if (state.currentDoc?.file.encryption) return;
  if (recoveryTimer) {
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }
  if (!state.kind || !activeId()) return;
  const snapshot = {
    id: activeId(), kind: state.kind, projectId: state.currentDoc?.projectId ?? state.currentProject?.id ?? '',
    body: bodyNow(), title: ($('#doc-title') as HTMLInputElement | null)?.value ?? activeTitle(),
    meta: {
      'meta-description': ($('#meta-description') as HTMLInputElement | null)?.value,
      'meta-date': ($('#meta-date') as HTMLInputElement | null)?.value,
      'meta-draft': ($('#meta-draft') as HTMLInputElement | null)?.checked,
      'meta-tags': ($('#meta-tags') as HTMLInputElement | null)?.value,
      'banner-position': ($('#banner-position') as HTMLInputElement | null)?.value,
      'banner-fit': ($('#banner-fit') as HTMLSelectElement | null)?.value,
      'project-description': ($('#project-description') as HTMLInputElement | null)?.value,
      'project-type': ($('#project-type') as HTMLSelectElement | null)?.value,
      'project-order': ($('#project-order') as HTMLInputElement | null)?.value,
      'project-published': ($('#project-published') as HTMLInputElement | null)?.checked,
      'project-homepage': ($('#project-homepage') as HTMLInputElement | null)?.checked,
      'project-cover': ($('#project-cover') as HTMLInputElement | null)?.value,
      'project-banner-position': ($('#project-banner-position') as HTMLInputElement | null)?.value,
      'document-order': ($('#document-order') as HTMLInputElement | null)?.value,
      'document-published': ($('#document-published') as HTMLInputElement | null)?.checked,
      'document-youtube-music': ($('#document-youtube-music') as HTMLInputElement | null)?.value,
    },
    timestamp: Date.now(),
  };
  const serialized = JSON.stringify(snapshot);
  try { localStorage.setItem('writer-v2-recovery', serialized); } catch { /* IndexedDB is the primary durable copy */ }
}

window.addEventListener('pagehide', () => {
  if (state.dirty) persistRecovery();
});
window.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && state.dirty) persistRecovery();
});
window.addEventListener('beforeunload', (event) => {
  if (!state.dirty) return;
  persistRecovery();
  event.preventDefault();
  event.returnValue = '';
});

async function restoreRecoveryIfMatches() {
  if (state.currentDoc?.file.encryption) return;
  const legacyRaw = storageGet('writer-v2-recovery');
  let legacyRecovery: Record<string, unknown> | null = null;
  try {
    legacyRecovery = legacyRaw ? JSON.parse(legacyRaw) as Record<string, unknown> : null;
  } catch {
    legacyRecovery = null;
  }
  const recoveryValue = legacyRecovery;
  if (!recoveryValue || !state.kind) return;
  try {
    const recovery = recoveryValue as {id?: string; kind?: string; projectId?: string; body?: string; title?: string; timestamp?: number; meta?: Record<string, unknown>};
    const projectId = state.currentDoc?.projectId ?? state.currentProject?.id ?? '';
    if (recovery.id !== activeId() || recovery.kind !== state.kind || recovery.projectId !== projectId) return;
    const when = recovery.timestamp ? new Date(recovery.timestamp).toLocaleString('pt-BR') : 'recentemente';
    if (window.confirm('Encontramos uma recuperação local de ' + when + '. Restaurar o texto que ainda não havia sido salvo?')) {
      ($('#doc-title') as HTMLInputElement).value = recovery.title ?? activeTitle();
      const recoverableFields = ['meta-description','meta-date','meta-draft','meta-tags','banner-position','banner-fit','project-description','project-type','project-order','project-published','project-homepage','project-cover','project-banner-position','document-order','document-published','document-youtube-music'];
      for (const id of recoverableFields) {
        const field = $('#' + id) as HTMLInputElement | HTMLSelectElement | null;
        const value = recovery.meta?.[id];
        if (!field || value === undefined || value === null) continue;
        if ('checked' in field && typeof value === 'boolean') field.checked = value;
        else field.value = String(value);
      }
      state.editor?.setMarkdown(recovery.body ?? '');
      markDirty();
    } else storageRemove('writer-v2-recovery');
  } catch { storageRemove('writer-v2-recovery'); }
}
function clearRecovery() {
  if (recoveryTimer) { clearTimeout(recoveryTimer); recoveryTimer = null; }
  const raw = storageGet('writer-v2-recovery');
  if (!raw) return;
  try {
    const recovery = JSON.parse(raw);
    const projectId = state.currentDoc?.projectId ?? state.currentProject?.id ?? '';
    if (recovery.id === activeId() && recovery.kind === state.kind && (recovery.projectId ?? '') === projectId) storageRemove('writer-v2-recovery');
  } catch { storageRemove('writer-v2-recovery'); }
}
function confirmLeave(): boolean {
  if (!state.dirty) return true;
  const leave = window.confirm('Há alterações não salvas. Sair deste documento e descartar as alterações feitas desde o último salvamento?');
  if (leave) {
    state.dirty = false;
    storageRemove('writer-v2-recovery');
  }
  return leave;
}
function paletteLabel(palette: Palette): string {
  return ({ site: 'Verde-petróleo', paper: 'Papel claro', mono: 'Preto e branco', graphite: 'Cinza escuro' } as Record<Palette, string>)[palette];
}
function applyPalette(palette: Palette) {
  state.palette = palette;
  storageSet('writer-v2-palette', palette);
  document.documentElement.dataset.writerPalette = palette;
  const selector = $('#settings-palette') as HTMLSelectElement | null;
  if (selector) selector.value = palette;
  const toggle = $('#palette-toggle');
  if (toggle) {
    toggle.title = 'Paleta atual: ' + paletteLabel(palette) + ' — clique para alternar';
    toggle.setAttribute('aria-label', 'Paleta atual: ' + paletteLabel(palette) + '. Alternar paleta de escrita');
  }
}
function renderShell() {
  app.innerHTML = '<header class="v2-topbar"><a class="brand" href="/v2" id="brand-home" aria-label="Voltar à biblioteca"><span class="brand-mark">M.</span><span>WRITER<span class="brand-sub"> / ATELIÊ DE ESCRITA</span></span></a><div class="topbar-tools"><span id="status-line" role="status" aria-live="polite">Conectando ao arquivo…</span><button class="icon-button" id="palette-toggle" type="button" title="Alternar paleta de escrita" aria-label="Alternar paleta de escrita">◐</button><button class="icon-button" id="focus-toggle" type="button" title="Modo foco" aria-label="Modo foco">⤢</button><button class="icon-button" id="settings-toggle" type="button" title="Configurações do Writer" aria-label="Configurações">⚙</button></div></header><main id="v2-main"></main><div id="dialog-root"></div>';
  document.documentElement.dataset.writerPalette = state.palette;
  $('#brand-home')!.addEventListener('click', async (event) => {
    event.preventDefault();
    if (!confirmLeave()) return;
    showLibrary();
  });
  $('#palette-toggle')!.addEventListener('click', () => {
    const palettes: Palette[] = ['site', 'paper', 'mono', 'graphite'];
    const next = palettes[(palettes.indexOf(state.palette) + 1) % palettes.length];
    applyPalette(next);
    status('Paleta da interface: ' + paletteLabel(state.palette));
  });
  $('#focus-toggle')!.addEventListener('click', () => toggleFocus());
  $('#settings-toggle')!.addEventListener('click', () => showSettings());
}
async function loadCatalog() {
  const [posts, projects] = await Promise.all([
    api<PostListItem[]>('GET', '/api/posts'),
    api<ProjectListItem[]>('GET', '/api/projects'),
  ]);
  const mergedPosts = [...posts];
  const mergedProjects = [...projects];
  state.posts = mergedPosts;
  state.projects = mergedProjects;
}
function renderLibrary() {
  document.documentElement.dataset.writerPalette = state.palette;
  $('#focus-toggle')!.setAttribute('disabled', '');
  $('#palette-toggle')!.removeAttribute('disabled');
  const main = $('#v2-main')!;
  main.innerHTML = '<section class="library-page"><div class="library-intro"><div><p class="eyebrow">ARQUIVO PESSOAL / WRITER</p><h1>Biblioteca</h1><p>Encontre uma ideia, retome um rascunho ou continue um projeto.</p></div><div class="library-actions"><button class="button button-primary" id="create-post">+ Novo post</button><button class="button" id="create-project">+ Novo projeto</button></div></div><div class="library-toolbar"><label class="search-field"><span aria-hidden="true">⌕</span><input id="library-search" type="search" placeholder="Buscar posts, tags, projetos e documentos…" aria-label="Buscar na biblioteca"></label><div class="view-filters" role="group" aria-label="Filtrar conteúdo"><button class="filter-button active" data-filter="all" aria-pressed="true">Tudo</button><button class="filter-button" data-filter="draft" aria-pressed="false">Rascunhos</button><button class="filter-button" data-filter="published" aria-pressed="false">Publicados</button><button class="filter-button" data-filter="projects" aria-pressed="false">Projetos</button></div></div><div class="library-stats"><div><span>Posts</span><strong id="count-posts">0</strong></div><div><span>Rascunhos</span><strong id="count-drafts">0</strong></div><div><span>Projetos</span><strong id="count-projects">0</strong></div><div><span>Documentos</span><strong id="count-documents">0</strong></div></div><section class="library-section"><div class="section-heading"><h2 id="library-results-title">Todos os conteúdos</h2><label class="sort-label">Ordenar por <select id="library-sort"><option value="updated">Mais recentes</option><option value="title">Título</option><option value="date">Data de publicação</option></select></label></div><div id="library-results" class="library-results"></div></section><p class="library-note">Markdown continua sendo a fonte da verdade. A biblioteca organiza o conteúdo; a publicação continua sendo uma ação explícita.</p></section>';
  $('#create-post')!.addEventListener('click', createNewPost);
  $('#create-project')!.addEventListener('click', createNewProject);
  $('#library-search')!.addEventListener('input', renderLibraryResults);
  $('#library-sort')!.addEventListener('change', renderLibraryResults);
  $('#v2-main')!.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((button) => button.addEventListener('click', () => {
    $('#v2-main')!.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((item) => {
      item.classList.toggle('active', item === button);
      item.setAttribute('aria-pressed', String(item === button));
    });
    renderLibraryResults();
  }));
  renderLibraryResults();
}
function renderLibraryResults() {
  const q = ($('#library-search') as HTMLInputElement).value.trim().toLowerCase();
  const filter = $('#v2-main .filter-button.active')?.dataset.filter ?? 'all';
  const sort = ($('#library-sort') as HTMLSelectElement).value;
  $('#count-posts')!.textContent = String(state.posts.length);
  $('#count-drafts')!.textContent = String(state.posts.filter((p) => p.draft).length);
  $('#count-projects')!.textContent = String(state.projects.length);
  $('#count-documents')!.textContent = String(state.projects.reduce((sum, p) => sum + p.documents.length, 0));
  const postRows = state.posts.filter((p) => {
    const matches = !q || [p.title, p.id, ...(p.tags ?? [])].join(' ').toLowerCase().includes(q);
    return matches && (filter === 'all' || (filter === 'draft' ? p.draft : filter === 'published' ? !p.draft : false));
  }).map((p) => ({ type: 'post' as const, id: p.id, title: p.title || p.id, detail: (p.draft ? 'RASCUNHO' : 'PUBLICADO') + ' · ' + (p.tags ?? []).join(', '), date: p.pubDate, sortDate: p.updatedDate || p.pubDate, draft: p.draft }));
  const projectRows = filter === 'draft' || filter === 'published' ? [] : state.projects.filter((p) => !q || [p.title, p.id, p.description, ...p.documents.map((d) => d.title)].join(' ').toLowerCase().includes(q)).map((p) => ({ type: 'project' as const, id: p.id, title: p.title, detail: (p.type === 'rpg' ? 'SISTEMA DE RPG' : 'HISTÓRIA') + ' · ' + p.documents.length + ' DOCUMENTOS · ' + (p.published ? 'PUBLICADO' : 'RASCUNHO'), date: '', sortDate: '', draft: !p.published }));
  const rows = [...postRows, ...projectRows].sort((a, b) => sort === 'title' ? a.title.localeCompare(b.title, 'pt-BR') : sort === 'date' ? b.date.localeCompare(a.date) : b.sortDate.localeCompare(a.sortDate));
  const target = $('#library-results')!;
  if (!rows.length) {
    target.innerHTML = '<div class="empty-state"><span class="empty-glyph">∅</span><h3>Nada por aqui ainda</h3><p>Tente outro termo ou crie um novo conteúdo.</p><button class="button button-primary" id="empty-create">Criar post</button></div>';
    $('#empty-create')!.addEventListener('click', createNewPost);
    return;
  }
  target.innerHTML = rows.map((row) => '<article class="library-row"><span class="row-mark ' + (row.draft ? 'is-draft' : 'is-published') + '" aria-hidden="true"></span><button class="row-open" type="button" data-kind="' + row.type + '" data-id="' + esc(row.id) + '"><span class="row-title">' + esc(row.title) + '</span><span class="row-detail">' + esc(row.detail) + '</span></button><span class="row-date">' + esc(slugDate(row.date)) + '</span><button class="row-menu" type="button" data-menu="' + row.type + '" data-id="' + esc(row.id) + '" aria-label="Ações para ' + esc(row.title) + '">···</button></article>').join('');
  target.querySelectorAll<HTMLButtonElement>('[data-kind]').forEach((button) => button.addEventListener('click', async () => {
    if (!confirmLeave()) return;
    try {
      if (button.dataset.kind === 'post') await openPost(button.dataset.id!);
      else await openProject(button.dataset.id!);
    } catch (err) { status(formatError(err), 'error'); }
  }));
  target.querySelectorAll<HTMLButtonElement>('[data-menu]').forEach((button) => button.addEventListener('click', () => {
    if (button.dataset.menu === 'post') showPostMenu(button.dataset.id!);
    else showProjectMenu(button.dataset.id!);
  }));
}
function bindBannerFraming(previewId: string, sliderId: string) {
  const preview = $('#' + previewId) as HTMLImageElement | null;
  const slider = $('#' + sliderId) as HTMLInputElement | null;
  if (!preview || !slider) return;
  let dragging = false;
  const update = (event: PointerEvent) => {
    const rect = preview.getBoundingClientRect();
    if (!rect.height) return;
    const percent = Math.max(0, Math.min(100, Math.round(((event.clientY - rect.top) / rect.height) * 100)));
    slider.value = String(percent);
    preview.style.objectPosition = 'center ' + percent + '%';
  };
  preview.addEventListener('pointerdown', (event) => {
    if (preview.hidden) return;
    dragging = true;
    preview.setPointerCapture(event.pointerId);
    update(event);
    event.preventDefault();
  });
  preview.addEventListener('pointermove', (event) => { if (dragging) update(event); });
  const finish = (event: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    update(event);
    markDirty();
  };
  preview.addEventListener('pointerup', finish);
  preview.addEventListener('pointercancel', finish);
}
function renderWorkspace() {
  document.documentElement.dataset.writerPalette = state.palette;
  $('#focus-toggle')!.removeAttribute('disabled');
  $('#palette-toggle')!.removeAttribute('disabled');
  const main = $('#v2-main')!;
  main.innerHTML = '<section class="workspace"><div class="workspace-bar"><button class="text-button" id="back-library">← Biblioteca</button><div class="crumbs"><span id="crumb-parent">POST</span><span>/</span><span id="crumb-title">Sem título</span></div><div class="workspace-actions"><button class="button" id="outline-toggle" aria-pressed="false">Estrutura</button><button class="button" id="details-toggle" aria-pressed="false">Detalhes</button><button class="button" id="preview-toggle" aria-pressed="false">Prévia</button><button class="button" id="attach-file" title="Enviar um arquivo e inserir um link de download no texto">Anexar arquivo</button><button class="button" id="save-document">Salvar</button><button class="button button-primary" id="publish-document">Publicar</button></div></div><div class="workspace-layout"><aside class="document-sidebar" id="document-sidebar"><div class="sidebar-label">NAVEGAÇÃO</div><div id="document-tree"></div><div class="sidebar-actions" id="document-actions"></div><div class="heading-outline-section"><div class="sidebar-label">TÍTULOS DO DOCUMENTO</div><nav id="heading-outline" aria-label="Títulos do documento"><p class="tree-note">Adicione títulos para criar um sumário.</p></nav></div></aside><section class="writing-stage"><div class="document-meta"><label class="title-field"><span class="eyebrow">TÍTULO DO DOCUMENTO</span><input id="doc-title" placeholder="Dê um nome a esta ideia" autocomplete="off"></label><div id="post-fields" class="metadata-grid"><label>Descrição<input id="meta-description" placeholder="Uma frase sobre o post"></label><label>Data de publicação<input id="meta-date" type="date"></label><label class="checkbox-field"><input id="meta-draft" type="checkbox"><span>Manter como rascunho</span></label><label>Tags <input id="meta-tags" placeholder="separe tags por vírgula"></label><div class="banner-tools"><label class="file-label">Trocar / enviar banner <input id="post-banner-file" type="file" accept="image/*"></label><label>Enquadramento <input id="banner-position" type="range" min="0" max="100" value="50"></label><label>Exibição <select id="banner-fit"><option value="cover">Recortar</option><option value="fill">Imagem inteira</option></select></label><img id="post-banner-preview" class="banner-preview" alt="Prévia do banner do post" hidden><button type="button" class="button banner-remove" id="remove-post-banner" hidden>Remover banner</button></div></div><div id="project-fields" class="metadata-grid" hidden><label>Descrição<input id="project-description" placeholder="Sobre este projeto"></label><label>Tipo<select id="project-type"><option value="story">História</option><option value="rpg">Sistema de RPG</option></select></label><label>Ordem<input id="project-order" type="number" step="1"></label><label class="checkbox-field"><input id="project-published" type="checkbox"><span>Visível no site</span></label><label class="checkbox-field"><input id="project-homepage" type="checkbox"><span>Mostrar página inicial</span></label><label>Imagem de capa <input id="project-cover" placeholder="Caminho/URL da imagem"></label><label class="file-label">Trocar banner do projeto <input id="project-cover-file" type="file" accept="image/*"></label><label>Posição do banner <input id="project-banner-position" type="range" min="0" max="100" value="50"></label><div class="project-protection-controls"><span class="field-hint" id="project-protection-status">Projeto sem senha.</span><button type="button" class="button" id="toggle-project-protection">Proteger projeto inteiro</button></div><img id="project-banner-preview" class="banner-preview" alt="Prévia do banner do projeto" hidden><button type="button" class="button banner-remove" id="remove-project-banner" hidden>Remover banner</button></div><div id="document-fields" class="metadata-grid" hidden><label>Ordem<input id="document-order" type="number" step="1"></label><label class="checkbox-field"><input id="document-published" type="checkbox"><span>Capítulo publicado</span></label><label id="document-music-field" class="document-music-field">Trilha sonora sugerida (opcional)<input id="document-youtube-music" type="url" placeholder="Cole o link do vídeo do YouTube" autocomplete="url"><span class="field-hint">Cole o link normal do vídeo. O site identifica o vídeo automaticamente. Deixe vazio para ocultar.</span></label><div class="document-protection-controls"><span class="field-hint" id="document-protection-status">Este documento não tem senha.</span><button type="button" class="button" id="toggle-document-protection">Proteger com senha</button></div></div></div><div class="editor-label-row"><span class="eyebrow">EDITOR EM BLOCOS</span><span class="editor-hint">Digite / para inserir um bloco · Ctrl/⌘ + S para salvar</span></div><div id="block-host" class="block-host"></div><div id="writing-stats" class="writing-stats" aria-live="polite"><span id="word-count">0 palavras</span><span id="character-count">0 caracteres</span><span id="reading-time">1 min de leitura</span><label>Meta <input id="word-goal" type="number" min="0" step="50" placeholder="palavras" aria-label="Meta de palavras"></label><span id="goal-progress"></span></div><div id="slash-menu" class="slash-menu" role="listbox" aria-label="Inserir bloco" hidden><button role="option" data-insert-block="h1">Título 1</button><button role="option" data-insert-block="h2">Título 2</button><button role="option" data-insert-block="h3">Título 3</button><button role="option" data-insert-block="blockquote">Citação</button><button role="option" data-insert-block="pre">Código</button><button role="option" data-insert-block="ul">Lista</button><button role="option" data-insert-block="ol">Lista numerada</button><button role="option" data-insert-block="table">Tabela 3×2</button><button role="option" data-insert-block="image">Imagem por URL</button><button role="option" data-insert-block="hr">Divisor</button></div><section id="preview-pane" class="preview-pane" hidden><div class="sidebar-label">PRÉVIA PUBLICADA</div><article id="preview-content" class="prose"></article></section></section></div></section>';
  $('#back-library')!.addEventListener('click', () => { if (confirmLeave()) showLibrary(); });
  $('#save-document')!.addEventListener('click', () => void saveCurrent());
  $('#attach-file')!.addEventListener('click', () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '*/*';
    picker.addEventListener('change', () => {
      const file = picker.files?.[0];
      if (file) void uploadAttachment(file);
    }, { once: true });
    picker.click();
  });
  $('#publish-document')!.addEventListener('click', () => void publishCurrent());
  $('#outline-toggle')!.addEventListener('click', () => {
    const layout = $('.workspace-layout')!;
    const open = !layout.classList.contains('with-outline');
    layout.classList.toggle('with-outline', open);
    $('#outline-toggle')!.setAttribute('aria-pressed', String(open));
    $('#outline-toggle')!.classList.toggle('is-active', open);
  });
  $('#details-toggle')!.addEventListener('click', () => {
    const meta = $('.document-meta')!;
    const open = !meta.classList.contains('metadata-open');
    meta.classList.toggle('metadata-open', open);
    $('#details-toggle')!.setAttribute('aria-pressed', String(open));
    $('#details-toggle')!.classList.toggle('is-active', open);
  });
  $('#preview-toggle')!.addEventListener('click', () => {
    state.preview = !state.preview;
    $('#preview-pane')!.hidden = !state.preview;
    $('#preview-toggle')!.setAttribute('aria-pressed', String(state.preview));
    $('#preview-toggle')!.classList.toggle('is-active', state.preview);
    if (state.preview) renderPreview();
  });
  $('#doc-title')!.addEventListener('input', markDirty);
  $('#toggle-document-protection')?.addEventListener('click', () => void toggleDocumentProtection());
  $('#toggle-project-protection')?.addEventListener('click', () => void toggleProjectProtection());
  ['meta-description','meta-date','meta-draft','meta-tags','banner-position','banner-fit','project-description','project-type','project-order','project-published','project-homepage','project-cover','document-order','document-published','document-youtube-music','project-banner-position'].forEach((id) => {
    const el = $('#' + id);
    el?.addEventListener('change', markDirty);
    el?.addEventListener('input', markDirty);
  });
  $('#post-banner-file')!.addEventListener('change', (event) => void uploadBanner(event));
  $('#project-cover-file')!.addEventListener('change', (event) => void uploadProjectCover(event));
  $('#remove-post-banner')!.addEventListener('click', () => void removePostBanner());
  $('#remove-project-banner')!.addEventListener('click', () => void removeProjectBanner());
  bindBannerFraming('post-banner-preview', 'banner-position');
  bindBannerFraming('project-banner-preview', 'project-banner-position');
  $('#document-actions')!.addEventListener('click', (event) => void handleDocumentAction(event));
  $('#document-tree')!.addEventListener('click', (event) => void handleTreeClick(event));
  $('#slash-menu')!.querySelectorAll<HTMLButtonElement>('[data-insert-block]').forEach((button) => {
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => insertBlock(button.dataset.insertBlock!));
  });
  const host = $('#block-host')!;
  state.editor = new BlockEditor(host, () => { markDirty(); scheduleEditorMetrics(); }, uploadInlineImage, resolveImageUrl);
  $('#block-host .block-editor-toolbar')?.classList.add('v2-block-toolbar');
  bindSlashMenu();
  const goal = $('#word-goal') as HTMLInputElement | null;
  if (goal) {
    goal.value = storageGet('writer-v2-word-goal') ?? '';
    goal.addEventListener('input', () => { storageSet('writer-v2-word-goal', goal.value); updateWritingStats(); });
  }
  $('#heading-outline')?.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-heading-index]');
    if (!button) return;
    const headings = $('#block-host .block-editor-canvas')?.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6');
    const heading = headings?.[Number(button.dataset.headingIndex)];
    if (heading) {
      heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
      heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    }
  });
  document.documentElement.classList.toggle('writer-focus', state.focus);
  fillMetadata();
  renderDocumentTree();
  renderHeadingOutline(); updateWritingStats();

  if (backendMode === 'cloud') {
    // Binary assets are queued locally and published only by manual sync.
    // Protection changes still require the local backend.
    $('#remove-post-banner')?.remove();
    $('#remove-project-banner')?.remove();
    $('#toggle-project-protection')?.remove();
    $('#toggle-document-protection')?.remove();
    const publishButton = $('#publish-document');
    if (publishButton) publishButton.textContent = state.kind === 'post'
      ? 'Publicar e sincronizar'
      : 'Sincronizar com GitHub';
  }

  status('Documento aberto');
}
function askSecret(title: string, label: string): Promise<string | null> {
  return new Promise((resolve) => {
    const root = $('#dialog-root')!;
    root.insertAdjacentHTML('beforeend', '<div class="dialog-backdrop action-dialog-overlay"><section class="settings-dialog action-dialog" role="dialog" aria-modal="true" aria-labelledby="secret-dialog-title"><div class="dialog-heading"><h2 id="secret-dialog-title">' + esc(title) + '</h2><button type="button" class="icon-button" data-secret-cancel aria-label="Fechar">×</button></div><form id="secret-dialog-form"><label>' + esc(label) + '<input id="secret-dialog-value" type="password" autocomplete="current-password" required></label><div class="settings-actions"><button type="button" class="button" data-secret-cancel>Cancelar</button><button type="submit" class="button button-primary">Continuar</button></div></form></section></div>');
    const overlay = root.lastElementChild as HTMLElement;
    const finish = (value: string | null) => { overlay.remove(); resolve(value); };
    overlay.querySelectorAll('[data-secret-cancel]').forEach((button) => button.addEventListener('click', () => finish(null)));
    overlay.querySelector('#secret-dialog-form')!.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = (overlay.querySelector('#secret-dialog-value') as HTMLInputElement).value;
      finish(value || null);
    });
    (overlay.querySelector('#secret-dialog-value') as HTMLInputElement).focus();
  });
}
async function toggleDocumentProtection() {
  if (!state.currentDoc) return;
  if (state.currentProject?.file.access) { status('A senha do projeto já protege este documento.', 'warn'); return; }
  if (state.currentDoc.file.encryption) {
    if (!state.documentKey) { status('Abra o documento com a senha antes de remover a proteção.', 'error'); return; }
    if (!window.confirm('Remover a senha? Ao salvar, o Markdown voltará a ficar legível no repositório e no site.')) return;
    delete state.currentDoc.file.encryption;
    state.documentKey = null;
    fillMetadata();
    markDirty();
    status('Proteção removida em memória. Salve para gravar o Markdown sem criptografia.', 'warn');
    return;
  }
  const password = await askSecret('Proteger documento', 'Crie uma senha (mínimo de 8 caracteres)');
  if (!password) return;
  const confirmation = await askSecret('Confirmar senha', 'Digite a mesma senha novamente');
  if (!confirmation) return;
  if (password !== confirmation) { status('As senhas não coincidem.', 'error'); return; }
  try {
    const protectedData = await createDocumentEncryption(password);
    storageRemove('writer-v2-recovery');
    state.currentDoc.file.encryption = protectedData.meta;
    state.documentKey = protectedData.key;
    fillMetadata();
    markDirty();
    status('Proteção ativada. Salve o documento para criptografar o arquivo Markdown.', 'warn');
  } catch (error) { status(formatError(error), 'error'); }
}
async function toggleProjectProtection() {
  if (!state.currentProject || state.kind !== 'project') return;
  if (state.dirty && !(await saveCurrent())) return;
  const projectId = state.currentProject.id;
  try {
    let access: ProjectMeta['access'] | null = null;
    let key: CryptoKey | null = null;
    if (state.currentProject.file.access) {
      const password = await askSecret('Remover proteção do projeto', 'Digite a senha atual do projeto');
      if (!password) return;
      key = await unlockDocument(state.currentProject.file.access, password);
      access = null;
    } else {
      const password = await askSecret('Proteger projeto inteiro', 'Crie uma senha (mínimo de 8 caracteres)');
      if (!password) return;
      const confirmation = await askSecret('Confirmar senha', 'Digite a mesma senha novamente');
      if (!confirmation) return;
      if (password !== confirmation) throw new Error('As senhas não coincidem.');
      const created = await createDocumentEncryption(password);
      access = created.meta;
      key = created.key;
    }

    const documents: Array<{ kind: ProjectDocumentKind; id: string; file: ProjectDocumentMeta; body: string }> = [];
    for (const item of state.currentProject.documents) {
      const query = new URLSearchParams({ project: projectId, kind: item.kind, id: item.id });
      const doc = await api<ProjectDocument>('GET', '/api/project-document?' + query.toString());
      if (access) {
        if (doc.file.encryption) throw new Error('O documento “' + doc.file.title + '” já tem uma senha própria. Remova essa proteção antes de proteger o projeto inteiro.');
        doc.file.encryption = access;
        doc.body = await encryptDocumentBody(doc.body, key!);
      } else {
        if (!doc.file.encryption) throw new Error('O documento “' + doc.file.title + '” não está criptografado. A proteção do projeto não será removida parcialmente.');
        doc.body = await decryptDocumentBody(doc.body, key!);
        delete doc.file.encryption;
      }
      documents.push({ kind: doc.kind, id: doc.id, file: doc.file, body: doc.body });
    }
    state.currentProject = await api<Project>('POST', '/api/project/protection', { projectId, access, documents });
    state.projectKey = access ? key : null;
    state.projectKeyId = access ? projectId : null;
    state.documentKey = null;
    state.dirty = false;
    storageRemove('writer-v2-recovery');
    fillMetadata();
    status(access ? 'Proteção ativada: todos os documentos foram criptografados.' : 'Proteção removida: todos os documentos voltaram a Markdown legível.');
  } catch (error) { status(formatError(error), 'error'); }
}
function fillMetadata() {
  const isPost = state.kind === 'post';
  const isProject = state.kind === 'project';
  $('#post-fields')!.toggleAttribute('hidden', !isPost);
  $('#project-fields')!.toggleAttribute('hidden', !isProject);
  $('#document-fields')!.toggleAttribute('hidden', !(state.kind === 'chapter' || state.kind === 'supplement' || state.kind === 'document'));
  const title = $('#doc-title') as HTMLInputElement;
  if (isPost && state.currentPost) {
    const p = state.currentPost;
    title.value = p.file.title; state.editor?.setMarkdown(p.body);
    ($('#meta-description') as HTMLInputElement).value = p.file.description ?? '';
    ($('#meta-date') as HTMLInputElement).value = p.file.pubDate.slice(0, 10);
    ($('#meta-draft') as HTMLInputElement).checked = p.file.draft;
    ($('#meta-tags') as HTMLInputElement).value = (p.file.tags ?? []).join(', ');
    ($('#banner-position') as HTMLInputElement).value = String(parseInt(p.file.bannerPosition ?? '50', 10));
    ($('#banner-fit') as HTMLSelectElement).value = p.file.bannerFit ?? 'cover';
    state.bannerAvailable = Boolean(p.file.bannerPosition || p.file.bannerFit);
    const bannerPreview = $('#post-banner-preview') as HTMLImageElement;
    bannerPreview.hidden = true;
    bannerPreview.onload = () => { state.bannerAvailable = true; bannerPreview.hidden = false; const removeButton = $('#remove-post-banner') as HTMLButtonElement | null; if (removeButton) removeButton.hidden = false; bannerPreview.style.objectPosition = 'center ' + (p.file.bannerPosition ?? '50%'); bannerPreview.style.objectFit = p.file.bannerFit ?? 'cover'; };
    bannerPreview.onerror = () => { if (!p.file.bannerPosition && !p.file.bannerFit) state.bannerAvailable = false; bannerPreview.hidden = true; const removeButton = $('#remove-post-banner') as HTMLButtonElement | null; if (removeButton) removeButton.hidden = true; };
    bannerPreview.src = '/api/post-banner?post=' + encodeURIComponent(p.id) + '&v=' + Date.now();
  } else if (isProject && state.currentProject) {
    const p = state.currentProject;
    title.value = p.file.title; state.editor?.setMarkdown(p.body);
    ($('#project-description') as HTMLInputElement).value = p.file.description ?? '';
    ($('#project-type') as HTMLSelectElement).value = p.file.type;
    ($('#project-order') as HTMLInputElement).value = String(p.file.order ?? 0);
    ($('#project-published') as HTMLInputElement).checked = Boolean(p.file.published);
    ($('#project-homepage') as HTMLInputElement).checked = Boolean(p.file.showHomepage);
    ($('#project-cover') as HTMLInputElement).value = p.file.cover ?? '';
    ($('#project-banner-position') as HTMLInputElement).value = String(parseInt(p.file.bannerPosition ?? '50', 10));
    const projectProtectionStatus = $('#project-protection-status');
    const projectProtectionButton = $('#toggle-project-protection') as HTMLButtonElement | null;
    if (projectProtectionStatus) projectProtectionStatus.textContent = p.file.access ? 'Os documentos do projeto estão criptografados.' : 'Projeto sem senha.';
    if (projectProtectionButton) projectProtectionButton.textContent = p.file.access ? 'Remover senha do projeto' : 'Proteger projeto inteiro';
    const bannerPreview = $('#project-banner-preview') as HTMLImageElement;
    bannerPreview.hidden = !p.file.cover;
    if (p.file.cover) {
      const bannerName = p.file.cover.split('/').pop() || 'banner.webp';
      bannerPreview.src = '/api/project-image?project=' + encodeURIComponent(p.id) + '&name=' + encodeURIComponent(bannerName) + '&v=' + Date.now();
      bannerPreview.onload = () => { bannerPreview.hidden = false; const removeButton = $('#remove-project-banner') as HTMLButtonElement | null; if (removeButton) removeButton.hidden = false; bannerPreview.style.objectPosition = 'center ' + (p.file.bannerPosition ?? '50%'); };
      bannerPreview.onerror = () => { bannerPreview.hidden = true; const removeButton = $('#remove-project-banner') as HTMLButtonElement | null; if (removeButton) removeButton.hidden = true; };
    }
  } else if (state.currentDoc) {
    title.value = state.currentDoc.file.title; state.editor?.setMarkdown(state.currentDoc.body);
    const projectProtected = Boolean(state.currentProject?.file.access);
    const protectedDocument = Boolean(state.currentDoc.file.encryption || projectProtected);
    const protectionStatus = $('#document-protection-status');
    const protectionButton = $('#toggle-document-protection') as HTMLButtonElement | null;
    if (protectionStatus) protectionStatus.textContent = projectProtected ? 'Protegido pela senha do projeto.' : protectedDocument ? 'Conteúdo criptografado no arquivo Markdown.' : 'Este documento não tem senha.';
    if (protectionButton) { protectionButton.textContent = projectProtected ? 'Proteção do projeto ativa' : protectedDocument ? 'Remover senha' : 'Proteger com senha'; protectionButton.disabled = projectProtected; }
    ($('#document-order') as HTMLInputElement).value = String(state.currentDoc.file.order ?? 0);
    ($('#document-published') as HTMLInputElement).checked = Boolean(state.currentDoc.file.published);
    ($('#document-youtube-music') as HTMLInputElement).value = state.currentDoc.file.youtubeMusic ?? '';
    ($('#document-music-field') as HTMLElement).hidden = state.kind === 'document';
  }
  state.dirty = false;
  status('Todas as alterações salvas');
}
async function openPost(id: string) {
  state.currentPost = await api<Post>('GET', '/api/post/' + encodeURIComponent(id));
  state.currentProject = null; state.currentDoc = null; state.kind = 'post'; state.preview = false;
  renderWorkspace(); $('#crumb-parent')!.textContent = 'POST'; $('#crumb-title')!.textContent = state.currentPost.file.title;
  state.editor?.setMarkdown(state.currentPost.body); await loadGitStatus(); await restoreRecoveryIfMatches();
}
async function openProject(id: string) {
  if (state.projectKeyId !== id) { state.projectKey = null; state.projectKeyId = null; }
  state.currentProject = await api<Project>('GET', '/api/project/' + encodeURIComponent(id));
  state.currentPost = null; state.currentDoc = null; state.kind = 'project'; state.preview = false;
  renderWorkspace(); $('#crumb-parent')!.textContent = 'PROJETO'; $('#crumb-title')!.textContent = state.currentProject.file.title;
  state.editor?.setMarkdown(state.currentProject.body); await loadGitStatus(); await restoreRecoveryIfMatches();
}
async function openProjectDocument(projectId: string, kind: ProjectDocumentKind, id: string) {
  const query = new URLSearchParams({ project: projectId, kind, id });
  state.currentProject = await api<Project>('GET', '/api/project/' + encodeURIComponent(projectId));
  state.currentDoc = await api<ProjectDocument>('GET', '/api/project-document?' + query.toString());
  state.documentKey = null;
  if (state.currentProject.file.access) {
    storageRemove('writer-v2-recovery');
    if (state.projectKeyId !== projectId || !state.projectKey) {
      const password = await askSecret('Projeto protegido', 'Digite a senha do projeto');
      if (!password) throw new Error('A abertura do documento protegido foi cancelada.');
      state.projectKey = await unlockDocument(state.currentProject.file.access, password);
      state.projectKeyId = projectId;
    }
    state.documentKey = state.projectKey;
    if (!state.currentDoc.file.encryption) {
      if (state.currentDoc.body.trim()) throw new Error('Este projeto está marcado como protegido, mas um documento ainda contém texto sem criptografia. Corrija a migração antes de editá-lo.');
      state.currentDoc.file.encryption = state.currentProject.file.access;
      const encryptedEmpty = await encryptDocumentBody(state.currentDoc.body, state.documentKey);
      state.currentDoc = await api<ProjectDocument>('POST', '/api/project-document/save', { projectId, kind, id, file: state.currentDoc.file, body: encryptedEmpty });
      state.currentDoc.body = '';
    } else {
      state.currentDoc.body = await decryptDocumentBody(state.currentDoc.body, state.documentKey);
    }
  } else if (state.currentDoc.file.encryption) {
    storageRemove('writer-v2-recovery');
    const password = await askSecret('Documento protegido', 'Digite a senha para abrir este documento');
    if (!password) throw new Error('A abertura do documento protegido foi cancelada.');
    state.documentKey = await unlockDocument(state.currentDoc.file.encryption, password);
    state.currentDoc.body = await decryptDocumentBody(state.currentDoc.body, state.documentKey);
  }
  state.currentPost = null; state.kind = kind; state.preview = false;
  renderWorkspace(); $('#crumb-parent')!.textContent = state.currentProject.file.title; $('#crumb-title')!.textContent = state.currentDoc.file.title;
  state.editor?.setMarkdown(state.currentDoc.body); await loadGitStatus(); await restoreRecoveryIfMatches();
}
function renderDocumentTree() {
  const tree = $('#document-tree')!;
  const actions = $('#document-actions')!;
  if (state.kind === 'post') {
    tree.innerHTML = '<p class="tree-note">Este post é um documento independente.</p>';
    actions.innerHTML = backendMode === 'cloud'
      ? '<button class="text-button danger-text" id="delete-post">Excluir</button>'
      : '<button class="text-button" id="duplicate-post">Duplicar post</button><button class="text-button danger-text" id="delete-post">Excluir post</button>';
    $('#duplicate-post')?.addEventListener('click', () => void duplicateCurrentPost());
    $('#delete-post')!.addEventListener('click', () => void deleteCurrentPost());
    return;
  }
  if (!state.currentProject) return;
  tree.innerHTML = '<button class="tree-item ' + (state.kind === 'project' ? 'selected' : '') + '" data-open-project="' + esc(state.currentProject.id) + '"><span>▣</span><span>' + esc(state.currentProject.file.title) + '</span></button>' +
    state.currentProject.documents.map((d) => '<button class="tree-item ' + (state.currentDoc?.id === d.id && state.currentDoc?.kind === d.kind ? 'selected' : '') + '" data-doc-kind="' + d.kind + '" data-doc-id="' + esc(d.id) + '"><span>' + (d.kind === 'chapter' ? '§' : d.kind === 'supplement' ? '＋' : '≡') + '</span><span>' + esc(d.title) + '</span></button>').join('');
  actions.innerHTML = '<button class="text-button" data-create-doc="chapter">+ Novo capítulo</button><button class="text-button" data-create-doc="supplement">+ Novo suplemento</button>' +
    (backendMode === 'cloud' && state.currentDoc
      ? '<button class="text-button danger-text" data-delete-document="true">Mover documento para a lixeira</button>'
      : '');
}
function renderHeadingOutline() {
  const outline = $('#heading-outline');
  const canvas = $('#block-host .block-editor-canvas');
  if (!outline || !canvas) return;
  const headings = Array.from(canvas.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6'));
  if (!headings.length) {
    outline.innerHTML = '<p class="tree-note">Adicione títulos para criar um sumário.</p>';
    return;
  }
  outline.innerHTML = headings.map((heading, index) => {
    const level = Number(heading.tagName.slice(1));
    const title = heading.textContent?.trim() || 'Título sem texto';
    return '<button type="button" class="heading-outline-item level-' + level + '" data-heading-index="' + index + '" title="' + esc(title) + '">' + esc(title) + '</button>';
  }).join('');
}
function updateWritingStats() {
  const body = bodyNow();
  const text = body.replace(/!?(?:\[[^\]]*\])\([^)]*\)/g, ' ').replace(/<[^>]+>/g, ' ').replace(/[\`*_>#~|]/g, ' ');
  const words = text.trim() ? text.trim().split(/\s+/u).length : 0;
  const chars = body.length;
  const minutes = Math.max(1, Math.ceil(words / 220));
  const goalInput = $('#word-goal') as HTMLInputElement | null;
  const goal = Math.max(0, Number(goalInput?.value) || 0);
  const wordNode = $('#word-count'); if (wordNode) wordNode.textContent = words + (words === 1 ? ' palavra' : ' palavras');
  const charNode = $('#character-count'); if (charNode) charNode.textContent = chars + (chars === 1 ? ' caractere' : ' caracteres');
  const timeNode = $('#reading-time'); if (timeNode) timeNode.textContent = minutes + ' min de leitura';
  const progress = $('#goal-progress');
  if (progress) progress.textContent = goal > 0 ? words + '/' + goal + ' (' + Math.min(100, Math.round(words / goal * 100)) + '%)' : '';
}

async function handleTreeClick(event: Event) {
  const target = event.target as HTMLElement;
  const projectButton = target.closest<HTMLButtonElement>('[data-open-project]');
  const docButton = target.closest<HTMLButtonElement>('[data-doc-kind]');
  if (projectButton) {
    if (!confirmLeave()) return;
    await openProject(projectButton.dataset.openProject!);
  } else if (docButton) {
    if (!confirmLeave()) return;
    await openProjectDocument(state.currentProject!.id, docButton.dataset.docKind as ProjectDocumentKind, docButton.dataset.docId!);
  }
}
async function handleDocumentAction(event: Event) {
  const target = event.target as HTMLElement;
  const deleteButton = target.closest<HTMLButtonElement>('[data-delete-document]');
  if (deleteButton && state.currentProject && state.currentDoc && backendMode === 'cloud') {
    if (!confirmLeave()) return;
    if (!window.confirm('Excluir este documento do GitHub?')) return;
    const projectId = state.currentProject.id;
    try {
      await deleteProjectDocument(projectId, state.currentDoc.kind, state.currentDoc.id);
      await loadCatalog();
      await openProject(projectId);
    } catch (error) { status(formatError(error), 'error'); }
    return;
  }
  const button = target.closest<HTMLButtonElement>('[data-create-doc]');
  if (!button || !state.currentProject || !confirmLeave()) return;
  const kind = button.dataset.createDoc as 'chapter' | 'supplement';
  const title = await askText(kind === 'chapter' ? 'Novo capítulo' : 'Novo suplemento', 'Título', '', kind === 'chapter' ? 'Ex.: Capítulo 1' : 'Ex.: Material complementar');
  if (!title) return;
  try {
    if (backendMode === 'cloud') {
      const projectId = state.currentProject.id;
      const projectTarget = '/api/project/' + encodeURIComponent(projectId);
      const siblingIds = state.currentProject.documents.filter((doc) => doc.kind === kind).map((doc) => doc.id);
      const id = writerUniqueId(writerSlug(title), siblingIds);
      const path = 'content/projects/' + projectId + '/' + (kind === 'chapter' ? 'chapters' : 'supplements') + '/' + id + '.md';
      const query = new URLSearchParams({ project: projectId, kind, id });
      const targetUrl = '/api/project-document?' + query.toString();
      const nextOrder = Math.max(0, ...state.currentProject.documents.filter((doc) => doc.kind === kind).map((doc) => doc.order)) + 1;
      const doc: ProjectDocument = {
        projectId, id, kind, path, body: '',
        file: { title: title.trim(), published: true, order: nextOrder },
      };
      await createOnline<ProjectDocument>('/api/project-document/save', targetUrl, path, {
        projectId, kind, id, file: doc.file, body: '',
      });
      await loadCatalog();
      await openProjectDocument(projectId, kind, id);
      return;
    }
    const doc = await api<ProjectDocument>('POST', '/api/project-document', { projectId: state.currentProject.id, kind, title });
    await loadCatalog();
    await openProjectDocument(state.currentProject.id, doc.kind, doc.id);
  } catch (err) { status(formatError(err), 'error'); }
}
function bindSlashMenu() {
  const canvas = $('#block-host .block-editor-canvas');
  const menu = $('#slash-menu');
  const stage = $('.writing-stage');
  if (!canvas || !menu || !stage) return;

  let activeIndex = 0;
  const visibleButtons = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('[data-insert-block]'))
    .filter((button) => !button.hidden);

  const update = () => {
    const selection = window.getSelection();
    const node = selection?.anchorNode;
    if (!selection || !node || node.nodeType !== Node.TEXT_NODE || !canvas.contains(node)) {
      menu.hidden = true;
      return;
    }
    const text = node.textContent ?? '';
    const prefix = text.slice(0, selection.anchorOffset);
    const match = /(?:^|\s)\/([a-z]*)$/i.exec(prefix);
    if (!match) {
      menu.hidden = true;
      return;
    }

    const query = match[1].toLowerCase();
    menu.querySelectorAll<HTMLButtonElement>('[data-insert-block]').forEach((button) => {
      const kind = (button.dataset.insertBlock ?? '').toLowerCase();
      const label = (button.textContent ?? '').toLowerCase();
      const aliases: Record<string, string> = {
        h1: 'heading title título cabeçalho',
        h2: 'heading title título cabeçalho',
        h3: 'heading title título cabeçalho',
        blockquote: 'quote citação',
        pre: 'code código',
        ul: 'list lista marcadores',
        ol: 'ordered numbered list lista numerada ordenada',
        table: 'tabela table grid grade células',
        image: 'imagem image figura foto mídia media',
        hr: 'divider divisor separador',
      };
      const searchable = kind + ' ' + label + ' ' + (aliases[kind] ?? '');
      button.hidden = Boolean(query) && !searchable.includes(query);
    });
    const visible = visibleButtons();
    if (!visible.length) {
      menu.hidden = true;
      return;
    }
    activeIndex = Math.min(activeIndex, visible.length - 1);
    menu.hidden = false;
    visible.forEach((button, index) => {
      button.classList.toggle('is-selected', index === activeIndex);
      button.setAttribute('aria-selected', String(index === activeIndex));
    });
    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(true);
    const caret = range.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    menu.style.position = 'absolute';
    menu.style.left = Math.max(0, caret.left - stageRect.left) + 'px';
    menu.style.top = Math.max(0, caret.bottom - stageRect.top + 8) + 'px';
  };

  canvas.addEventListener('input', update);
  canvas.addEventListener('keyup', update);
  canvas.addEventListener('click', update);
  canvas.addEventListener('keydown', (event) => {
    if (menu.hidden) return;
    const visible = visibleButtons();
    if (event.key === 'Escape') {
      event.preventDefault();
      menu.hidden = true;
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      activeIndex = (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length;
      visible.forEach((button, index) => {
        button.classList.toggle('is-selected', index === activeIndex);
        button.setAttribute('aria-selected', String(index === activeIndex));
      });
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      visible[activeIndex]?.click();
    }
  });

  menu.querySelectorAll<HTMLButtonElement>('[data-insert-block]').forEach((button) => {
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => {
      state.editor?.insertBlock(button.dataset.insertBlock ?? '', true);
      menu.hidden = true;
    });
  });
}
function insertBlock(kind: string) {
  state.editor?.insertBlock(kind, true);
  const menu = $('#slash-menu');
  if (menu) menu.hidden = true;
}
function youtubeVideoId(value: string): string | null {
  if (!value.trim()) return null;
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase();
    if (!['youtube.com', 'www.youtube.com', 'music.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtu.be'].includes(host)) return null;
    const candidate = host.endsWith('youtu.be')
      ? url.pathname.split('/').filter(Boolean)[0]
      : url.searchParams.get('v') || url.pathname.match(/^\/(?:embed|shorts)\/([^/?]+)/)?.[1];
    return candidate && /^[a-zA-Z0-9_-]{11}$/.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}
function renderPreview() {
  const pane = $('#preview-content');
  if (!pane) return;
  const raw = marked.parse(bodyNow(), { async: false });
  pane.innerHTML = DOMPurify.sanitize(typeof raw === 'string' ? raw : String(raw));
  if (state.currentDoc && (state.kind === 'chapter' || state.kind === 'supplement')) {
    const videoId = youtubeVideoId(($('#document-youtube-music') as HTMLInputElement | null)?.value ?? '');
    if (videoId) {
      const music = document.createElement('aside');
      music.className = 'reading-music';
      music.innerHTML = '<p class="reading-music-label">Trilha sonora sugerida</p><div class="reading-music-player"><iframe title="Música sugerida para acompanhar a leitura" loading="lazy" allow="encrypted-media; picture-in-picture" allowfullscreen></iframe></div>';
      const frame = music.querySelector('iframe');
      if (frame) frame.src = 'https://www.youtube-nocookie.com/embed/' + videoId;
      pane.append(music);
    }
  }
}
function currentPostMeta(): PostMeta {
  const original = state.currentPost?.file;
  const date = ($('#meta-date') as HTMLInputElement).value || new Date().toISOString().slice(0, 10);
  return {
    title: ($('#doc-title') as HTMLInputElement).value.trim() || 'Sem título',
    description: ($('#meta-description') as HTMLInputElement).value.trim(),
    pubDate: original && original.pubDate.slice(0, 10) === date ? original.pubDate : date,
    tags: ($('#meta-tags') as HTMLInputElement).value.split(',').map((tag) => tag.trim()).filter(Boolean),
    draft: ($('#meta-draft') as HTMLInputElement).checked,
    ...(state.bannerAvailable ? { bannerPosition: String(($('#banner-position') as HTMLInputElement).value) + '%' } : {}),
    ...((state.bannerAvailable && ($('#banner-fit') as HTMLSelectElement).value === 'fill') ? { bannerFit: 'fill' as const } : {}),
  };
}
async function saveCurrent(): Promise<boolean> {
  if (state.saving) { status('Salvamento em andamento…', 'warn'); return false; }
  if (!state.kind) return false;
  if ((state.kind === 'chapter' || state.kind === 'supplement') && ($('#document-youtube-music') as HTMLInputElement).value.trim() && !youtubeVideoId(($('#document-youtube-music') as HTMLInputElement).value)) {
    status('Informe um link válido de vídeo do YouTube ou deixe o campo vazio.', 'error');
    return false;
  }
  const saveRevision = state.editRevision;
  state.saving = true; status('Salvando…', 'warn');
  try {
    const title = ($('#doc-title') as HTMLInputElement).value.trim() || 'Sem título';
    const body = bodyNow();
    if (state.kind === 'post' && state.currentPost) {
      const file = currentPostMeta();
      state.currentPost = await api<Post>('POST', '/api/post/save', { id: state.currentPost.id, file, body, changeDate: file.pubDate !== state.currentPost.file.pubDate });
    } else if (state.kind === 'project' && state.currentProject) {
      const old = state.currentProject.file;
      const file: ProjectMeta = { ...old, title, description: ($('#project-description') as HTMLInputElement).value.trim(), type: ($('#project-type') as HTMLSelectElement).value === 'rpg' ? 'rpg' : 'story', order: Number(($('#project-order') as HTMLInputElement).value) || 0, published: ($('#project-published') as HTMLInputElement).checked, showHomepage: ($('#project-homepage') as HTMLInputElement).checked, cover: ($('#project-cover') as HTMLInputElement).value.trim() || undefined, ...((($('#project-cover') as HTMLInputElement).value.trim()) ? { bannerPosition: String(($('#project-banner-position') as HTMLInputElement).value) + '%' } : {}) };
      state.currentProject = await api<Project>('POST', '/api/project/save', { id: state.currentProject.id, file, body });
    } else if (state.currentDoc && state.currentProject) {
      const file: ProjectDocumentMeta = { ...state.currentDoc.file, title, order: Number(($('#document-order') as HTMLInputElement).value) || 0, published: ($('#document-published') as HTMLInputElement).checked, youtubeMusic: ($('#document-youtube-music') as HTMLInputElement).value.trim() || undefined };
      if (file.encryption && !state.documentKey) throw new Error('Desbloqueie novamente o documento antes de salvá-lo.');
      const storedBody = file.encryption ? await encryptDocumentBody(body, state.documentKey!) : body;
      state.currentDoc = await api<ProjectDocument>('POST', '/api/project-document/save', { projectId: state.currentDoc.projectId, kind: state.currentDoc.kind, id: state.currentDoc.id, file, body: storedBody });
      // O editor permanece com o Markdown aberto; a cópia retornada pelo servidor é cifrada.
      state.currentDoc.body = body;
    } else {
      throw new Error('Não foi possível identificar o documento atual para salvar.');
    }
  } catch (err) {
    status(formatError(err), 'error');
    return false;
  } finally {
    state.saving = false;
  }

  if ($('#crumb-title')) $('#crumb-title')!.textContent = activeTitle();
  let catalogWarning = '';
  try {
    await loadCatalog();
    renderDocumentTree();
  } catch (err) {
    catalogWarning = 'Conteúdo salvo, mas a biblioteca não pôde ser atualizada: ' + formatError(err);
  }

  // Nunca marcar como salvo nem apagar a recuperação se houve novas edições
  // enquanto a requisição ou a atualização da biblioteca estava em andamento.
  if (state.editRevision !== saveRevision) {
    state.dirty = true;
    persistRecovery();
    status(catalogWarning || 'O conteúdo anterior foi salvo, mas há edições mais recentes ainda não salvas.', 'warn');
    return false;
  }

  state.dirty = false;
  clearRecovery();
  const savedMessage = backendMode === 'cloud' ? 'Salvo e sincronizado com o GitHub' : 'Salvo com sucesso';
  status(catalogWarning || savedMessage, catalogWarning ? 'warn' : 'ok');
  return true;
}
async function publishCurrent() {
  if (backendMode === 'cloud') {
    if (!state.kind) return;
    if (state.kind === 'post') {
      const draft = $('#meta-draft') as HTMLInputElement | null;
      if (draft?.checked) {
        draft.checked = false;
        markDirty();
      }
    }
    if (!(await saveCurrent())) return;
    status('Publicação salva e sincronizada com o GitHub.', 'ok');
    return;
  }

  if (!(await saveCurrent())) return;
  try {
    if (state.kind === 'post' && state.currentPost) {
      const file = { ...currentPostMeta(), draft: false };
      ($('#meta-draft') as HTMLInputElement).checked = false;
      // Keep the requested publication state recoverable if publishing fails after the local save.
      markDirty();
      await api('POST', '/api/publish', { id: state.currentPost.id, file, body: bodyNow(), changeDate: file.pubDate !== state.currentPost.file.pubDate });
      state.currentPost.file = { ...state.currentPost.file, ...file };
      state.dirty = false;
      clearRecovery();
    } else {
      const label = state.kind === 'project' ? 'project: ' + activeTitle() : 'project document: ' + activeTitle();
      await api('POST', '/api/git/commit', { message: label });
      await api('POST', '/api/git/push');
    }
    await loadCatalog(); await loadGitStatus(); status('Publicação concluída');
  } catch (err) {
    const message = formatError(err);
    status(state.kind ? 'Salvo localmente, mas a publicação falhou: ' + message : message, 'error');
  }
}
function writerDateStamp(): string {
  const now = new Date();
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
}
function writerSlug(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'sem-titulo';
}
function writerUniqueId(base: string, ids: string[]): string {
  let candidate = base;
  let suffix = 2;
  while (ids.includes(candidate)) candidate = base + '-' + suffix++;
  return candidate;
}
async function createNewPost() {
  const title = await askText('Criar post', 'Título do post', '', 'Ex.: Uma ideia que quero desenvolver');
  if (!title) return;
  try {
    if (backendMode === 'cloud') {
      const date = writerDateStamp();
      const id = writerUniqueId(date + '-' + writerSlug(title), state.posts.map((post) => post.id));
      const post: Post = {
        id, path: 'content/posts/' + id + '/index.md', body: '',
        file: { title, description: '', pubDate: date, tags: [], draft: true },
      };
      const targetUrl = '/api/post/' + encodeURIComponent(id);
      await createOnline<Post>('/api/post/save', targetUrl, post.path, {
        id, file: post.file, body: '', changeDate: true,
      });
      state.posts.push({ id, title, pubDate: date, draft: true, tags: [] });
      renderLibraryResults();
      await openPost(id);
      return;
    }
    const created = await api<Post>('POST', '/api/post', { title });
    await loadCatalog(); await openPost(created.id);
  } catch (err) { status(formatError(err), 'error'); }
}
async function createNewProject() {
  const title = await askText('Criar projeto', 'Nome do projeto', '', 'Ex.: Cinzas do Vale');
  if (!title) return;
  const type = await askChoice<'rpg' | 'story'>('Tipo do projeto', 'Como você classifica este projeto?', [{value:'story',label:'História'}, {value:'rpg',label:'Sistema de RPG'}]);
  if (!type) return;
  try {
    if (backendMode === 'cloud') {
      const id = writerUniqueId(writerSlug(title), state.projects.map((project) => project.id));
      const project: Project = {
        id, path: 'content/projects/' + id + '/project.md', body: '',
        file: { title: title.trim(), type, description: '', published: false, showHomepage: true, order: 0 },
        documents: [],
      };
      const targetUrl = '/api/project/' + encodeURIComponent(id);
      await createOnline<Project>('/api/project/save', targetUrl, project.path, {
        id, file: project.file, body: '',
      });
      state.projects.push({
        id, title: project.file.title, type, description: '', published: false, documents: [],
      });
      renderLibraryResults();
      await openProject(id);
      return;
    }
    const project = await api<Project>('POST', '/api/project', { title, type });
    await loadCatalog(); await openProject(project.id);
  } catch (err) { status(formatError(err), 'error'); }
}
async function prepareImageForUpload(file: File): Promise<File> {
  if (file.type === 'image/gif' || /\.gif$/i.test(file.name)) return file;
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/avif'].includes(file.type)) throw new Error('Formato não suportado. Use JPG, PNG, WebP, AVIF ou GIF.');
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error('Não foi possível abrir a imagem para conversão WebP.'); }
  try {
    const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
    const context = canvas.getContext('2d'); if (!context) throw new Error('Não foi possível preparar a imagem.');
    context.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Falha na conversão WebP.')), 'image/webp', .82));
    const base = file.name.replace(/\.[^.]+$/, '').normalize('NFC') || 'imagem';
    return new File([blob], base + '.webp', { type: 'image/webp', lastModified: Date.now() });
  } finally { bitmap.close(); }
}
function safeUploadName(value: string): string {
  const match = /\.([a-z0-9]{1,12})$/i.exec(value);
  const extension = match ? '.' + match[1].toLowerCase() : '';
  const stem = value.replace(/\.[^.]+$/, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'arquivo';
  return stem + extension;
}
async function fileBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
async function uploadCloudAsset(path: string, file: File): Promise<void> {
  if (!file.size || file.size > 2 * 1024 * 1024) throw new Error('Cada arquivo pode ter até 2 MB.');
  await writeOnline([{ type: 'asset', url: '/api/asset', path, baseSha: null, body: { content: await fileBase64(file) } }]);
}
function cloudAssetPath(file: File): string {
  const name = safeUploadName(file.name);
  if (state.kind === 'post' && state.currentPost) {
    const folder = state.currentPost.path.endsWith('/index.md') ? 'content/posts/' + state.currentPost.id : 'content/posts';
    return folder + '/' + name;
  }
  if (state.kind === 'project' && state.currentProject) return 'content/projects/' + state.currentProject.id + '/' + name;
  if (state.currentDoc) {
    const folder = state.currentDoc.kind === 'chapter' ? 'chapters' : state.currentDoc.kind === 'supplement' ? 'supplements' : '';
    return 'content/projects/' + state.currentDoc.projectId + '/' + (folder ? folder + '/' : '') + name;
  }
  throw new Error('Abra um post ou documento antes de enviar um arquivo.');
}
async function uploadInlineImage(file: File) {
  try {
    const prepared = await prepareImageForUpload(file);
    if (backendMode === 'cloud') {
      const original = safeUploadName(prepared.name);
      const extension = original.match(/\.[^.]+$/)?.[0] ?? '';
      const name = original.replace(/\.[^.]+$/, '') + '-' + Date.now() + extension;
      const stored = new File([prepared], name, { type: prepared.type });
      await uploadCloudAsset(cloudAssetPath(stored), stored);
      return { name, alt: name.replace(/\.[^.]+$/, '').replace(/[-_]/g, ' ') };
    }
    const form = new FormData(); form.append('file', prepared);
    if (state.kind === 'post' && state.currentPost) {
      return await api<{name: string; alt: string}>('POST', '/api/post/' + encodeURIComponent(state.currentPost.id) + '/image', form);
    }
    if (state.kind === 'project' && state.currentProject) {
      return await api<{name: string; alt: string}>('POST', '/api/project/' + encodeURIComponent(state.currentProject.id) + '/image', form);
    }
    if (state.currentDoc && state.currentProject) {
      form.append('projectId', state.currentDoc.projectId); form.append('kind', state.currentDoc.kind); form.append('id', state.currentDoc.id);
      return await api<{name: string; alt: string}>('POST', '/api/project-document/image', form);
    }
    return null;
  } catch (err) {
    status(formatError(err), 'error');
    return null;
  }
}

async function uploadAttachment(file: File) {
  if (!state.kind) return;
  if (state.currentProject?.file.access || state.currentDoc?.file.encryption) {
    status('Arquivos anexados são públicos no site e não podem ser adicionados a projetos protegidos.', 'error');
    return;
  }
  try {
    const form = new FormData();
    form.append('file', file);
    let scope: 'post' | 'project' | 'document';
    let id = '';
    if (state.kind === 'post' && state.currentPost) {
      scope = 'post'; id = state.currentPost.id;
    } else if (state.kind === 'project' && state.currentProject) {
      scope = 'project'; id = state.currentProject.id;
    } else if (state.currentDoc && state.currentProject) {
      scope = 'document'; id = state.currentDoc.id;
      form.append('projectId', state.currentDoc.projectId);
      form.append('kind', state.currentDoc.kind);
    } else return;
    form.append('scope', scope); form.append('id', id);
    status('Enviando arquivo…', 'warn');
    let saved: { name: string; downloadName: string; url: string };
    if (backendMode === 'cloud') {
      const downloadName = safeUploadName(file.name);
      const uniqueName = Date.now() + '-' + downloadName;
      await uploadCloudAsset('apps/blog/public/downloads/' + uniqueName, file);
      saved = { name: uniqueName, downloadName: file.name, url: '/downloads/' + uniqueName };
    } else {
      saved = await api<{ name: string; downloadName: string; url: string }>('POST', '/api/attachment', form);
    }
    const label = await askText('Link do arquivo', 'Texto que aparecerá no post', 'Baixar ' + saved.downloadName);
    if (label === null) {
      status('Arquivo enviado, mas o link não foi inserido no texto.', 'warn');
      return;
    }
    const anchor = '<a href="' + esc(saved.url) + '" download="' + esc(saved.downloadName) + '">' + esc(label) + '</a>';
    const current = bodyNow();
    state.editor?.setMarkdown((current ? current + '\n\n' : '') + anchor);
    markDirty();
    status('Arquivo anexado e link inserido. Salve e publique o conteúdo para disponibilizá-lo.', 'ok');
  } catch (err) {
    status(formatError(err), 'error');
  }
}
function resolveImageUrl(src: string) {
  if (!src || /^(?:[a-z]+:|\/\/|\/|#)/i.test(src)) return src;
  const name = src.split(/[?#]/, 1)[0].replace(/^\.\//, '');
  if (!name || name.includes('..') || name.includes('/')) return src;
  const q = 'name=' + encodeURIComponent(name);
  if (state.kind === 'post' && state.currentPost) return '/api/post-image?post=' + encodeURIComponent(state.currentPost.id) + '&' + q;
  if (state.kind === 'project' && state.currentProject) return '/api/project-image?project=' + encodeURIComponent(state.currentProject.id) + '&' + q;
  if (state.currentDoc) return '/api/project-document/image-file?project=' + encodeURIComponent(state.currentDoc.projectId) + '&kind=' + encodeURIComponent(state.currentDoc.kind) + '&id=' + encodeURIComponent(state.currentDoc.id) + '&' + q;
  return src;
}
async function removePostBanner() {
  if (!state.currentPost || !window.confirm('Remover o banner deste post? O texto e as imagens do conteúdo serão preservados.')) return;
  try {
    await api('DELETE', '/api/post/' + encodeURIComponent(state.currentPost.id) + '/banner');
    state.bannerAvailable = false;
    const preview = $('#post-banner-preview') as HTMLImageElement;
    preview.hidden = true; preview.removeAttribute('src');
    const button = $('#remove-post-banner') as HTMLButtonElement; button.hidden = true;
    ($('#banner-position') as HTMLInputElement).value = '50';
    ($('#banner-fit') as HTMLSelectElement).value = 'cover';
    markDirty(); status('Banner removido. Salve o post para registrar as alterações.');
  } catch (err) { status(formatError(err), 'error'); }
}
async function removeProjectBanner() {
  if (!state.currentProject || !window.confirm('Remover o banner deste projeto? O texto e os documentos serão preservados.')) return;
  try {
    await api('DELETE', '/api/project/' + encodeURIComponent(state.currentProject.id) + '/banner');
    ($('#project-cover') as HTMLInputElement).value = '';
    ($('#project-banner-position') as HTMLInputElement).value = '50';
    const preview = $('#project-banner-preview') as HTMLImageElement;
    preview.hidden = true; preview.removeAttribute('src');
    ($('#remove-project-banner') as HTMLButtonElement).hidden = true;
    state.currentProject.file.cover = undefined;
    state.currentProject.file.bannerPosition = undefined;
    markDirty(); status('Banner removido. Salve o projeto para registrar as alterações.');
  } catch (err) { status(formatError(err), 'error'); }
}
async function uploadBanner(event: Event) {
  const input = event.target as HTMLInputElement; const file = input.files?.[0]; if (!file || !state.currentPost) return;
  try {
    const prepared = await prepareImageForUpload(file);
    if (backendMode === 'cloud') {
      const extension = prepared.name.match(/\.[^.]+$/)?.[0] ?? '.webp';
    const name = (backendMode === 'cloud' ? 'banner-' + Date.now() : 'banner') + extension.toLowerCase();
      const folder = 'content/posts/' + state.currentPost.id;
      await uploadCloudAsset(folder + '/' + name, new File([prepared], name, { type: prepared.type }));
    } else {
      const form = new FormData(); form.append('file', prepared);
      await api('POST', '/api/post/' + encodeURIComponent(state.currentPost.id) + '/banner', form);
    }
    state.bannerAvailable = true;
    const preview = $('#post-banner-preview') as HTMLImageElement;
    preview.src = backendMode === 'cloud' ? URL.createObjectURL(prepared) : '/api/post-banner?post=' + encodeURIComponent(state.currentPost.id) + '&v=' + Date.now();
    preview.hidden = false; const removeButton = $('#remove-post-banner') as HTMLButtonElement | null; if (removeButton) removeButton.hidden = false;
    markDirty(); status(backendMode === 'cloud' ? 'Banner enviado ao GitHub; salve para registrar o enquadramento.' : 'Banner enviado; salve para registrar o enquadramento');
  }
  catch (err) { status(formatError(err), 'error'); }
  finally { input.value = ''; }
}
async function uploadProjectCover(event: Event) {
  const input = event.target as HTMLInputElement; const file = input.files?.[0]; if (!file || !state.currentProject) return;
  try {
    const prepared = await prepareImageForUpload(file);
    const extension = prepared.name.match(/\.[^.]+$/)?.[0] ?? '.webp';
    const name = (backendMode === 'cloud' ? 'banner-' + Date.now() : 'banner') + extension.toLowerCase();
    let cover: string;
    if (backendMode === 'cloud') {
      const projectId = state.currentProject.id;
      const stored = new File([prepared], name, { type: prepared.type });
      await uploadCloudAsset('apps/blog/public/projects/' + projectId + '/' + name, stored);
      cover = '/projects/' + projectId + '/' + name;
      ($('#project-banner-preview') as HTMLImageElement).src = URL.createObjectURL(prepared);
    } else {
      const form = new FormData(); form.append('file', prepared);
      const result = await api<{cover: string}>('POST', '/api/project/' + encodeURIComponent(state.currentProject.id) + '/banner', form);
      cover = result.cover;
      const previewName = cover.split('/').pop() || name;
      ($('#project-banner-preview') as HTMLImageElement).src = '/api/project-image?project=' + encodeURIComponent(state.currentProject.id) + '&name=' + encodeURIComponent(previewName) + '&v=' + Date.now();
    }
    ($('#project-cover') as HTMLInputElement).value = cover;
    const preview = $('#project-banner-preview') as HTMLImageElement;
    preview.hidden = false; const removeButton = $('#remove-project-banner') as HTMLButtonElement | null; if (removeButton) removeButton.hidden = false; state.currentProject.file.bannerPosition = String(($('#project-banner-position') as HTMLInputElement).value) + '%';
    markDirty(); status(backendMode === 'cloud' ? 'Banner enviado ao GitHub; salve para registrar o enquadramento.' : 'Banner do projeto enviado');
  } catch (err) { status(formatError(err), 'error'); }
  finally { input.value = ''; }
}
async function duplicateCurrentPost() {
  if (backendMode === 'cloud') { status('A duplicação ainda não está habilitada no modo cloud.', 'warn'); return; }
  if (!state.currentPost || !confirmLeave()) return;
  try { const post = await api<Post>('POST', '/api/post/duplicate', { id: state.currentPost.id }); await loadCatalog(); await openPost(post.id); }
  catch (err) { status(formatError(err), 'error'); }
}
async function deleteCurrentPost() {
  if (!state.currentPost || (state.dirty && !confirmLeave())) return;
  const id = state.currentPost.id;
  if (backendMode === 'cloud') {
    if (!window.confirm('Excluir este post do GitHub?')) return;
    try {
      await deletePostOnline(id);
      state.currentPost = null; state.kind = null;
      await loadCatalog(); showLibrary();
    } catch (err) { status(formatError(err), 'error'); }
    return;
  }
  if (!window.confirm('Excluir este post? Esta ação também tenta registrar e enviar a exclusão pelo Git.')) return;
  try { await api('POST', '/api/post/delete', { id }); state.currentPost = null; state.kind = null; await loadCatalog(); showLibrary(); }
  catch (err) { status(formatError(err), 'error'); }
}
function showPostMenu(id: string) {
  const actions: Array<{ label: string; danger?: boolean; run: () => void | Promise<void> }> = [
    { label: 'Abrir no editor', run: async () => { if (confirmLeave()) await openPost(id); } },
  ];
  if (backendMode === 'cloud') {
    actions.push({
      label: 'Excluir',
      danger: true,
      run: async () => {
        if (!window.confirm('Excluir este post do GitHub?')) return;
        await deletePostOnline(id);
        await loadCatalog();
        renderLibraryResults();
      },
    });
  }
  if (backendMode === 'local') {
    actions.push(
      { label: 'Duplicar post', run: async () => { if (!confirmLeave()) return; const post = await api<Post>('POST', '/api/post/duplicate', { id }); await loadCatalog(); await openPost(post.id); } },
      { label: 'Excluir post', danger: true, run: async () => { if (!window.confirm('Excluir este post e enviar a alteração ao GitHub?')) return; await api('POST', '/api/post/delete', { id }); await loadCatalog(); showLibrary(); } },
    );
  }
  showActionMenu('Ações do post', actions);
}
function showProjectMenu(id: string) {
  const actions: Array<{ label: string; danger?: boolean; run: () => void | Promise<void> }> = [
    { label: 'Abrir projeto', run: async () => { if (confirmLeave()) await openProject(id); } },
  ];
  actions.push(
    { label: 'Criar capítulo', run: async () => { if (!confirmLeave()) return; await openProject(id); const button = $('#document-actions [data-create-doc="chapter"]') as HTMLButtonElement | null; if (button) button.click(); } },
    { label: 'Criar suplemento', run: async () => { if (!confirmLeave()) return; await openProject(id); const button = $('#document-actions [data-create-doc="supplement"]') as HTMLButtonElement | null; if (button) button.click(); } },
  );
  if (backendMode === 'cloud') {
    actions.push({
      label: 'Excluir projeto',
      danger: true,
      run: async () => {
        if (!window.confirm('Excluir este projeto e seus documentos do GitHub? Imagens e anexos serão mantidos.')) return;
        await deleteProjectOnline(id);
        await loadCatalog();
        renderLibraryResults();
      },
    });
  }
  showActionMenu('Ações do projeto', actions);
}
function toggleFocus() {
  if (!state.kind) { status('Abra um documento para usar o modo foco.', 'warn'); return; }
  state.focus = !state.focus;
  document.documentElement.classList.toggle('writer-focus', state.focus);
  $('#focus-toggle')?.classList.toggle('is-active', state.focus);
  status(state.focus ? 'Modo foco ativado · Esc para sair' : 'Modo foco desativado');
}
async function loadGitStatus(quiet = false) {
  try {
    state.git = await api<GitStatus>('GET', '/api/git/status');
    const node = $('#status-line');
    if (node && !state.dirty) {
      node.textContent = 'Git · ' + state.git.branch + ' · ' + (state.git.dirty.length ? state.git.dirty.length + ' arquivo(s) alterado(s)' : 'limpo');
      node.dataset.state = 'ok';
    }
  } catch (err) {
    if (quiet) return;
    const message = 'Não foi possível consultar o estado do Git: ' + formatError(err);
    const settingsStatus = $('#settings-status');
    if (settingsStatus) settingsStatus.textContent = message;
    else if (!state.dirty) status(message, 'error');
  }
}
function showSettings() {
  const root = $('#dialog-root')!;
  root.innerHTML = '<div class="dialog-backdrop"><section class="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title"><div class="dialog-heading"><h2 id="settings-title">Configurações do Writer</h2><button id="close-settings" class="icon-button" aria-label="Fechar">×</button></div><label>Paleta da interface<select id="settings-palette"><option value="site">Verde-petróleo</option><option value="paper">Papel claro</option><option value="mono">Preto e branco</option><option value="graphite">Cinza escuro</option></select></label><label>Diretório do repositório<input id="workspace-path" placeholder="Deixe vazio para abrir o seletor de pasta"></label><div class="settings-actions"><button class="button" id="set-workspace">Selecionar workspace</button><button class="button" id="git-pull">Atualizar do Git</button><button class="button" id="git-push">Enviar commits</button></div><p id="settings-status" role="status"></p></section></div>';
  $('#close-settings')!.addEventListener('click', () => root.replaceChildren());
  if (backendMode === 'cloud') {
    $('#workspace-path')?.closest('label')?.remove();
    $('#set-workspace')?.remove();
    $('#git-push')?.remove();
  }
  const paletteSelect = $('#settings-palette') as HTMLSelectElement | null;
  if (paletteSelect) {
    paletteSelect.value = state.palette;
    paletteSelect.addEventListener('change', () => {
      applyPalette(paletteSelect.value as Palette);
      status('Paleta da interface: ' + paletteLabel(state.palette));
    });
  }
  void api<{workspace:{root:string}}>('GET', '/api/settings').then((settings) => {
    const input = $('#workspace-path') as HTMLInputElement | null;
    if (input && settings.workspace?.root) input.value = settings.workspace.root;
  }).catch((err) => {
    const message = 'Não foi possível carregar as configurações: ' + formatError(err);
    const settingsStatus = $('#settings-status');
    if (settingsStatus) settingsStatus.textContent = message;
    else status(message, 'error');
  });
  if (backendMode === 'local') {
  $('#set-workspace')!.addEventListener('click', async () => {
    const path = ($('#workspace-path') as HTMLInputElement).value.trim();
    if (state.dirty && !(await saveCurrent())) return;
    try {
      const result = await api<{root: string}>('POST', '/api/workspace', path ? { path } : {});
      showLibrary();
      ($('#workspace-path') as HTMLInputElement).value = result.root;
      ($('#settings-status')!).textContent = 'Workspace: ' + result.root;
    }
    catch (err) { ($('#settings-status')!).textContent = formatError(err); }
  });
  }
  if (backendMode === 'local') {
  const commitButton = document.createElement('button');
  commitButton.className = 'button';
  commitButton.id = 'git-commit';
  commitButton.textContent = 'Criar commit local';
  $('.settings-actions')!.append(commitButton);
  commitButton.addEventListener('click', async () => {
    if (state.dirty && !(await saveCurrent())) return;
    const message = await askText('Criar commit local', 'Mensagem do commit', 'writer: salvar alterações');
    if (!message) return;
    try { await api('POST', '/api/git/commit', { message }); ($('#settings-status')!).textContent = 'Commit criado.'; await loadGitStatus(); }
    catch (err) { ($('#settings-status')!).textContent = formatError(err); }
  });
  }
  if (backendMode === 'cloud') {
    $('#git-pull')?.remove();
  } else {
    $('#git-pull')!.addEventListener('click', async () => {
      if (state.dirty && !(await saveCurrent())) return;
      if (!window.confirm('Buscar alterações remotas? O Git pode apontar conflitos caso existam alterações incompatíveis.')) return;
      try {
        await api('POST', '/api/git/pull', {});
        showLibrary();
        ($('#settings-status')!).textContent = 'Atualização concluída.';
        await loadGitStatus();
      }
      catch (err) { ($('#settings-status')!).textContent = formatError(err); }
    });
    $('#git-push')!.addEventListener('click', async () => {
      try { await api('POST', '/api/git/push', {}); ($('#settings-status')!).textContent = 'Push concluído.'; await loadGitStatus(); }
      catch (err) { ($('#settings-status')!).textContent = formatError(err); }
    });
  }
}
async function loadBackendMode(): Promise<void> {
  try {
    const response = await fetch('/api/settings', { cache: 'no-store' });
    if (!response.ok) return;
    const settings = await response.json() as { mode?: string };
    backendMode = settings.mode === 'cloud' ? 'cloud' : 'local';
    storageSet('writer-v2-backend-mode', backendMode);
  } catch {
    status('Sem conexão com o Writer. Reconecte-se para acessar o conteúdo.', 'warn');
  }
}

function showLibrary() {
  state.editor = null; state.currentPost = null; state.currentProject = null; state.currentDoc = null; state.documentKey = null; state.projectKey = null; state.projectKeyId = null; state.kind = null; state.preview = false; state.focus = false;
  document.documentElement.classList.remove('writer-focus');
  void (async () => {
    await loadBackendMode();
    await loadCatalog();
    renderLibrary();
    status(backendMode === 'cloud' ? 'Biblioteca conectada ao GitHub' : 'Biblioteca atualizada');
  })().catch((err) => status(formatError(err), 'error'));
}
document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault(); void saveCurrent();
  }
  if (event.key === 'Escape' && state.focus) toggleFocus();
});
window.addEventListener('unhandledrejection', (event) => {
  event.preventDefault();
  status(formatError(event.reason), 'error');
});
window.addEventListener('error', (event) => {
  status(formatError(event.error ?? event.message), 'error');
});
window.setInterval(() => { if (state.kind) void loadGitStatus(true); }, 20000);
renderShell();
showLibrary();