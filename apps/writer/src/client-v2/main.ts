import './styles.css';
import { BlockEditor } from '../client/block-editor';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import type { Post, PostListItem, PostMeta, Project, ProjectListItem, ProjectDocument, ProjectDocumentKind, ProjectMeta, ProjectDocumentMeta, GitStatus } from '../shared/types';
import { createDocumentEncryption, decryptDocumentBody, encryptDocumentBody, unlockDocument } from './document-crypto';
import { clearRecoveryRecord, getStorageEstimate, listRecords, readRecovery, readRecord, removeRecord, requestPersistentStorage, restoreOfflineTrashMutation, writeOfflineMutationAndDocument, writeOfflineTrashMutation, writeRecord, writeRecovery } from './offline-store';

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
  if (key === 'writer-v2-recovery') void clearRecoveryRecord().catch(() => { /* localStorage remains the fallback */ });
}
const app = $('#app')!;
const pendingAssetUrls = new Map<string, string>();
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
function apiCacheStore(url: string): 'catalog' | 'documents' | null {
  if (/^\/api\/(?:posts|projects)(?:\?|$)/.test(url)) return 'catalog';
  if (/^\/api\/(?:post\/[^/?]+|project\/[^/?]+|project-document)(?:[/?]|$)/.test(url)) return 'documents';
  return null;
}
async function readCachedApiResponse<T>(url: string): Promise<T | null> {
  const store = apiCacheStore(url);
  if (!store) return null;
  const record = await readRecord<{ key: string; value: T }>(store, 'api:' + url);
  return record?.value ?? null;
}
async function cacheApiResponse(url: string, value: unknown): Promise<void> {
  const store = apiCacheStore(url);
  if (!store) return;
  await writeRecord(store, { key: 'api:' + url, value, cachedAt: Date.now() });
}
async function readPendingLocalResponse<T>(url: string): Promise<T | null> {
  const operations = await listRecords<OfflineSaveOperation>('operations').catch(() => []);
  if (!operations.some((operation) => operation.targetUrl === url && operation.state !== 'applied')) return null;
  return readCachedApiResponse<T>(url);
}
let offlineSaveQueued = false;

interface OfflineSaveOperation {
  [key: string]: unknown;
  id: string;
  type: 'create' | 'update' | 'delete' | 'asset';
  url: string;
  targetUrl: string;
  path: string;
  baseSha: string | null;
  body: Record<string, unknown>;
  base: Record<string, unknown>;
  state: 'pending' | 'applied' | 'conflict' | 'failed';
  createdAt: number;
  updatedAt: number;
  error?: string;
  remoteSnapshot?: Record<string, unknown>;
  trashId?: string;
}

interface OfflineTrashFile {
  targetUrl: string;
  restoreUrl: string;
  path: string;
  restoreBody: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  base: Record<string, unknown>;
  baseSha: string | null;
  priorOperation: OfflineSaveOperation | null;
}

interface OfflineTrashItem {
  [key: string]: unknown;
  id: string;
  kind: 'post' | 'project' | 'document';
  resourceKey: string;
  title: string;
  deletedAt: number;
  state: 'pending' | 'synced';
  operationIds: string[];
  files: OfflineTrashFile[];
  syncedAt?: number;
  expiresAt?: number;
}

function offlineSaveTarget(url: string, payload: Record<string, unknown>): string | null {
  if (url === '/api/post/save' && typeof payload.id === 'string') {
    return '/api/post/' + encodeURIComponent(payload.id);
  }
  if (url === '/api/project/save' && typeof payload.id === 'string') {
    return '/api/project/' + encodeURIComponent(payload.id);
  }
  if (
    url === '/api/project-document/save' &&
    typeof payload.projectId === 'string' &&
    typeof payload.kind === 'string' &&
    typeof payload.id === 'string'
  ) {
    const query = new URLSearchParams({
      project: payload.projectId,
      kind: payload.kind,
      id: payload.id,
    });
    return '/api/project-document?' + query.toString();
  }
  return null;
}

async function queueOfflineSave(url: string, rawBody: unknown): Promise<unknown | null> {
  if (backendMode === 'cloud' && !navigator.onLine) throw new Error('O Writer precisa estar online para salvar no GitHub. Suas edições não foram enviadas; reconecte-se e tente novamente.');
  if (!rawBody || typeof rawBody !== 'object' || rawBody instanceof FormData) return null;
  const body = rawBody as Record<string, unknown>;
  const targetUrl = offlineSaveTarget(url, body);
  if (!targetUrl || !body.file || typeof body.body !== 'string') return null;

  const cached = await readRecord<{ key: string; value: Record<string, unknown> }>(
    'documents',
    'api:' + targetUrl,
  );
  if (!cached?.value) return null;

  const operations = await listRecords<OfflineSaveOperation>('operations');
  const existing = operations.find((operation) =>
    operation.targetUrl === targetUrl &&
    ['pending', 'failed', 'conflict'].includes(operation.state),
  );
  if (existing?.type === 'delete') {
    throw new Error('Este documento está na lixeira. Restaure-o antes de editar novamente.');
  }
  const base = existing?.base ?? cached.value;
  const next = {
    ...cached.value,
    file: body.file,
    body: body.body,
  };
  const operation: OfflineSaveOperation = {
    id: existing?.id ?? (typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'offline-' + Date.now() + '-' + Math.random().toString(36).slice(2)),
    type: existing?.type === 'create' ? 'create' : 'update',
    url,
    targetUrl,
    path: existing?.path || String(base.path ?? ''),
    baseSha: existing ? existing.baseSha : (typeof base._sha === 'string' ? base._sha : null),
    body,
    base,
    state: existing?.state === 'conflict' ? 'conflict' : 'pending',
    createdAt: existing?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    ...(existing?.remoteSnapshot ? { remoteSnapshot: existing.remoteSnapshot } : {}),
    ...(existing?.error ? { error: existing.error } : {}),
  };

  await writeOfflineMutationAndDocument(
    operation,
    { key: 'api:' + targetUrl, value: next, cachedAt: Date.now(), pending: true },
  );
  offlineSaveQueued = true;
  await synchronizeCloudQueueNow([operation.id]);
  status('Salvo e sincronizado com o GitHub.', 'ok');
  return next;
}

async function queueOfflineCreate<T extends { id: string }>(
  url: string,
  targetUrl: string,
  path: string,
  body: Record<string, unknown>,
  value: T,
): Promise<T> {
  if (backendMode === 'cloud' && !navigator.onLine) throw new Error('Conecte-se à internet para criar conteúdo no GitHub.');
  const operations = await listRecords<OfflineSaveOperation>('operations');
  if (operations.some((operation) => operation.targetUrl === targetUrl && operation.type === 'create' && operation.state !== 'applied')) {
    throw new Error('Este conteúdo já possui uma criação pendente neste dispositivo.');
  }
  const now = Date.now();
  const operation: OfflineSaveOperation = {
    id: typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'offline-create-' + now + '-' + Math.random().toString(36).slice(2),
    type: 'create',
    url,
    targetUrl,
    path,
    baseSha: null,
    body,
    base: { body: '', file: {} },
    state: 'pending',
    createdAt: now,
    updatedAt: now,
  };
  await writeOfflineMutationAndDocument(
    operation,
    { key: 'api:' + targetUrl, value, cachedAt: now, pending: true },
  );
  offlineSaveQueued = true;
  await synchronizeCloudQueueNow([operation.id]);
  status('Conteúdo criado e sincronizado com o GitHub.', 'ok');
  return value;
}


