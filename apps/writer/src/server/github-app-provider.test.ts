import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRepositoryPath } from './github-app-provider.ts';

test('GitHub provider accepts only content and public download paths', () => {
  assert.equal(validateRepositoryPath('content/posts/example/index.md'), 'content/posts/example/index.md');
  assert.equal(validateRepositoryPath('content/posts/example/banner-1730000000000.webp'), 'content/posts/example/banner-1730000000000.webp');
  assert.equal(validateRepositoryPath('content/posts/banner-1730000000000.webp'), 'content/posts/banner-1730000000000.webp');
  assert.equal(validateRepositoryPath('content/projects/sum/chapters/regra.md'), 'content/projects/sum/chapters/regra.md');
  assert.equal(validateRepositoryPath('apps/blog/public/projects/sum/banner-1730000000000.webp'), 'apps/blog/public/projects/sum/banner-1730000000000.webp');
  assert.equal(validateRepositoryPath('apps/blog/public/downloads/manual.html'), 'apps/blog/public/downloads/manual.html');
});

test('GitHub provider rejects traversal and paths outside the Writer allowlist', () => {
  for (const path of [
    '../secret.txt',
    'content/posts/../../secret.txt',
    '/content/posts/a.md',
    'apps/writer/package.json',
    'content/projects/sum\\..\\secret.md',
    'content/posts//index.md',
  ]) {
    assert.throws(() => validateRepositoryPath(path));
  }
});


test('GitHub provider translates a concurrent branch advance into a sync conflict', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { GitHubAppProvider, GitHubApiError } = await import('./github-app-provider.ts');
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push((init?.method ?? 'GET') + ' ' + url);
    const method = init?.method ?? 'GET';

    if (url.endsWith('/app/installations/42/access_tokens')) {
      return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 60 * 60_000).toISOString() });
    }
    if (url.endsWith('/git/ref/heads/main')) {
      return Response.json({ object: { sha: 'base-commit' } });
    }
    if (url.endsWith('/git/commits/base-commit')) {
      return Response.json({ tree: { sha: 'base-tree' } });
    }
    if (url.endsWith('/git/trees/base-tree?recursive=1')) {
      return Response.json({ tree: [{ path: 'content/posts/post.md', type: 'blob', sha: 'base-blob' }] });
    }
    if (url.endsWith('/git/blobs/base-blob')) {
      return Response.json({ encoding: 'base64', content: Buffer.from('---\ntitle: Test\n---\n\nOld').toString('base64') });
    }
    if (method === 'POST' && url.endsWith('/git/blobs')) return Response.json({ sha: 'new-blob' });
    if (method === 'POST' && url.endsWith('/git/trees')) return Response.json({ sha: 'new-tree' });
    if (method === 'POST' && url.endsWith('/git/commits')) return Response.json({ sha: 'new-commit' });
    if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) {
      return Response.json({ message: 'Update is not a fast forward' }, { status: 422 });
    }
    return Response.json({ message: 'Unexpected request: ' + method + ' ' + url }, { status: 500 });
  };

  const gh = new GitHubAppProvider({
    owner: 'molinete-magico',
    repo: 'garden',
    branch: 'main',
    appId: '123',
    installationId: '42',
    privateKey,
  }, fetcher);

  await assert.rejects(
    gh.writeOperations([{
      id: 'op-1',
      path: 'content/posts/post.md',
      baseSha: 'base-blob',
      action: 'put',
      content: '---\ntitle: Test\n---\n\nNew',
    }], 'test sync'),
    (error: unknown) => error instanceof GitHubApiError && error.status === 409,
  );
  assert.ok(calls.some((call) => call.startsWith('PATCH ')));
});


test('GitHub provider writes binary assets as base64 blobs in one commit', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { GitHubAppProvider } = await import('./github-app-provider.ts');
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const bytes = Buffer.from('GIF89a\x00\x01\x02', 'binary');
  const expected = bytes.toString('base64');
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ method, url, body });
    if (url.endsWith('/app/installations/42/access_tokens')) {
      return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 60 * 60_000).toISOString() });
    }
    if (url.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: 'base-commit' } });
    if (url.endsWith('/git/commits/base-commit')) return Response.json({ tree: { sha: 'base-tree' } });
    if (url.endsWith('/git/trees/base-tree?recursive=1')) return Response.json({ tree: [] });
    if (method === 'POST' && url.endsWith('/git/blobs')) return Response.json({ sha: 'binary-blob' });
    if (method === 'POST' && url.endsWith('/git/trees')) return Response.json({ sha: 'new-tree' });
    if (method === 'POST' && url.endsWith('/git/commits')) return Response.json({ sha: 'new-commit' });
    if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) return Response.json({ object: { sha: 'new-commit' } });
    return Response.json({ message: 'Unexpected request: ' + method + ' ' + url }, { status: 500 });
  };
  const gh = new GitHubAppProvider({
    owner: 'molinete-magico',
    repo: 'garden',
    branch: 'main',
    appId: '123',
    installationId: '42',
    privateKey,
  }, fetcher);

  const result = await gh.writeOperations([{
    id: 'asset-1',
    path: 'content/posts/example/banner-1730000000000.gif',
    baseSha: null,
    action: 'put',
    content: expected,
    encoding: 'base64',
  }], 'upload binary asset');

  const blobRequest = calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/blobs'));
  assert.deepEqual(blobRequest?.body, { content: expected, encoding: 'base64' });
  assert.equal(result.commitSha, 'new-commit');
  assert.deepEqual(result.changedPaths, ['content/posts/example/banner-1730000000000.gif']);
});
