import { createSign } from 'node:crypto';

const API_ROOT = 'https://api.github.com';
const API_VERSION = '2022-11-28';

export interface GitHubRepositoryConfig {
  owner: string;
  repo: string;
  branch: string;
  appId: string;
  installationId: string;
  privateKey: string;
}

export interface GitTreeEntry {
  path: string;
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
  size?: number;
}

export interface GitSnapshot {
  refSha: string;
  treeSha: string;
  commit: Record<string, unknown>;
  entries: GitTreeEntry[];
  byPath: Map<string, GitTreeEntry>;
}

export interface GitFile {
  path: string;
  sha: string;
  size: number;
  bytes: Buffer;
  text: string;
}

export interface GitWriteOperation {
  id: string;
  path: string;
  baseSha: string | null;
  action: 'put' | 'delete';
  content?: string;
  encoding?: 'utf-8' | 'base64';
}

export class GitHubApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('A variável de ambiente ' + name + ' não foi configurada.');
  return value;
}

export function githubRepositoryConfigFromEnv(): GitHubRepositoryConfig {
  return {
    owner: requiredEnv('GITHUB_REPO_OWNER'),
    repo: requiredEnv('GITHUB_REPO_NAME'),
    branch: process.env.GITHUB_BRANCH?.trim() || 'main',
    appId: requiredEnv('GITHUB_APP_ID'),
    installationId: requiredEnv('GITHUB_INSTALLATION_ID'),
    privateKey: requiredEnv('GITHUB_APP_PRIVATE_KEY').replace(/\\n/g, '\n'),
  };
}

export function validateRepositoryPath(input: string): string {
  if (
    typeof input !== 'string' ||
    !input ||
    input.length > 500 ||
    input.startsWith('/') ||
    input.includes('\\') ||
    input.includes('\0') ||
    input.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error('Caminho de arquivo inválido.');
  }

  const allowed = input.startsWith('content/posts/') ||
    input.startsWith('content/projects/') ||
    input.startsWith('apps/blog/public/downloads/') ||
    /^apps\/blog\/public\/projects\/[a-z0-9][a-z0-9-]{0,100}\/[A-Za-z0-9._-]+$/i.test(input);
  if (!allowed) throw new Error('O Writer só pode alterar arquivos de conteúdo e downloads.');
  return input;
}

function encodeBase64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function createAppJwt(config: GitHubRepositoryConfig): string {
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = encodeBase64Url(JSON.stringify({
    iat: now - 30,
    exp: now + 8 * 60,
    iss: config.appId,
  }));
  const unsigned = header + '.' + payload;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(config.privateKey).toString('base64url');
  return unsigned + '.' + signature;
}

export class GitHubAppProvider {
  private cachedInstallationToken: { token: string; expiresAt: number } | null = null;