function writerOperationId(prefix: string): string {
  return typeof crypto.randomUUID === 'function'
    ? prefix + '-' + crypto.randomUUID()
    : prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

async function queueCloudTrash(
  kind: OfflineTrashItem['kind'],
  title: string,
  resourceKey: string,
  resources: Array<{
    targetUrl: string;
    restoreUrl: string;
    value: Record<string, unknown>;
    restoreBody: Record<string, unknown>;
    deleteBody: Record<string, unknown>;
  }>,
): Promise<void> {
  if (backendMode !== 'cloud') throw new Error('A lixeira sincronizada está disponível no modo cloud.');
  if (!navigator.onLine) throw new Error('Conecte-se à internet para mover conteúdo para a lixeira.');
  if (!resources.length) throw new Error('Nenhum documento Markdown foi encontrado para excluir.');
  const existingTrash = await listRecords<OfflineTrashItem>('trash');
  if (existingTrash.some((item) => item.resourceKey === resourceKey)) {
    throw new Error('Este conteúdo já está na lixeira.');
  }
  const allOperations = await listRecords<OfflineSaveOperation>('operations');
  const now = Date.now();
  const deleteOperations: OfflineSaveOperation[] = [];
  const removeOperationIds: string[] = [];
  const files: OfflineTrashFile[] = [];
  const documents: Array<{ key: string; value: Record<string, unknown>; cachedAt: number; pending?: boolean }> = [];

  for (const resource of resources) {
    const current = resource.value;
    const prior = allOperations
      .filter((operation) => operation.targetUrl === resource.targetUrl && operation.state !== 'applied')
      .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
    if (prior?.state === 'conflict') {
      throw new Error('Resolva o conflito deste documento antes de movê-lo para a lixeira.');
    }
    const snapshot: Record<string, unknown> = {
      ...current,
      ...(prior?.body ?? {}),
      path: prior?.path || current.path,
    };
    const path = String(snapshot.path ?? '');
    if (!path) throw new Error('Um dos documentos não possui caminho válido no repositório.');
    const base = prior?.base ?? current;
    const baseSha = prior ? prior.baseSha : (typeof current._sha === 'string' ? current._sha : null);
    if (baseSha === null && prior?.type !== 'create') {
      throw new Error('Não há uma versão remota verificável para este documento. Atualize a biblioteca e tente novamente.');
    }
    const restoreBody = {
      ...resource.restoreBody,
      ...(snapshot.file && typeof snapshot.file === 'object' ? { file: snapshot.file } : {}),
      ...(typeof snapshot.body === 'string' ? { body: snapshot.body } : {}),
    };
    files.push({
      targetUrl: resource.targetUrl,
      restoreUrl: resource.restoreUrl,
      path,
      restoreBody,
      snapshot,
      base,
      baseSha,
      priorOperation: prior,
    });
    if (prior) removeOperationIds.push(prior.id);
    documents.push({
      key: 'api:' + resource.targetUrl,
      value: snapshot,
      cachedAt: now,
      pending: Boolean(prior),
    });

    // A create that has never reached GitHub is simply removed from the queue;
    // its content remains recoverable from this trash snapshot.
    if (baseSha !== null) {
      deleteOperations.push({
        id: writerOperationId('trash-delete'),
        type: 'delete',
        url: resource.targetUrl,
        targetUrl: resource.targetUrl,
        path,
        baseSha,
        body: { ...snapshot, ...resource.deleteBody },
        base,
        state: 'pending',
        createdAt: now,
        updatedAt: now,
        trashId: '',
      });
    }
  }

  const trashId = writerOperationId('trash');
  for (const operation of deleteOperations) operation.trashId = trashId;
  const hasRemoteDeletes = deleteOperations.length > 0;
  const item: OfflineTrashItem = {
    id: trashId,
    kind,
    resourceKey,
    title,
    deletedAt: now,
    state: hasRemoteDeletes ? 'pending' : 'synced',
    operationIds: deleteOperations.map((operation) => operation.id),
    files,
    ...(!hasRemoteDeletes ? { syncedAt: now, expiresAt: now + 30 * 24 * 60 * 60 * 1000 } : {}),
  };

  await writeOfflineTrashMutation(deleteOperations, item, documents, [...new Set(removeOperationIds)]);
  offlineSaveQueued = hasRemoteDeletes || offlineSaveQueued;
  if (deleteOperations.length) await synchronizeCloudQueueNow(deleteOperations.map((operation) => operation.id));
  status('Conteúdo movido para a lixeira e sincronizado com o GitHub.', 'ok');
}

async function queueCloudPostDelete(id: string): Promise<void> {
  const targetUrl = '/api/post/' + encodeURIComponent(id);
  const post = await api<Post>('GET', targetUrl) as Post & { _sha?: string };
  await queueCloudTrash('post', post.file.title, 'post:' + id, [{
    targetUrl,
    restoreUrl: '/api/post/save',
    value: post as unknown as Record<string, unknown>,
    restoreBody: { id, file: post.file, body: post.body, changeDate: false },
    deleteBody: { id },
  }]);
}

async function queueCloudDocumentDelete(projectId: string, kind: ProjectDocumentKind, id: string): Promise<void> {
  const targetUrl = '/api/project-document?' + new URLSearchParams({ project: projectId, kind, id }).toString();
  const doc = await api<ProjectDocument>('GET', targetUrl) as ProjectDocument & { _sha?: string };
  await queueCloudTrash('document', doc.file.title, 'document:' + projectId + ':' + kind + ':' + id, [{
    targetUrl,
    restoreUrl: '/api/project-document/save',
    value: doc as unknown as Record<string, unknown>,
    restoreBody: { projectId, kind, id, file: doc.file, body: doc.body },
    deleteBody: { id, projectId, kind },
  }]);
}

async function queueCloudProjectDelete(id: string): Promise<void> {
  const targetUrl = '/api/project/' + encodeURIComponent(id);
  const project = await api<Project>('GET', targetUrl) as Project & { _sha?: string };
  const resources: Array<{
    targetUrl: string;
    restoreUrl: string;
    value: Record<string, unknown>;
    restoreBody: Record<string, unknown>;
    deleteBody: Record<string, unknown>;
  }> = [{
    targetUrl,
    restoreUrl: '/api/project/save',
    value: project as unknown as Record<string, unknown>,
    restoreBody: { id, file: project.file, body: project.body },
    deleteBody: { id, projectId: id },
  }];
  for (const document of project.documents ?? []) {
    const docUrl = '/api/project-document?' + new URLSearchParams({
      project: id, kind: document.kind, id: document.id,
    }).toString();
    const doc = await api<ProjectDocument>('GET', docUrl) as ProjectDocument & { _sha?: string };
    resources.push({
      targetUrl: docUrl,
      restoreUrl: '/api/project-document/save',
      value: doc as unknown as Record<string, unknown>,
      restoreBody: {
        projectId: id, kind: document.kind, id: document.id,
        file: doc.file, body: doc.body,
      },
      deleteBody: { id: document.id, projectId: id, kind: document.kind },
    });
  }
  await queueCloudTrash('project', project.file.title, 'project:' + id, resources);
}

async function markTrashGroupsSynced(operations: OfflineSaveOperation[]): Promise<void> {
  const trashIds = [...new Set(operations
    .map((operation) => operation.trashId)
    .filter((id): id is string => typeof id === 'string'))];
  for (const id of trashIds) {
    const item = await readRecord<OfflineTrashItem>('trash', id);
    if (!item || item.state === 'synced') continue;
    const remaining = (await listRecords<OfflineSaveOperation>('operations'))
      .some((operation) => operation.trashId === id && operation.state !== 'applied');
    if (!remaining) {
      item.state = 'synced';
      item.syncedAt = Date.now();
      item.expiresAt = item.syncedAt + 30 * 24 * 60 * 60 * 1000;
      await writeRecord('trash', item);
    }
  }
}

async function purgeExpiredTrash(): Promise<void> {
  const now = Date.now();
  const items = await listRecords<OfflineTrashItem>('trash').catch(() => []);
  for (const item of items) {
    if (item.state !== 'synced' || typeof item.expiresAt !== 'number' || item.expiresAt > now) continue;
    for (const file of item.files) {
      const store = apiCacheStore(file.targetUrl);
      if (store) await removeRecord(store, 'api:' + file.targetUrl);
    }
    if (item.resourceKey.startsWith('post:')) {
      await removeRecord('catalog', 'selection:post:' + item.resourceKey.slice(5));
    } else if (item.resourceKey.startsWith('project:')) {
      await removeRecord('catalog', 'selection:project:' + item.resourceKey.slice(8));
    }
    // Binary assets are deliberately retained until shared-resource references
    // can be proven absent from every remaining document.
    await removeRecord('trash', item.id);
  }
}

async function restoreOfflineTrash(id: string): Promise<void> {
  const item = await readRecord<OfflineTrashItem>('trash', id);
  if (!item) return;
  const currentOperations = await listRecords<OfflineSaveOperation>('operations');
  const deleteOperations = currentOperations.filter((operation) => operation.trashId === id);
  const restoredOperations: OfflineSaveOperation[] = [];
  const documents: Array<{ key: string; value: Record<string, unknown>; cachedAt: number; pending?: boolean }> = [];
  const now = Date.now();

  for (const file of item.files) {
    documents.push({
      key: 'api:' + file.targetUrl,
      value: file.snapshot,
      cachedAt: now,
      pending: item.state === 'synced',
    });
    if (item.state === 'pending') {
      if (file.priorOperation) restoredOperations.push(file.priorOperation);
      continue;
    }
    restoredOperations.push({
      id: writerOperationId('trash-restore'),
      type: 'create',
      url: file.restoreUrl,
      targetUrl: file.targetUrl,
      path: file.path,
      baseSha: null,
      body: file.restoreBody,
      base: { body: '', file: {} },
      state: 'pending',
      createdAt: now,
      updatedAt: now,
    });
  }
  await restoreOfflineTrashMutation(
    id,
    restoredOperations,
    documents,
    deleteOperations.map((operation) => operation.id),
  );
  await loadCatalog();
  if ($('#library-results')) renderLibraryResults();
  await renderOfflineTrash();
  status(
    item.state === 'synced'
      ? 'Restauração preparada localmente · sincronize para recriar os arquivos no GitHub.'
      : 'Exclusão cancelada. O conteúdo foi restaurado na biblioteca.',
    'ok',
  );
}

async function renderOfflineTrash(): Promise<void> {
  const target = $('#offline-trash-items');
  if (!target) return;
  await purgeExpiredTrash();
  const items = (await listRecords<OfflineTrashItem>('trash')).sort((a, b) => b.deletedAt - a.deletedAt);
  if (!items.length) {
    target.innerHTML = '<p>Nenhum conteúdo na lixeira.</p>';
    return;
  }
  target.innerHTML = items.map((item) =>
    '<article class="offline-conflict-card"><div class="offline-conflict-heading"><strong>' + esc(item.title) + '</strong>' +
    '<span>' + esc(item.kind === 'post' ? 'Post' : item.kind === 'project' ? 'Projeto' : 'Documento') +
    ' · ' + esc(new Date(item.deletedAt).toLocaleString()) + ' · ' +
    (item.state === 'synced' ? 'excluído/salvo localmente · retenção de 30 dias' : 'aguardando sincronização') +
    '</span></div><button class="button" type="button" data-trash-restore="' + esc(item.id) + '">Restaurar</button></article>',
  ).join('');
  target.querySelectorAll<HTMLButtonElement>('[data-trash-restore]').forEach((button) => {
    button.addEventListener('click', () => {
      void restoreOfflineTrash(button.dataset.trashRestore!).catch((error) => status(formatError(error), 'error'));
    });
  });
}

function sameRemoteDocument(remote: Record<string, unknown>, base: Record<string, unknown>): boolean {
  if (typeof base._sha === 'string' && remote._sha !== base._sha) return false;
  return String(remote.body ?? '') === String(base.body ?? '') &&
    JSON.stringify(remote.file ?? {}) === JSON.stringify(base.file ?? {});
}

async function renderOfflineConflicts(): Promise<void> {
  const target = $('#offline-conflicts');
  if (!target) return;
  const operations = await listRecords<OfflineSaveOperation>('operations').catch(() => []);
  const conflicts = operations.filter((operation) => operation.state === 'conflict');
  if (!conflicts.length) {
    target.innerHTML = '';
    return;
  }

  target.innerHTML = '<section class="offline-conflicts-section"><h3>Conflitos que precisam de decisão</h3>' +
    conflicts.map((operation) => {
      const localBody = String(operation.body.body ?? '');
      const remoteBody = String(operation.remoteSnapshot?.body ?? '(Versão remota indisponível)');
      const title = String((operation.body.file as Record<string, unknown> | undefined)?.title ??
        operation.body.id ?? operation.targetUrl);
      return '<article class="offline-conflict-card">' +
        '<div class="offline-conflict-heading"><strong>' + esc(title) + '</strong>' +
        '<span>' + esc(operation.error ?? 'As versões divergiram.') + '</span></div>' +
        '<details><summary>Comparar texto local e remoto</summary>' +
        '<div class="offline-conflict-compare"><div><label>VERSÃO LOCAL</label><pre>' + esc(localBody) + '</pre></div>' +
        '<div><label>VERSÃO REMOTA</label><pre>' + esc(remoteBody) + '</pre></div></div>' +
        '<p>Para mesclar manualmente, ajuste o documento no editor e depois escolha “Manter local”.</p></details>' +
        '<div class="offline-conflict-actions"><button class="button" type="button" data-conflict-choice="local" data-operation-id="' + esc(operation.id) + '">Manter local</button>' +
        '<button class="button" type="button" data-conflict-choice="remote" data-operation-id="' + esc(operation.id) + '">Usar remota</button></div>' +
        '</article>';
    }).join('') + '</section>';

  target.querySelectorAll<HTMLButtonElement>('[data-conflict-choice]').forEach((button) => {
    button.addEventListener('click', () => {
      void resolveOfflineConflict(
        button.dataset.operationId!,
        button.dataset.conflictChoice as 'local' | 'remote',
      );
    });
  });
}

async function resolveOfflineConflict(
  id: string,
  choice: 'local' | 'remote',
): Promise<void> {
  const operation = await readRecord<OfflineSaveOperation>('operations', id);
  if (!operation || operation.state !== 'conflict') return;
  if (!window.confirm(
    choice === 'local'
      ? 'Manter a versão local? Na próxima sincronização, ela será enviada sobre a versão remota atual.'
      : 'Usar a versão remota? A cópia local divergente e sua operação pendente serão descartadas.',
  )) return;

  let remote = operation.remoteSnapshot;
  if (!remote) {
    const response = await fetch(operation.targetUrl, { cache: 'no-store' });
    if (!response.ok) {
      status('Não foi possível consultar a versão remota para resolver o conflito.', 'error');
      return;
    }
    remote = await response.json() as Record<string, unknown>;
  }

  if (choice === 'local') {
    // Only a create collision becomes an update. A delete remains a delete,
    // rebased to the remote SHA that the user explicitly accepted.
    if (operation.type === 'create') operation.type = 'update';
    operation.base = remote;
    operation.baseSha = typeof remote._sha === 'string' ? remote._sha : null;
    operation.path = typeof remote.path === 'string' ? remote.path : operation.path;
    operation.state = 'pending';
    operation.error = undefined;
    operation.remoteSnapshot = undefined;
    operation.updatedAt = Date.now();
    await writeRecord('operations', operation);
    status('Versão local preservada. Revise o documento e sincronize novamente.', 'warn');
  } else {
    if (operation.type === 'delete' && operation.trashId) {
      await restoreOfflineTrash(operation.trashId);
      status('Exclusão cancelada. A versão remota foi mantida.', 'ok');
      return;
    }
    await cacheApiResponse(operation.targetUrl, remote);
    await removeRecord('operations', operation.id);
    status('Versão remota escolhida. Reabra o documento para carregar a cópia remota.', 'ok');
  }
  await renderOfflineConflicts();
}

function normalizeCloudOperation(operation: OfflineSaveOperation): boolean {
  const legacy = operation as unknown as { type?: unknown; action?: unknown; operation?: unknown };
  const rawType = String(legacy.type ?? legacy.action ?? legacy.operation ?? '').toLowerCase();
  if (['create', 'update', 'delete', 'asset'].includes(rawType)) return true;
  const body = operation.body && typeof operation.body === 'object' ? operation.body : {};
  const route = String(operation.url ?? '');
  let inferred: OfflineSaveOperation['type'] | null = null;
  // IndexedDB survives deployments: adapt known records from earlier Writer V2 builds.
  if ((route === '/api/asset' || route.startsWith('/api/asset?') || operation.targetUrl.startsWith('/api/asset?')) && typeof body.content === 'string') inferred = 'asset';
  else if (operation.trashId || ['remove', 'trash', 'delete-file', 'delete_file'].includes(rawType)) inferred = 'delete';
  else if (['restore', 'restore-file', 'restore_file', 'insert', 'new', 'create-file', 'create_file'].includes(rawType)) inferred = operation.baseSha ? 'update' : 'create';
  else if (['save', 'publish', 'write', 'upsert', 'mutation', 'update-file', 'update_file',
    'insert', 'new', 'create-file', 'create_file', 'post', 'project', 'document'].includes(rawType) ||
    ['/api/post/save', '/api/project/save', '/api/project-document/save'].includes(route)) inferred = operation.baseSha ? 'update' : 'create';
  if (!inferred) return false;
  operation.type = inferred;
  operation.updatedAt = Date.now();
  return true;
}

async function synchronizeCloudOperations(
  operations: OfflineSaveOperation[],
  report: (message: string, mode?: 'ok' | 'warn' | 'error') => void,
): Promise<void> {
  const ready: OfflineSaveOperation[] = [];
  const alreadyAbsent: OfflineSaveOperation[] = [];
  const blockedTrashIds = new Set<string>();
  let failures = 0;
  let migratedOperations = 0;
  let unsupportedOperations = 0;
  let conflicts = operations.filter((operation) => operation.state === 'conflict').length;
  const supportedOperations: OfflineSaveOperation[] = [];
  for (const operation of operations) {
    const previousType = String((operation as unknown as { type?: unknown }).type ?? '');
    if (!normalizeCloudOperation(operation)) {
      operation.state = 'failed';
      operation.error = 'Operação antiga não identificada com segurança. O registro foi preservado neste dispositivo.';
      operation.updatedAt = Date.now();
      await writeRecord('operations', operation);
      unsupportedOperations += 1;
      failures += 1;
      continue;
    }
    if (operation.type !== previousType) {
      await writeRecord('operations', operation);
      migratedOperations += 1;
    }
    supportedOperations.push(operation);
  }
  operations = supportedOperations;
  for (const operation of operations) {
    if (operation.state === 'conflict' && operation.trashId) blockedTrashIds.add(operation.trashId);
  }

  for (const operation of operations) {
    if (operation.state === 'conflict') continue;
    if (operation.state === 'applied') continue;
    if (operation.type === 'asset') {
      if (!operation.path || typeof operation.body.content !== 'string') {
        operation.state = 'failed';
        operation.error = 'O arquivo pendente está incompleto. Selecione-o novamente.';
        operation.updatedAt = Date.now();
        await writeRecord('operations', operation);
        failures += 1;
      } else ready.push(operation);
      continue;
    }
    if (!operation.path || ((operation.type === 'update' || operation.type === 'delete') && !operation.baseSha)) {
      operation.state = 'failed';
      operation.error = 'A cópia local não contém a referência da versão remota. Baixe o documento novamente antes de sincronizar.';
      operation.updatedAt = Date.now();
      await writeRecord('operations', operation);
      failures += 1;
      continue;
    }

    try {
      const response = await fetch(operation.targetUrl, {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (operation.type === 'create' && response.status === 404) {
        ready.push(operation);
        continue;
      }
      if (operation.type === 'delete' && response.status === 404) {
        alreadyAbsent.push(operation);
        continue;
      }
      if (!response.ok) throw new Error('Não foi possível consultar a versão remota (HTTP ' + response.status + ').');
      const remote = await response.json() as Record<string, unknown>;
      if (operation.type === 'create' || !sameRemoteDocument(remote, operation.base)) {
        operation.state = 'conflict';
        operation.error = operation.type === 'create'
          ? 'Já existe um documento remoto com este identificador. O conteúdo local foi preservado.'
          : operation.type === 'delete'
            ? 'O documento mudou remotamente desde que foi movido para a lixeira.'
            : 'O documento mudou remotamente desde a última cópia local.';
        operation.remoteSnapshot = remote;
        operation.updatedAt = Date.now();
        await writeRecord('operations', operation);
        conflicts += 1;
        if (operation.trashId) blockedTrashIds.add(operation.trashId);
      } else {
        ready.push(operation);
      }
    } catch (error) {
      operation.state = 'failed';
      operation.error = formatError(error);
      operation.updatedAt = Date.now();
      await writeRecord('operations', operation);
      failures += 1;
      if (operation.trashId) blockedTrashIds.add(operation.trashId);
    }
  }

  for (let index = ready.length - 1; index >= 0; index -= 1) {
    if (ready[index].trashId && blockedTrashIds.has(ready[index].trashId!)) ready.splice(index, 1);
  }

  if (!ready.length) {
    if (alreadyAbsent.length) {
      await Promise.all(alreadyAbsent.map((operation) => removeRecord('operations', operation.id)));
      await markTrashGroupsSynced(alreadyAbsent);
      await renderOfflineTrash();
    }
    await renderOfflineConflicts();
    report(
      conflicts
        ? conflicts + ' conflito(s) preservado(s)' + (failures ? '; ' + failures + ' falha(s) de consulta.' : '.')
        : 'Nenhuma atualização pronta para sincronizar. ' + failures + ' operação(ões) continuam na fila.',
      conflicts || unsupportedOperations ? 'warn' : 'error',
    );
    return;
  }

  const makeSyncPayload = () => JSON.stringify({
    message: 'Writer: sincronização manual (' + ready.length + ' operação(ões))',
    operations: ready.map((operation) => ({
      id: operation.id,
      type: operation.type,
      path: operation.path,
      baseSha: operation.baseSha,
      url: operation.url,
      body: operation.body,
    })),
  });
  let syncPayload = makeSyncPayload();
  while (new TextEncoder().encode(syncPayload).length > 3.5 * 1024 * 1024) {
    const lastAsset = ready.map((operation, index) => operation.type === 'asset' ? index : -1).filter((index) => index >= 0).pop();
    if (lastAsset === undefined) {
      report('O lote de documentos excede o limite seguro de envio. Sincronize menos alterações por vez.', 'error');
      return;
    }
    ready.splice(lastAsset, 1);
    syncPayload = makeSyncPayload();
  }

  let response: Response;
  try {
    response = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: syncPayload,
    });
  } catch (error) {
    report('Não foi possível conectar ao backend cloud. A fila local foi preservada: ' + formatError(error), 'error');
    return;
  }

  const result = await response.json().catch(() => ({})) as { error?: string; commitSha?: string };
  if (!response.ok) {
    if (response.status === 409) {
      for (const operation of ready) {
        if (operation.type === 'asset') continue;
        try {
          const remoteResponse = await fetch(operation.targetUrl, { cache: 'no-store' });
          if (!remoteResponse.ok) continue;
          const remote = await remoteResponse.json() as Record<string, unknown>;
          if (!sameRemoteDocument(remote, operation.base)) {
            operation.state = 'conflict';
            operation.error = result.error || 'O documento mudou remotamente durante a sincronização.';
            operation.remoteSnapshot = remote;
            operation.updatedAt = Date.now();
            await writeRecord('operations', operation);
            conflicts += 1;
          }
        } catch {
          // The queued local version is kept unchanged when remote verification fails.
        }
      }
    }
    // Persist the backend's actual rejection on every operation that remains
    // pending. Otherwise synchronizeCloudQueueNow can only show a generic
    // "GitHub did not confirm" message and hide the actionable HTTP error.
    for (const operation of ready) {
      if (operation.state === 'conflict') continue;
      operation.state = 'failed';
      operation.error = result.error || ('O backend recusou a sincronização (HTTP ' + response.status + ').');
      operation.updatedAt = Date.now();
      await writeRecord('operations', operation);
    }
    await renderOfflineConflicts();
    report(
      result.error || 'O backend cloud não confirmou a sincronização. As alterações continuam guardadas neste dispositivo.',
      response.status === 409 ? 'warn' : 'error',
    );
    return;
  }

  const completed = [...ready, ...alreadyAbsent];
  // Keep object URLs alive for the currently open editor; a reload will read
  // the published asset from the cloud API instead.
  await Promise.all(completed.map((operation) => removeRecord('operations', operation.id)));
  await markTrashGroupsSynced(completed);
  for (const operation of ready) {
    if (operation.type === 'delete' || operation.type === 'asset') continue;
    try {
      const remoteResponse = await fetch(operation.targetUrl, { cache: 'no-store' });
      if (remoteResponse.ok) {
        const saved = await remoteResponse.json();
        await cacheApiResponse(operation.targetUrl, saved);
      }
    } catch {
      // The commit is authoritative; cache refresh can happen on next online read.
    }
  }

  try {
    await loadCatalog();
    await loadGitStatus();
  } catch {
    // The commit is confirmed; local editor and queued document snapshots remain safe.
  }
  await renderOfflineConflicts();
  await renderOfflineTrash();
  const syncedAssets = ready.filter((operation) => operation.type === 'asset').length;
  const syncedDocuments = ready.length - syncedAssets;
  const summary = syncedAssets && !syncedDocuments
    ? syncedAssets + ' arquivo(s) sincronizado(s) no GitHub.'
    : syncedAssets
      ? syncedDocuments + ' documento(s) e ' + syncedAssets + ' arquivo(s) sincronizado(s) no GitHub.'
      : syncedDocuments + ' documento(s) sincronizado(s) no GitHub.';
  report(
    summary + ' Commit ' + String(result.commitSha ?? '').slice(0, 7) + '.' +
      (migratedOperations ? ' ' + migratedOperations + ' operação(ões) antigas adaptadas.' : '') +
      (unsupportedOperations ? ' ' + unsupportedOperations + ' operação(ões) antigas preservadas para revisão.' : ''),
    unsupportedOperations ? 'warn' : 'ok',
  );
}

async function synchronizeCloudQueueNow(operationIds: string[]): Promise<void> {
  if (!navigator.onLine) throw new Error('Sem conexão. O Writer só salva alterações quando está online.');
  await loadBackendMode();
  if (backendMode !== 'cloud') throw new Error('A sincronização imediata exige o modo cloud.');
  const selected = (await listRecords<OfflineSaveOperation>('operations'))
    .filter((operation) => operationIds.includes(operation.id));
  if (!selected.length) return;
  await synchronizeCloudOperations(selected, (message, mode = 'ok') => status(message, mode));
  const allRemaining = await listRecords<OfflineSaveOperation>('operations');
  offlineSaveQueued = allRemaining.some((operation) => operation.state !== 'applied');
  const remaining = allRemaining
    .filter((operation) => operationIds.includes(operation.id) && operation.state !== 'applied');
  if (remaining.length) {
    const detail = remaining.map((operation) => operation.error).filter(Boolean).join(' ');
    throw new Error(detail || 'O GitHub não confirmou a operação. O conteúdo foi preservado localmente para recuperação.');
  }
}

async function synchronizeOfflineChanges(): Promise<void> {
  const settingsStatus = $('#settings-status');
  const report = (message: string, mode: 'ok' | 'warn' | 'error' = 'ok') => {
    if (settingsStatus) settingsStatus.textContent = message;
    status(message, mode);
  };
  if (!navigator.onLine) {
    report('Sem conexão. As alterações continuam guardadas neste dispositivo.', 'warn');
    return;
  }
  await loadBackendMode();

  let operations: OfflineSaveOperation[];
  try {
    operations = (await listRecords<OfflineSaveOperation>('operations'))
      .sort((a, b) => a.createdAt - b.createdAt);
  } catch (error) {
    report('Não foi possível ler a fila local: ' + formatError(error), 'error');
    return;
  }

  if (!operations.length) {
    report('Nenhuma alteração offline pendente.');
    return;
  }

  if (backendMode === 'local' && operations.some((operation) => operation.type === 'create' || operation.type === 'delete' || operation.type === 'asset')) {
    report('Há operações da biblioteca cloud na fila. Retorne ao modo cloud para sincronizá-las; os dados foram preservados.', 'error');
    return;
  }
  report('Verificando ' + operations.length + ' operação(ões) offline…', 'warn');
  if (backendMode === 'cloud') {
    await synchronizeCloudOperations(operations, report);
    return;
  }

  let conflicts = 0;
  let failures = 0;

  for (const operation of operations) {
    if (operation.state === 'conflict') {
      conflicts += 1;
      continue;
    }
    if (operation.state === 'applied') continue;

    try {
      const remoteResponse = await fetch(operation.targetUrl, {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!remoteResponse.ok) throw new Error('Não foi possível consultar a versão remota (HTTP ' + remoteResponse.status + ').');
      const remote = await remoteResponse.json() as Record<string, unknown>;

      if (!sameRemoteDocument(remote, operation.base)) {
        operation.state = 'conflict';
        operation.error = 'O documento mudou remotamente desde a última cópia local.';
        operation.remoteSnapshot = remote;
        operation.updatedAt = Date.now();
        await writeRecord('operations', operation);
        conflicts += 1;
        continue;
      }

      const saveResponse = await fetch(operation.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(operation.body),
      });
      if (!saveResponse.ok) throw new Error('O servidor recusou o salvamento (HTTP ' + saveResponse.status + ').');
      const saved = await saveResponse.json();
      operation.state = 'applied';
      operation.error = undefined;
      operation.updatedAt = Date.now();
      await writeRecord('operations', operation);
      await cacheApiResponse(operation.targetUrl, saved);
    } catch (error) {
      operation.state = 'failed';
      operation.error = formatError(error);
      operation.updatedAt = Date.now();
      await writeRecord('operations', operation);
      failures += 1;
    }
  }

  const latest = await listRecords<OfflineSaveOperation>('operations');
  const applied = latest.filter((operation) => operation.state === 'applied');
  if (applied.length) {
    try {
      await api('POST', '/api/git/commit', {
        message: 'writer: sincronização offline (' + applied.length + ' documento(s))',
      });
      await api('POST', '/api/git/push', {});
      await Promise.all(applied.map((operation) => removeRecord('operations', operation.id)));
      await loadCatalog();
    } catch (error) {
      report(
        'Os documentos foram enviados ao servidor, mas o commit/push não foi confirmado. A fila foi preservada para tentar novamente: ' + formatError(error),
        'error',
      );
      return;
    }
  }

  const remaining = await listRecords<OfflineSaveOperation>('operations');
  const pending = remaining.filter((operation) => operation.state !== 'conflict').length;
  const conflictCount = remaining.filter((operation) => operation.state === 'conflict').length;
  if (conflictCount || conflicts) {
    report(
      'Sincronização parcial: ' + applied.length + ' documento(s) enviado(s), ' +
      conflictCount + ' conflito(s) preservado(s)' + (pending ? ', ' + pending + ' pendência(s) com erro.' : '.'),
      'warn',
    );
  } else if (pending || failures) {
    report('Sincronização incompleta. ' + pending + ' operação(ões) continuam na fila.', 'warn');
  } else {
    report(applied.length + ' documento(s) sincronizado(s) e enviados ao GitHub.');
  }
  await renderOfflineConflicts();
}
async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  if (backendMode === 'cloud' && !navigator.onLine) throw new Error('O Writer está no modo online. Conecte-se à internet para acessar ou alterar a biblioteca.');
  if (backendMode === 'cloud' && method === 'GET') {
    const pending = await readPendingLocalResponse<T>(url);
    if (pending !== null) return pending;
  }
  if (backendMode === 'cloud' && method === 'POST' && offlineSaveTarget(url, (body && typeof body === 'object' ? body : {}) as Record<string, unknown>)) {
    const queued = await queueOfflineSave(url, body);
    if (queued !== null) return queued as T;
    throw new Error('Este documento precisa ser baixado para a biblioteca offline antes de ser editado no modo cloud.');
  }

  const headers: Record<string, string> = {};
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  let response: Response;
  try {
    response = await fetch(url, { method, headers, body: payload });
  } catch (error) {
    if (method === 'GET' && backendMode !== 'cloud') {
      try {
        const cached = await readCachedApiResponse<T>(url);
        if (cached !== null) {
          status('Offline · usando a última cópia local disponível', 'warn');
          return cached;
        }
      } catch {
        // Report the original network error if IndexedDB is also unavailable.
      }
    }
    if (method === 'POST' && backendMode !== 'cloud') {
      try {
        const queued = await queueOfflineSave(url, body);
        if (queued !== null) return queued as T;
      } catch {
        // Do not hide the original network error if the local queue cannot persist.
      }
    }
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
  if (response.ok && method === 'GET' && isJson) {
    try { await cacheApiResponse(url, result); }
    catch { /* network data remains usable if local quota/storage is unavailable */ }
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
  void writeRecovery(snapshot).catch(() => { /* keep the synchronous localStorage fallback */ });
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
  const indexedRecovery = await readRecovery<Record<string, unknown>>().catch(() => null);
  const legacyRaw = storageGet('writer-v2-recovery');
  let legacyRecovery: Record<string, unknown> | null = null;
  try {
    legacyRecovery = legacyRaw ? JSON.parse(legacyRaw) as Record<string, unknown> : null;
  } catch {
    legacyRecovery = null;
  }
  // localStorage remains a fallback, but an older snapshot must not shadow IndexedDB.
  const indexedTimestamp = Number(indexedRecovery?.timestamp ?? 0);
  const legacyTimestamp = Number(legacyRecovery?.timestamp ?? 0);
  const recoveryValue = indexedTimestamp > legacyTimestamp
    ? indexedRecovery
    : (legacyRecovery ?? indexedRecovery);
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
  if (!raw) { void clearRecoveryRecord().catch(() => {}); return; }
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
  if (backendMode === 'cloud') {
    const pendingCreates = (await listRecords<OfflineSaveOperation>('operations').catch(() => []))
      .filter((operation) => operation.type === 'create' && operation.state !== 'applied')
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const operation of pendingCreates) {
      const cached = await readRecord<{ key: string; value: Record<string, unknown> }>(
        'documents',
        'api:' + operation.targetUrl,
      );
      const value = cached?.value;
      if (!value) continue;
      if (operation.targetUrl.startsWith('/api/post/')) {
        const post = value as unknown as Post;
        if (!mergedPosts.some((item) => item.id === post.id)) {
          mergedPosts.push({
            id: post.id, title: post.file.title, pubDate: post.file.pubDate,
            draft: post.file.draft, tags: post.file.tags ?? [],
          });
        }
      } else if (operation.targetUrl.startsWith('/api/project/') && !operation.targetUrl.includes('?')) {
        const project = value as unknown as Project;
        if (!mergedProjects.some((item) => item.id === project.id)) {
          mergedProjects.push({
            id: project.id, title: project.file.title, type: project.file.type,
            description: project.file.description, published: project.file.published,
            ...(project.file.cover ? { cover: project.file.cover } : {}),
            documents: project.documents ?? [],
          });
        }
      } else if (operation.targetUrl.startsWith('/api/project-document?')) {
        const query = new URL(operation.targetUrl, window.location.origin).searchParams;
        const projectId = query.get('project') ?? '';
        const kind = query.get('kind') as ProjectDocumentKind;
        const doc = value as unknown as ProjectDocument;
        let project = mergedProjects.find((item) => item.id === projectId);
        if (!project) {
          const parent = await readRecord<{ key: string; value: Project }>('documents', 'api:/api/project/' + projectId);
          if (parent?.value) {
            project = {
              id: parent.value.id, title: parent.value.file.title, type: parent.value.file.type,
              description: parent.value.file.description, published: parent.value.file.published,
              ...(parent.value.file.cover ? { cover: parent.value.file.cover } : {}),
              documents: parent.value.documents ?? [],
            };
            mergedProjects.push(project);
          }
        }
        if (project && !project.documents.some((item) => item.id === doc.id && item.kind === kind)) {
          project.documents.push({
            id: doc.id, kind, title: doc.file.title, published: doc.file.published,
            order: doc.file.order, path: doc.path,
          });
        }
      }
    }
  }
  const trashItems = (await listRecords<OfflineTrashItem>('trash').catch(() => []))
    .filter((item) => item.state === 'pending' || item.state === 'synced');
  const trashedPosts = new Set(trashItems.filter((item) => item.resourceKey.startsWith('post:')).map((item) => item.resourceKey.slice(5)));
  const trashedProjects = new Set(trashItems.filter((item) => item.resourceKey.startsWith('project:')).map((item) => item.resourceKey.slice(8)));
  const trashedDocuments = new Set(trashItems
    .filter((item) => item.resourceKey.startsWith('document:'))
    .map((item) => item.resourceKey));
  state.posts = mergedPosts.filter((post) => !trashedPosts.has(post.id));
  state.projects = mergedProjects
    .filter((project) => !trashedProjects.has(project.id))
    .map((project) => ({
      ...project,
      documents: project.documents.filter((doc) =>
        !trashedDocuments.has('document:' + project.id + ':' + doc.kind + ':' + doc.id),
      ),
    }));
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
    const pendingBanner = [...pendingAssetUrls.entries()].find(([assetPath]) =>
      assetPath.startsWith('content/posts/' + p.id + '/banner-'),
    )?.[1];
    bannerPreview.src = pendingBanner ?? '/api/post-banner?post=' + encodeURIComponent(p.id) + '&v=' + Date.now();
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
      const pendingBanner = [...pendingAssetUrls.entries()].find(([assetPath]) =>
        assetPath.startsWith('apps/blog/public/projects/' + p.id + '/banner-'),
      )?.[1];
      bannerPreview.src = pendingBanner ?? '/api/project-image?project=' + encodeURIComponent(p.id) + '&name=' + encodeURIComponent(bannerName) + '&v=' + Date.now();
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
  if (backendMode === 'cloud' && state.currentProject) {
    const trashItems = await listRecords<OfflineTrashItem>('trash').catch(() => []);
    const trashedDocuments = new Set(trashItems
      .filter((item) => item.state === 'pending' || item.state === 'synced')
      .map((item) => item.resourceKey));
    state.currentProject.documents = state.currentProject.documents.filter((document) =>
      !trashedDocuments.has('document:' + id + ':' + document.kind + ':' + document.id),
    );
    const pending = (await listRecords<OfflineSaveOperation>('operations').catch(() => []))
      .filter((operation) => operation.type === 'create' && operation.targetUrl.startsWith('/api/project-document?'));
    for (const operation of pending) {
      const query = new URL(operation.targetUrl, window.location.origin).searchParams;
      if (query.get('project') !== id) continue;
      const cached = await readRecord<{ key: string; value: ProjectDocument }>('documents', 'api:' + operation.targetUrl);
      const doc = cached?.value;
      if (doc && !state.currentProject.documents.some((item) => item.id === doc.id && item.kind === doc.kind)) {
        state.currentProject.documents.push({
          id: doc.id, kind: doc.kind, title: doc.file.title,
          published: doc.file.published, order: doc.file.order, path: doc.path,
        });
      }
    }
  }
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
      ? '<button class="text-button danger-text" id="delete-post">Mover para a lixeira</button>'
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
    if (!window.confirm('Mover este documento para a lixeira? A exclusão será aplicada apenas na próxima sincronização manual.')) return;
    const projectId = state.currentProject.id;
    try {
      await queueCloudDocumentDelete(projectId, state.currentDoc.kind, state.currentDoc.id);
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
      const operations = await listRecords<OfflineSaveOperation>('operations');
      const pendingParentCreate = operations.some((operation) => operation.targetUrl === projectTarget && operation.type === 'create' && operation.state !== 'applied');
      const selection = await readRecord<OfflineLibrarySelection>('catalog', 'selection:project:' + projectId);
      if (!selection && !pendingParentCreate) {
        throw new Error('Para criar capítulos ou suplementos offline, baixe primeiro o projeto para a biblioteca offline.');
      }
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
      await queueOfflineCreate('/api/project-document/save', targetUrl, path, {
        projectId, kind, id, file: doc.file, body: '',
      }, doc);
      state.currentProject.documents.push({
        id, kind, title: doc.file.title, published: doc.file.published, order: doc.file.order, path,
      });
      await writeRecord('documents', {
        key: 'api:' + projectTarget, value: state.currentProject,
        cachedAt: Date.now(), pending: true,
      });
      await loadCatalog();
      await openProjectDocument(projectId, kind, id);
      if (state.currentProject && !state.currentProject.documents.some((item) => item.id === id && item.kind === kind)) {
        state.currentProject.documents.push({
          id, kind, title: doc.file.title, published: doc.file.published, order: doc.file.order, path,
        });
        renderDocumentTree();
      }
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
  offlineSaveQueued = false;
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
  status(catalogWarning || (offlineSaveQueued ? 'Há operações antigas aguardando recuperação' : savedMessage), catalogWarning || offlineSaveQueued ? 'warn' : 'ok');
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
      await queueOfflineCreate('/api/post/save', targetUrl, post.path, {
        id, file: post.file, body: '', changeDate: true,
      }, post);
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
      await queueOfflineCreate('/api/project/save', targetUrl, project.path, {
        id, file: project.file, body: '',
      }, project);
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
async function queueCloudAsset(path: string, file: File): Promise<void> {
  if (!navigator.onLine) throw new Error('Conecte-se à internet para enviar arquivos ao GitHub.');
  if (!file.size || file.size > 2 * 1024 * 1024) throw new Error('No modo cloud, cada arquivo pode ter até 2 MB.');
  const operations = await listRecords<OfflineSaveOperation>('operations');
  if (operations.some((item) => item.path === path && item.state !== 'applied')) throw new Error('Este arquivo já está na fila. Escolha outro nome.');
  const id = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : 'asset-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  const operation: OfflineSaveOperation = {
    id, type: 'asset', url: '/api/asset', targetUrl: '/api/asset?path=' + encodeURIComponent(path),
    path, baseSha: null, body: { content: await fileBase64(file), name: file.name, mime: file.type, size: file.size },
    base: {}, state: 'pending', createdAt: Date.now(), updatedAt: Date.now(),
  };
  await writeRecord('operations', operation);
  offlineSaveQueued = true;
  pendingAssetUrls.set(path, URL.createObjectURL(file));
  await synchronizeCloudQueueNow([operation.id]);
  status('Arquivo enviado e sincronizado com o GitHub.', 'ok');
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
      await queueCloudAsset(cloudAssetPath(stored), stored);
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
      await queueCloudAsset('apps/blog/public/downloads/' + uniqueName, file);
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
  try {
    const pendingPath = cloudAssetPath(new File([], name));
    const pendingUrl = pendingAssetUrls.get(pendingPath);
    if (pendingUrl) return pendingUrl;
  } catch { /* the current item may not have an asset folder */ }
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
      await queueCloudAsset(folder + '/' + name, new File([prepared], name, { type: prepared.type }));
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
      await queueCloudAsset('apps/blog/public/projects/' + projectId + '/' + name, stored);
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
    if (!window.confirm('Mover este post para a lixeira? A exclusão só será aplicada ao GitHub na próxima sincronização manual.')) return;
    try {
      await queueCloudPostDelete(id);
      state.currentPost = null; state.kind = null;
      await loadCatalog(); showLibrary();
    } catch (err) { status(formatError(err), 'error'); }
    return;
  }
  if (!window.confirm('Excluir este post? Esta ação também tenta registrar e enviar a exclusão pelo Git.')) return;
  try { await api('POST', '/api/post/delete', { id }); state.currentPost = null; state.kind = null; await loadCatalog(); showLibrary(); }
  catch (err) { status(formatError(err), 'error'); }
}
function offlineAssetKey(input: string): string {
  const url = new URL(input, window.location.origin);
  url.searchParams.delete('v');
  url.searchParams.sort();
  return url.href;
}

async function cacheOfflineAsset(input: string, optional = false): Promise<string | null> {
  const url = new URL(input, window.location.origin);
  if (url.origin !== window.location.origin) return null;
  const key = offlineAssetKey(url.href);
  const cached = await readRecord<{ key: string; blob: Blob }>('assets', key);
  if (cached?.blob) return key;

  try {
    const response = await fetch(url.href, { cache: 'no-store' });
    if (!response.ok) {
      if (optional && response.status === 404) return null;
      throw new Error('Não foi possível baixar um recurso offline (HTTP ' + response.status + ').');
    }
    const blob = await response.blob();
    if (blob.size === 0) throw new Error('Um recurso necessário veio vazio.');
    await writeRecord('assets', {
      key,
      blob,
      contentType: response.headers.get('Content-Type') || blob.type || 'application/octet-stream',
      size: blob.size,
      cachedAt: Date.now(),
    });
    return key;
  } catch (error) {
    if (optional) return null;
    throw error;
  }
}

function localMarkdownImageNames(markdown: string): { names: string[]; external: number } {
  const names = new Set<string>();
  let external = 0;
  const matches = [
    ...markdown.matchAll(/!\[[^\]]*\]\(\s*<?([^\s)>]+)>?/g),
    ...markdown.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi),
  ];
  for (const match of matches) {
    const raw = match[1]?.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('data:') || raw.startsWith('blob:')) continue;
    if (raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('//') || raw.startsWith('/')) {
      external += 1;
      continue;
    }
    const withoutQuery = raw.split(/[?#]/, 1)[0];
    const name = withoutQuery.startsWith('./') ? withoutQuery.slice(2) : withoutQuery;
    if (!name || name.includes('/') || name.includes('..')) {
      external += 1;
      continue;
    }
    names.add(name);
  }
  return { names: [...names], external };
}

