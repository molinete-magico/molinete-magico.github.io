import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRepositoryPath } from './github-app-provider.ts';

test('GitHub provider accepts only content and public download paths', () => {
  assert.equal(validateRepositoryPath('content/posts/example/index.md'), 'content/posts/example/index.md');
  assert.equal(validateRepositoryPath('content/projects/sum/chapters/regra.md'), 'content/projects/sum/chapters/regra.md');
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