  constructor(
    public readonly config: GitHubRepositoryConfig,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async installationToken(): Promise<string> {
    if (this.cachedInstallationToken && this.cachedInstallationToken.expiresAt > Date.now() + 60_000) {
      return this.cachedInstallationToken.token;
    }

    const jwt = createAppJwt(this.config);
    const response = await this.fetcher(
      API_ROOT + '/app/installations/' + encodeURIComponent(this.config.installationId) + '/access_tokens',
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: 'Bearer ' + jwt,
          'X-GitHub-Api-Version': API_VERSION,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          repositories: [this.config.repo],
          permissions: { contents: 'write', metadata: 'read' },
        }),
      },
    );

    const payload = await response.json().catch(() => ({})) as {
      token?: string;
      expires_at?: string;
      message?: string;
    };
    if (!response.ok || !payload.token || !payload.expires_at) {
      throw new GitHubApiError(
        payload.message || 'Não foi possível obter um token da instalação GitHub App.',
        response.status,
      );
    }

    this.cachedInstallationToken = {
      token: payload.token,
      expiresAt: Date.parse(payload.expires_at),
    };
    return payload.token;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const token = await this.installationToken();
    const headers = new Headers(init.headers);
    headers.set('Accept', 'application/vnd.github+json');
    headers.set('Authorization', 'Bearer ' + token);
    headers.set('X-GitHub-Api-Version', API_VERSION);
    headers.set('User-Agent', 'Molinete-Writer');
    if (init.body) headers.set('Content-Type', 'application/json');

    const response = await this.fetcher(API_ROOT + path, {
      ...init,
      headers,
    });

    const data = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) this.cachedInstallationToken = null;
      throw new GitHubApiError(
        typeof data.message === 'string' ? data.message : 'GitHub respondeu com HTTP ' + response.status + '.',
        response.status,
      );
    }
    return data as T;
  }

  private repoPath(path: string): string {
    return '/repos/' + encodeURIComponent(this.config.owner) + '/' +
      encodeURIComponent(this.config.repo) + path;
  }

  async getSnapshot(): Promise<GitSnapshot> {
    const ref = await this.request<{ object: { sha: string } }>(
      this.repoPath('/git/ref/heads/' + encodeURIComponent(this.config.branch)),
    );
    const commit = await this.request<{ tree: { sha: string } }>(
      this.repoPath('/git/commits/' + encodeURIComponent(ref.object.sha)),
    );
    const tree = await this.request<{ truncated?: boolean; tree: GitTreeEntry[] }>(
      this.repoPath('/git/trees/' + encodeURIComponent(commit.tree.sha) + '?recursive=1'),
    );
    if (tree.truncated) {
      throw new Error('A árvore do repositório excedeu o limite de consulta do GitHub. A sincronização foi interrompida sem alterar a branch.');
    }

    const entries = tree.tree.filter((entry) => entry.type === 'blob');
    return {
      refSha: ref.object.sha,
      treeSha: commit.tree.sha,
      commit: commit as unknown as Record<string, unknown>,
      entries,
      byPath: new Map(entries.map((entry) => [entry.path, entry])),
    };
  }

  async readFile(path: string, snapshot?: GitSnapshot): Promise<GitFile | null> {
    validateRepositoryPath(path);
    const current = snapshot ?? await this.getSnapshot();
    const entry = current.byPath.get(path);
    if (!entry) return null;
    const blob = await this.request<{ content: string; encoding: string; size?: number }>(
      this.repoPath('/git/blobs/' + encodeURIComponent(entry.sha)),
    );
    if (blob.encoding !== 'base64') throw new Error('GitHub retornou um blob em codificação não suportada.');
    const bytes = Buffer.from(blob.content.replace(/\n/g, ''), 'base64');
    return {
      path,
      sha: entry.sha,
      size: blob.size ?? bytes.length,
      bytes,
      text: bytes.toString('utf8'),
    };
  }

  async writeOperations(
    operations: GitWriteOperation[],
    message: string,
  ): Promise<{ commitSha: string; branch: string; changedPaths: string[] }> {
    if (!operations.length) throw new Error('Nenhuma alteração foi enviada para sincronização.');
    if (operations.length > 100) throw new Error('Sincronize no máximo 100 arquivos por vez.');

    const seen = new Set<string>();
    for (const operation of operations) {
      operation.path = validateRepositoryPath(operation.path);
      if (seen.has(operation.path)) throw new Error('A sincronização contém mais de uma operação para o mesmo arquivo.');
      seen.add(operation.path);
      if (operation.action === 'put' && typeof operation.content !== 'string') {
        throw new Error('O conteúdo de um arquivo enviado está ausente.');
      }
    }

    const snapshot = await this.getSnapshot();
    const conflicts = operations.filter((operation) => {
      const current = snapshot.byPath.get(operation.path)?.sha ?? null;
      return current !== operation.baseSha;
    });
    if (conflicts.length) {
      throw new GitHubApiError(
        'Há arquivos que mudaram remotamente desde a última cópia. Atualize e resolva os conflitos antes de publicar.',
        409,
      );
    }

    const treeEntries: Array<Record<string, unknown>> = [];
    for (const operation of operations) {
      if (operation.action === 'delete') {
        treeEntries.push({
          path: operation.path,
          mode: '100644',
          type: 'blob',
          sha: null,
        });
      } else {
        const blob = await this.request<{ sha: string }>(
          this.repoPath('/git/blobs'),
          {
            method: 'POST',
            body: JSON.stringify({
              content: operation.content,
              encoding: operation.encoding ?? 'utf-8',
            }),
          },
        );
        treeEntries.push({
          path: operation.path,
          mode: '100644',
          type: 'blob',
          sha: blob.sha,
        });
      }
    }

    const tree = await this.request<{ sha: string }>(
      this.repoPath('/git/trees'),
      {
        method: 'POST',
        body: JSON.stringify({
          base_tree: snapshot.treeSha,
          tree: treeEntries,
        }),
      },
    );

    const commit = await this.request<{ sha: string }>(
      this.repoPath('/git/commits'),
      {
        method: 'POST',
        body: JSON.stringify({
          message: message.trim().slice(0, 120) || 'Writer: sincronização manual',
          tree: tree.sha,
          parents: [snapshot.refSha],
        }),
      },
    );

    // force=false is intentional: if the branch advances after our snapshot,
    // GitHub rejects this non-fast-forward update instead of overwriting it.
    try {
      await this.request(
        this.repoPath('/git/refs/heads/' + encodeURIComponent(this.config.branch)),
        {
          method: 'PATCH',
          body: JSON.stringify({ sha: commit.sha, force: false }),
        },
      );
    } catch (error) {
      // GitHub reports a non-fast-forward ref update as HTTP 422. Surface it
      // as a sync conflict so the client keeps the local document and retries.
      if (error instanceof GitHubApiError && error.status === 422) {
        throw new GitHubApiError(
          'A branch do GitHub avançou durante a sincronização. As alterações locais foram preservadas; verifique novamente a versão remota.',
          409,
        );
      }
      throw error;
    }

    return {
      commitSha: commit.sha,
      branch: this.config.branch,
      changedPaths: operations.map((operation) => operation.path),
    };
  }
}