async function cachePostOfflineAssets(post: Post): Promise<{ keys: string[]; external: number }> {
  const refs = localMarkdownImageNames(post.body);
  const keys: string[] = [];
  for (const name of refs.names) {
    const query = new URLSearchParams({ post: post.id, name });
    const key = await cacheOfflineAsset('/api/post-image?' + query.toString());
    if (key) keys.push(key);
  }
  const bannerKey = await cacheOfflineAsset('/api/post-banner?post=' + encodeURIComponent(post.id), true);
  if (bannerKey) keys.push(bannerKey);
  return { keys, external: refs.external };
}

async function cacheProjectOfflineAssets(project: Project, docs: ProjectDocument[]): Promise<{ keys: string[]; external: number }> {
  const keys: string[] = [];
  let external = 0;
  if (project.file.cover) {
    const cover = project.file.cover.split(/[?#]/, 1)[0].split('/').pop() || '';
    if (cover && !/^https?:/i.test(project.file.cover)) {
      const query = new URLSearchParams({ project: project.id, name: cover });
      const key = await cacheOfflineAsset('/api/project-image?' + query.toString(), true);
      if (key) keys.push(key);
    } else {
      external += 1;
    }
  }

  const projectRefs = localMarkdownImageNames(project.body);
  external += projectRefs.external;
  for (const name of projectRefs.names) {
    const query = new URLSearchParams({ project: project.id, name });
    const key = await cacheOfflineAsset('/api/project-image?' + query.toString());
    if (key) keys.push(key);
  }

  for (const doc of docs) {
    // Encrypted bodies intentionally remain encrypted in IndexedDB; their
    // image references cannot be inspected until the user unlocks the text.
    if (doc.body.startsWith('MOLINAS_ENC_V1:')) continue;
    const refs = localMarkdownImageNames(doc.body);
    external += refs.external;
    for (const name of refs.names) {
      const query = new URLSearchParams({
        project: doc.projectId,
        kind: doc.kind,
        id: doc.id,
        name,
      });
      const key = await cacheOfflineAsset('/api/project-document/image-file?' + query.toString());
      if (key) keys.push(key);
    }
  }
  return { keys, external };
}

interface OfflineLibrarySelection {
  key: string;
  type: 'post' | 'project';
  id: string;
  title: string;
  resourceUrls: string[];
  assetKeys: string[];
  documentCount: number;
  cachedAt: number;
}

async function savePostTextOffline(id: string): Promise<void> {
  const url = '/api/post/' + encodeURIComponent(id);
  const post = await api<Post>('GET', url);
  const resourceUrls = [url];
  const assets = await cachePostOfflineAssets(post);
  await writeRecord('catalog', {
    key: 'selection:post:' + id,
    type: 'post',
    id,
    title: post.file.title,
    resourceUrls,
    assetKeys: assets.keys,
    documentCount: 1,
    cachedAt: Date.now(),
  } satisfies OfflineLibrarySelection);
  status('Texto do post e ' + assets.keys.length + ' recurso(s) visual(is) salvos neste dispositivo.' + (assets.external ? ' ' + assets.external + ' recurso(s) externo(s) continuam exigindo rede.' : ''), 'ok');
}

async function saveProjectTextsOffline(id: string): Promise<void> {
  const projectUrl = '/api/project/' + encodeURIComponent(id);
  const project = await api<Project>('GET', projectUrl);
  const resourceUrls = [projectUrl];
  const docs = project.documents ?? [];
  const downloadedDocs: ProjectDocument[] = [];

  for (const item of docs) {
    const query = new URLSearchParams({ project: id, kind: item.kind, id: item.id });
    const url = '/api/project-document?' + query.toString();
    downloadedDocs.push(await api<ProjectDocument>('GET', url));
    resourceUrls.push(url);
  }
  const assets = await cacheProjectOfflineAssets(project, downloadedDocs);

  await writeRecord('catalog', {
    key: 'selection:project:' + id,
    type: 'project',
    id,
    title: project.file.title,
    resourceUrls,
    assetKeys: assets.keys,
    documentCount: docs.length + 1,
    cachedAt: Date.now(),
  } satisfies OfflineLibrarySelection);
  status(
    'Textos do projeto e ' + assets.keys.length + ' recurso(s) visual(is) salvos neste dispositivo.' + (assets.external ? ' ' + assets.external + ' recurso(s) externo(s) continuam exigindo rede.' : ''),
    'ok',
  );
}

async function removeOfflineLibrarySelection(type: 'post' | 'project', id: string): Promise<void> {
  const selectionKey = 'selection:' + type + ':' + id;
  const selection = await readRecord<OfflineLibrarySelection>('catalog', selectionKey);
  if (!selection) {
    status('Este conteúdo não tem seleção offline registrada.', 'warn');
    return;
  }
  const pending = await listRecords<OfflineSaveOperation>('operations');
  const blocked = pending.some((operation) => selection.resourceUrls.includes(operation.targetUrl));
  if (blocked) {
    status('Há alterações locais pendentes neste conteúdo. Sincronize ou resolva os conflitos antes de remover a cópia offline.', 'error');
    return;
  }
  if (!window.confirm('Remover os textos armazenados deste conteúdo? O conteúdo remoto no GitHub não será alterado.')) return;

  for (const url of selection.resourceUrls) {
    const store = apiCacheStore(url);
    if (store) await removeRecord(store, 'api:' + url);
  }
  for (const assetKey of selection.assetKeys ?? []) await removeRecord('assets', assetKey);
  await removeRecord('catalog', selectionKey);
  status('Cópia de texto offline removida. O conteúdo remoto foi preservado.', 'ok');
}

function formatStorageBytes(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'indisponível';
  if (value < 1024) return value + ' B';
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
  if (value < 1024 * 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB';
  return (value / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

async function refreshOfflineStorageInfo(): Promise<void> {
  const usage = $('#offline-storage-usage');
  const persistence = $('#offline-storage-persistence');
  const selections = $('#offline-storage-selections');
  if (!usage || !persistence || !selections) return;

  try {
    const estimate = await getStorageEstimate();
    usage.textContent = estimate
      ? formatStorageBytes(estimate.usage) + ' usados de ' + formatStorageBytes(estimate.quota)
      : 'Estimativa de armazenamento não suportada neste navegador.';
  } catch {
    usage.textContent = 'Não foi possível consultar o espaço utilizado.';
  }

  try {
    const stored = await navigator.storage?.persisted?.();
    persistence.textContent = stored === true
      ? 'Armazenamento persistente concedido.'
      : stored === false
        ? 'Armazenamento persistente ainda não concedido.'
        : 'Status de persistência não disponível.';
  } catch {
    persistence.textContent = 'Não foi possível consultar a persistência.';
  }

  try {
    const records = await listRecords<OfflineLibrarySelection>('catalog');
    const selected = records.filter((record) => record.key.startsWith('selection:'));
    selections.textContent = selected.length
      ? selected.map((item) => item.title + ' (' + item.documentCount + ' texto(s))').join(' · ')
      : 'Nenhum conteúdo selecionado para uso offline.';
  } catch {
    selections.textContent = 'Não foi possível listar a biblioteca offline.';
  }
}

async function requestOfflineStoragePersistence(): Promise<void> {
  const result = await requestPersistentStorage();
  const target = $('#offline-storage-persistence');
  if (target) {
    target.textContent = result
      ? 'Armazenamento persistente concedido pelo navegador.'
      : 'O navegador não concedeu armazenamento persistente. Evite limpar os dados do site.';
  }
  await refreshOfflineStorageInfo();
}

function showPostMenu(id: string) {
  const actions: Array<{ label: string; danger?: boolean; run: () => void | Promise<void> }> = [
    { label: 'Abrir no editor', run: async () => { if (confirmLeave()) await openPost(id); } },
  ];
  if (backendMode === 'cloud') {
    actions.push({
      label: 'Mover para a lixeira',
      danger: true,
      run: async () => {
        if (!window.confirm('Mover este post para a lixeira e sincronizar a exclusão com o GitHub?')) return;
        await queueCloudPostDelete(id);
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
  if (backendMode === 'local') {
    actions.push(
      { label: 'Criar capítulo', run: async () => { if (!confirmLeave()) return; const title = await askText('Novo capítulo', 'Título do capítulo'); if (!title) return; const doc = await api<ProjectDocument>('POST', '/api/project-document', { projectId: id, kind: 'chapter', title }); await loadCatalog(); await openProjectDocument(id, doc.kind, doc.id); } },
      { label: 'Criar suplemento', run: async () => { if (!confirmLeave()) return; const title = await askText('Novo suplemento', 'Título do suplemento'); if (!title) return; const doc = await api<ProjectDocument>('POST', '/api/project-document', { projectId: id, kind: 'supplement', title }); await loadCatalog(); await openProjectDocument(id, doc.kind, doc.id); } },
    );
  } else {
    actions.push({
      label: 'Mover projeto para a lixeira',
      danger: true,
      run: async () => {
        if (!window.confirm('Mover este projeto e seus documentos Markdown para a lixeira e sincronizar a exclusão com o GitHub? Imagens e anexos serão mantidos no repositório.')) return;
        await queueCloudProjectDelete(id);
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
async function refreshCloudOfflineSelections(): Promise<void> {
  const report = (message: string, mode: 'ok' | 'warn' | 'error' = 'ok') => {
    const target = $('#settings-status');
    if (target) target.textContent = message;
    status(message, mode);
  };
  if (!navigator.onLine) {
    report('Sem conexão. As cópias locais foram mantidas.', 'warn');
    return;
  }

  const selections = (await listRecords<OfflineLibrarySelection>('catalog'))
    .filter((selection) => selection.key.startsWith('selection:'));
  const operations = await listRecords<OfflineSaveOperation>('operations');
  const pendingTargets = new Set(
    operations.filter((operation) => operation.state !== 'applied').map((operation) => operation.targetUrl),
  );
  let refreshed = 0;
  let skipped = 0;
  let failed = 0;

  try {
    await api('GET', '/api/posts');
    await api('GET', '/api/projects');
  } catch (error) {
    report('Não foi possível atualizar o catálogo remoto: ' + formatError(error), 'error');
    return;
  }

  for (const selection of selections) {
    for (const url of selection.resourceUrls) {
      if (pendingTargets.has(url)) { skipped += 1; continue; }
      try {
        const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const value = await response.json();
        const store = apiCacheStore(url);
        if (store) await writeRecord(store, { key: 'api:' + url, value, cachedAt: Date.now() });
        refreshed += 1;
      } catch {
        // Preserve the previous cached version if remote fetch fails or the file was deleted.
        failed += 1;
      }
    }

    for (const assetUrl of selection.assetKeys ?? []) {
      try {
        const response = await fetch(assetUrl, { cache: 'no-store', credentials: 'same-origin' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        refreshed += 1;
      } catch {
        failed += 1;
      }
    }
  }

  await refreshOfflineStorageInfo();
  await loadCatalog();
  if ($('#library-results')) renderLibraryResults();
  report(
    'Atualização concluída: ' + refreshed + ' recurso(s) recebido(s)' +
    (skipped ? ', ' + skipped + ' mantido(s) por alterações locais pendentes' : '') +
    (failed ? ', ' + failed + ' cópia(s) anterior(es) preservada(s) por falha remota' : '') + '.',
    skipped || failed ? 'warn' : 'ok',
  );
}

function showSettings() {
  const root = $('#dialog-root')!;
  root.innerHTML = '<div class="dialog-backdrop"><section class="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title"><div class="dialog-heading"><h2 id="settings-title">Configurações do Writer</h2><button id="close-settings" class="icon-button" aria-label="Fechar">×</button></div><p>' + (backendMode === 'cloud' ? 'Writer conectado ao GitHub. A biblioteca exige conexão e cada alteração é enviada automaticamente.' : 'Estas ações operam no repositório local configurado para o Writer.') + '</p><label>Paleta da interface<select id="settings-palette"><option value="site">Verde-petróleo</option><option value="paper">Papel claro</option><option value="mono">Preto e branco</option><option value="graphite">Cinza escuro</option></select></label><label>Diretório do repositório<input id="workspace-path" placeholder="Deixe vazio para abrir o seletor de pasta"></label><p class="field-hint">O Writer funciona online. Operações antigas que já estavam neste dispositivo foram preservadas e podem ser recuperadas manualmente; novas alterações são sincronizadas automaticamente.</p><div class="settings-actions"><button class="button" id="set-workspace">Selecionar workspace</button><button class="button" id="sync-offline">Recuperar operações anteriores</button><button class="button" id="git-pull">Atualizar do Git</button><button class="button" id="git-push">Enviar commits</button></div><div id="offline-conflicts"></div><section class="offline-storage-panel"><h3>Lixeira</h3><p>Novas exclusões são sincronizadas imediatamente. Itens sincronizados ficam recuperáveis por 30 dias; exclusões antigas ainda pendentes podem exigir recuperação manual.</p><div id="offline-trash-items"></div></section><p id="settings-status" role="status"></p></section></div>';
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
  $('#sync-offline')!.addEventListener('click', () => void synchronizeOfflineChanges());
  void renderOfflineConflicts();
  void renderOfflineTrash();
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
    const pullButton = $('#git-pull');
    if (pullButton) pullButton.textContent = 'Atualizar cópias offline';
    $('#git-pull')!.addEventListener('click', () => void refreshCloudOfflineSelections());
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
    // A cached offline session can still open the app; failed writes queue locally.
  }
}

async function hydratePendingAssetUrls(): Promise<void> {
  const operations = await listRecords<OfflineSaveOperation>('operations').catch(() => []);
  for (const operation of operations) {
    if (operation.type !== 'asset' || typeof operation.body.content !== 'string' || pendingAssetUrls.has(operation.path)) continue;
    try {
      const binary = atob(operation.body.content);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      const mime = typeof operation.body.mime === 'string' ? operation.body.mime : 'application/octet-stream';
      pendingAssetUrls.set(operation.path, URL.createObjectURL(new Blob([bytes], { type: mime })));
    } catch {
      // A damaged local asset remains in the queue and will be reported on sync.
    }
  }
}
function showLibrary() {
  state.editor = null; state.currentPost = null; state.currentProject = null; state.currentDoc = null; state.documentKey = null; state.projectKey = null; state.projectKeyId = null; state.kind = null; state.preview = false; state.focus = false;
  document.documentElement.classList.remove('writer-focus');
  void (async () => {
    await loadBackendMode();
    await hydratePendingAssetUrls();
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