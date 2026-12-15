import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeIncomingCloudOperation, operationMarkdown } from './cloud-app.ts';

test('normalizes supported cloud operation types and legacy aliases', () => {
  assert.equal(normalizeIncomingCloudOperation({ type: 'create' }), 'create');
  assert.equal(normalizeIncomingCloudOperation({ type: 'update', baseSha: 'abc' }), 'update');
  assert.equal(normalizeIncomingCloudOperation({ type: 'delete' }), 'delete');
  assert.equal(normalizeIncomingCloudOperation({ type: 'asset' }), 'asset');
  assert.equal(normalizeIncomingCloudOperation({ type: 'save', baseSha: 'abc' }), 'update');
  assert.equal(normalizeIncomingCloudOperation({ type: 'save' }), 'create');
  assert.equal(normalizeIncomingCloudOperation({ action: 'trash' }), 'delete');
  assert.equal(normalizeIncomingCloudOperation({ operation: 'upload' }), 'asset');
  assert.equal(normalizeIncomingCloudOperation({
    url: '/api/project-document/save',
    baseSha: 'abc',
  }), 'update');
  assert.equal(normalizeIncomingCloudOperation({
    url: '/api/post/save',
  }), 'create');
  assert.equal(normalizeIncomingCloudOperation({
    type: 'file',
    body: { content: 'aGVsbG8=' },
  }), 'asset');
  assert.equal(normalizeIncomingCloudOperation({ type: 'unknown' }), null);
});


test('serializes all supported cloud save routes using the outer operation URL', () => {
  const cases = [
    {
      route: '/api/post/save',
      file: { title: 'Post de teste', tags: ['teste'], draft: false },
    },
    {
      route: '/api/project/save',
      file: { title: 'Projeto de teste', type: 'story', published: true },
    },
    {
      route: '/api/project-document/save',
      file: { title: 'Documento de teste', published: true },
    },
  ];

  for (const item of cases) {
    const markdown = operationMarkdown(
      { body: 'Conteúdo de sincronização de teste', file: item.file },
      '',
      item.route,
    );
    assert.match(markdown, /Conteúdo de sincronização de teste/);
    assert.match(markdown, /title:/);
  }
});
