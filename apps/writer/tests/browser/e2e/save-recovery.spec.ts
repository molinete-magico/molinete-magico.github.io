import { expect, test } from '@playwright/test';

async function openTestPost(page: import('@playwright/test').Page) {
  await page.goto('/v2');
  const post = page.locator('[data-kind="post"][data-id="e2e-post"]');
  await expect(post).toBeVisible();
  await post.click();
  await expect(page.locator('.block-editor-canvas')).toBeVisible();
}

async function placeCaretAtEnd(page: import('@playwright/test').Page) {
  await page.locator('.block-editor-canvas').evaluate((element) => {
    element.focus();
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
}

test('recovers unsaved edits after reload and reopening the same post', async ({ page }) => {
  page.on('dialog', (dialog) => dialog.accept());
  await openTestPost(page);
  await placeCaretAtEnd(page);
  await page.keyboard.type(' recuperação local');
  await page.waitForFunction(async () => {
    const raw = localStorage.getItem('writer-v2-recovery');
    if (!raw || !JSON.parse(raw).body?.includes('recuperação local')) return false;
    return await new Promise<boolean>((resolve) => {
      const request = indexedDB.open('writer-v2-local');
      request.onerror = () => resolve(false);
      request.onsuccess = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains('recovery')) {
          database.close();
          resolve(false);
          return;
        }
        const transaction = database.transaction('recovery', 'readonly');
        const get = transaction.objectStore('recovery').get('active');
        get.onsuccess = () => {
          const value = get.result?.value as { body?: string } | undefined;
          database.close();
          resolve(Boolean(value?.body?.includes('recuperação local')));
        };
        get.onerror = () => {
          database.close();
          resolve(false);
        };
      };
    });
  }, { timeout: 10_000 });

  // Remove the legacy copy and prove that IndexedDB alone can restore the edit.
  await page.evaluate(() => localStorage.removeItem('writer-v2-recovery'));
  await page.reload();
  await expect(page.locator('[data-kind="post"][data-id="e2e-post"]')).toBeVisible();
  await page.locator('[data-kind="post"][data-id="e2e-post"]').click();
  await expect(page.locator('.block-editor-canvas')).toContainText('recuperação local');
  await expect(page.locator('.block-editor-canvas')).not.toContainText('texto legado antigo');
  await expect(page.locator('#status-line')).toContainText('não salvas');
});

test('edits made during a pending save remain dirty and can be saved afterward', async ({ page }) => {
  await openTestPost(page);
  const canvas = page.locator('.block-editor-canvas');
  let releaseFirstSave!: () => void;
  let announceFirstSave!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirstSave = resolve; });
  const firstSaveStarted = new Promise<void>((resolve) => { announceFirstSave = resolve; });
  let delayFirstSave = true;

  await page.route('**/api/post/save', async (route) => {
    if (delayFirstSave) {
      delayFirstSave = false;
      announceFirstSave();
      await gate;
    }
    await route.continue();
  });

  await page.locator('#save-document').click();
  await firstSaveStarted;
  await placeCaretAtEnd(page);
  await page.keyboard.type(' editado durante o salvamento');
  releaseFirstSave();

  await expect(page.locator('#status-line')).toContainText('edições mais recentes ainda não salvas', { timeout: 10_000 });
  await page.unroute('**/api/post/save');
  await page.locator('#save-document').click();
  await expect(page.locator('#status-line')).toContainText('Salvo com sucesso', { timeout: 10_000 });

  await expect.poll(async () => {
    const response = await page.request.get('/api/post/e2e-post');
    const post = await response.json() as { body: string };
    return post.body;
  }).toContain('editado durante o salvamento');
});


test('updates writing statistics and builds a clickable heading outline', async ({ page }) => {
  await openTestPost(page);
  const canvas = page.locator('.block-editor-canvas');
  await canvas.evaluate((element) => {
    element.innerHTML = '<h1>Introduction</h1><h2>First chapter</h2><p>Four words are here</p>';
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'test' }));
  });
  await expect(page.locator('#word-count')).toContainText('7 palavras');
  await expect(page.locator('#character-count')).not.toBeEmpty();
  await expect(page.locator('#heading-outline .heading-outline-item')).toHaveCount(2);
  await expect(page.locator('#heading-outline')).toContainText('Introduction');
  await page.locator('#outline-toggle').click();
  await page.locator('#heading-outline .heading-outline-item').nth(1).click();
  await expect(canvas.locator('h2').first()).toBeFocused();
});

test('word goal is remembered and displays progress', async ({ page }) => {
  await openTestPost(page);
  const goal = page.locator('#word-goal');
  await goal.fill('100');
  await expect(page.locator('#goal-progress')).toContainText('%');
  await page.reload();
  await expect(page.locator('[data-kind="post"][data-id="e2e-post"]')).toBeVisible();
  await page.locator('[data-kind="post"][data-id="e2e-post"]').click();
  await expect(page.locator('#word-goal')).toHaveValue('100');
});

test('selection toolbar appears for selected text and formats it as Markdown', async ({ page }) => {
  await openTestPost(page);
  const canvas = page.locator('.block-editor-canvas');
  await canvas.evaluate((element) => {
    element.innerHTML = '<p>selected text</p>';
    const text = element.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 8);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  const toolbar = page.getByRole('toolbar', { name: 'Formatação da seleção' });
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: 'Negrito' }).click();
  await expect(canvas.locator('b, strong')).toHaveText('selected');
});


test('saves an opened post offline and manually syncs it without losing the queued edit', async ({ page }) => {
  await openTestPost(page);
  await page.context().setOffline(true);
  await placeCaretAtEnd(page);
  await page.keyboard.type(' edição offline');

  await page.locator('#save-document').click();
  await expect(page.locator('#status-line')).toContainText('pendente de sincronização');

  await page.reload();
  await page.locator('[data-kind="post"][data-id="e2e-post"]').click();
  await expect(page.locator('.block-editor-canvas')).toContainText('edição offline');

  await page.context().setOffline(false);
  await page.route('**/api/git/commit', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, subject: 'commit e2e' }),
  }));
  await page.route('**/api/git/push', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, output: 'push e2e' }),
  }));

  await page.locator('#settings-toggle').click();
  await page.locator('#sync-offline').click();
  await expect(page.locator('#settings-status')).toContainText('1 documento(s) sincronizado(s)', { timeout: 10_000 });

  const saved = await page.request.get('/api/post/e2e-post');
  expect((await saved.json()).body).toContain('edição offline');
  const pending = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const items = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return items;
  });
  expect(pending).toHaveLength(0);
});


test('preserves a concurrent remote edit as a conflict until the user chooses a version', async ({ page }) => {
  page.on('dialog', (dialog) => dialog.accept());
  await openTestPost(page);
  await page.context().setOffline(true);
  await placeCaretAtEnd(page);
  await page.keyboard.type(' alteração local');
  await page.locator('#save-document').click();
  await expect(page.locator('#status-line')).toContainText('pendente de sincronização');

  await page.context().setOffline(false);
  await page.route('**/api/post/e2e-post', async (route) => {
    const response = await route.fetch();
    const remote = await response.json() as { body: string };
    remote.body = 'Alteração remota concorrente.';
    await route.fulfill({ response, json: remote });
  });

  await page.locator('#settings-toggle').click();
  await page.locator('#sync-offline').click();
  await expect(page.locator('#settings-status')).toContainText('1 conflito(s) preservado(s)', { timeout: 10_000 });
  await expect(page.locator('#offline-conflicts')).toContainText('Alteração remota concorrente.');
  await expect(page.locator('#offline-conflicts')).toContainText('alteração local');

  await page.locator('[data-conflict-choice="local"]').click();
  await expect(page.locator('#offline-conflicts')).toBeEmpty({ timeout: 5_000 });
  await expect(page.locator('#status-line')).toContainText('Versão local preservada');
  const queued = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const result = await new Promise<Array<{state:string; base:{body:string}}>>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result as Array<{state:string; base:{body:string}}>);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return result;
  });
  expect(queued).toHaveLength(1);
  expect(queued[0].state).toBe('pending');
  expect(queued[0].base.body).toBe('Alteração remota concorrente.');
});



test('cloud conflict resolution rebases the next manual sync on the newly observed SHA', async ({ page }) => {
  page.on('dialog', (dialog) => dialog.accept());
  let syncPayload: Record<string, unknown> | null = null;
  let remoteChanged = false;

  await page.route('**/api/settings', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ mode: 'cloud', workspace: { root: null, contentRoot: 'content' } }),
  }));
  await page.route('**/api/post/e2e-post', async (route) => {
    const response = await route.fetch();
    const remote = await response.json() as Record<string, unknown>;
    remote.path = String(remote.path || 'content/posts/e2e-post.md');
    remote._sha = remoteChanged ? 'remote-sha-after-conflict' : 'initial-sha-before-conflict';
    if (remoteChanged) remote.body = 'Versão remota aceita como nova base.';
    await route.fulfill({ response, json: remote });
  });
  await page.route('**/api/sync', async (route) => {
    syncPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, commitSha: 'cloud-retry-commit' }),
    });
  });

  await openTestPost(page);
  await page.context().setOffline(true);
  await placeCaretAtEnd(page);
  await page.keyboard.type(' alteração local que deve prevalecer');
  await page.locator('#save-document').click();
  await expect(page.locator('#status-line')).toContainText('pendente de sincronização');

  await page.context().setOffline(false);
  remoteChanged = true;
  await page.locator('#settings-toggle').click();
  await page.locator('#sync-offline').click();
  await expect(page.locator('#offline-conflicts')).toContainText('Versão remota aceita como nova base.');
  await page.locator('[data-conflict-choice="local"]').click();
  await expect(page.locator('#status-line')).toContainText('Versão local preservada');

  const rebased = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rows = await new Promise<Array<{baseSha:string|null;base:{_sha?:string};state:string}>>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result as Array<{baseSha:string|null;base:{_sha?:string};state:string}>);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return rows;
  });
  expect(rebased).toHaveLength(1);
  expect(rebased[0].state).toBe('pending');
  expect(rebased[0].baseSha).toBe('remote-sha-after-conflict');
  expect(rebased[0].base._sha).toBe('remote-sha-after-conflict');

  await page.locator('#sync-offline').click();
  await expect(page.locator('#settings-status')).toContainText('sincronizado(s) no GitHub', { timeout: 10_000 });
  expect(syncPayload).not.toBeNull();
  const operations = syncPayload!.operations as Array<Record<string, unknown>>;
  expect(operations).toHaveLength(1);
  expect(operations[0].baseSha).toBe('remote-sha-after-conflict');
  expect((operations[0].body as Record<string, unknown>).body).toContain('alteração local que deve prevalecer');

  const remaining = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return rows;
  });
  expect(remaining).toHaveLength(0);
});

test('cloud mode stages edits locally and sends them in one explicit GitHub sync batch', async ({ page }) => {
  let syncedPost: Record<string, unknown> | null = null;
  let syncPayload: Record<string, unknown> | null = null;

  await page.route('**/api/settings', async (route) => {
    if (!await page.evaluate(() => navigator.onLine)) {
      await route.abort('failed');
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ mode: 'cloud', workspace: { root: null, contentRoot: 'content' } }),
    });
  });

  await page.route('**/api/post/e2e-post', async (route) => {
    const response = await route.fetch();
    const remote = await response.json() as Record<string, unknown>;
    await route.fulfill({
      response,
      json: syncedPost ?? { ...remote, _sha: 'base-sha-e2e' },
    });
  });

  await page.route('**/api/sync', async (route) => {
    syncPayload = route.request().postDataJSON() as Record<string, unknown>;
    const operations = syncPayload.operations as Array<Record<string, unknown>>;
    const operation = operations[0];
    const update = operation.body as Record<string, unknown>;
    syncedPost = {
      id: 'e2e-post',
      path: 'content/posts/e2e-post/index.md',
      body: update.body,
      file: update.file,
      _sha: 'committed-sha-e2e',
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, commitSha: '0123456789abcdef' }),
    });
  });

  await openTestPost(page);
  await placeCaretAtEnd(page);
  await page.keyboard.type(' alterado no modo cloud');
  await expect(page.locator('#publish-document')).toHaveText('Preparar sincronização');
  await page.locator('#publish-document').click();
  await expect(page.locator('#status-line')).toContainText('pendentes de sincronização');

  await page.locator('#back-library').click();
  await expect(page.getByRole('heading', { name: 'Biblioteca' })).toBeVisible();
  await expect(page.locator('#create-post')).toBeVisible();
  await page.context().setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Biblioteca' })).toBeVisible();
  await expect(page.locator('#create-post')).toBeVisible();
  await expect(page.locator('#create-project')).toBeVisible();
  await page.locator('[data-kind="post"][data-id="e2e-post"]').click();
  await expect(page.locator('#attach-file')).toHaveCount(0);
  await page.context().setOffline(false);

  const pendingBeforeSync = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return records;
  });
  expect(pendingBeforeSync).toHaveLength(1);
  expect((pendingBeforeSync[0] as { body?: { file?: { draft?: boolean } } }).body?.file?.draft).toBe(false);

  await page.locator('#settings-toggle').click();
  await page.locator('#sync-offline').click();
  await expect(page.locator('#settings-status')).toContainText('sincronizado(s) no GitHub', { timeout: 10_000 });

  expect(syncPayload).not.toBeNull();
  const operations = syncPayload!.operations as Array<Record<string, unknown>>;
  expect(operations).toHaveLength(1);
  expect(operations[0].type).toBe('update');
  expect(String(operations[0].path)).toContain('e2e-post');
  expect(operations[0].baseSha).toBe('base-sha-e2e');
  expect((operations[0].body as Record<string, unknown>).body).toContain('alterado no modo cloud');

  const remaining = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return records;
  });
  expect(remaining).toHaveLength(0);
});


test('cloud mode creates a new post offline and publishes it only on manual sync', async ({ page }) => {
  let remotePosts: Array<Record<string, unknown>> = [];
  let createdPost: Record<string, unknown> | null = null;
  let syncPayload: Record<string, unknown> | null = null;
  let committed = false;

  await page.route('**/api/settings', async (route) => {
    if (!await page.evaluate(() => navigator.onLine)) {
      await route.abort('failed');
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ mode: 'cloud', workspace: { root: null, contentRoot: 'content' } }),
    });
  });

  await page.route('**/api/posts', async (route) => {
    if (!remotePosts.length) {
      const response = await route.fetch();
      remotePosts = await response.json() as Array<Record<string, unknown>>;
    }
    const posts = [...remotePosts];
    if (committed && createdPost) {
      posts.push({
        id: createdPost.id,
        title: (createdPost.file as Record<string, unknown>).title,
        draft: (createdPost.file as Record<string, unknown>).draft,
        tags: [],
      });
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(posts) });
  });

  await page.route('**/api/post/**', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    const pathname = new URL(route.request().url()).pathname;
    if (!pathname.startsWith('/api/post/')) {
      await route.continue();
      return;
    }
    if (!committed || !createdPost) {
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Post ainda não sincronizado.' }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(createdPost) });
  });

  await page.route('**/api/sync', async (route) => {
    syncPayload = route.request().postDataJSON() as Record<string, unknown>;
    const operations = syncPayload.operations as Array<Record<string, unknown>>;
    const operation = operations[0];
    const body = operation.body as Record<string, unknown>;
    createdPost = {
      id: body.id,
      path: operation.path,
      body: body.body,
      file: body.file,
      _sha: 'created-post-sha-e2e',
    };
    committed = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, commitSha: 'create-post-commit-e2e' }),
    });
  });

  await page.goto('/v2');
  await expect(page.getByRole('heading', { name: 'Biblioteca' })).toBeVisible();
  await page.context().setOffline(true);
  await page.locator('#create-post').click();
  await page.locator('#text-dialog-value').fill('Post criado sem internet');
  await page.locator('#text-dialog-form button[type="submit"]').click();
  await expect(page.locator('.block-editor-canvas')).toBeVisible();
  await placeCaretAtEnd(page);
  await page.keyboard.type(' primeiro texto escrito offline');
  await page.locator('#save-document').click();
  await expect(page.locator('#status-line')).toContainText('pendente de sincronização');

  const queuedBeforeReload = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return records;
  });
  expect(queuedBeforeReload).toHaveLength(1);
  const create = queuedBeforeReload[0] as { type: string; path: string; baseSha: string | null; body: { id: string; body: string } };
  expect(create.type).toBe('create');
  expect(create.baseSha).toBeNull();
  expect(create.path).toContain('/index.md');
  expect(create.body.body).toContain('primeiro texto escrito offline');

  await page.reload();
  const createdCard = page.locator('[data-kind="post"][data-id="' + create.body.id + '"]');
  await expect(createdCard).toBeVisible();
  await createdCard.click();
  await expect(page.locator('.block-editor-canvas')).toContainText('primeiro texto escrito offline');

  await page.context().setOffline(false);
  await page.locator('#settings-toggle').click();
  await page.locator('#sync-offline').click();
  await expect(page.locator('#settings-status')).toContainText('1 documento(s) sincronizado(s) no GitHub', { timeout: 10_000 });

  expect(syncPayload).not.toBeNull();
  const sent = (syncPayload!.operations as Array<Record<string, unknown>>)[0];
  expect(sent.type).toBe('create');
  expect(sent.baseSha).toBeNull();
  expect(sent.path).toBe(create.path);
  expect((sent.body as Record<string, unknown>).body).toContain('primeiro texto escrito offline');

  const remaining = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return records;
  });
  expect(remaining).toHaveLength(0);
});


test('cloud trash sync is manual and a synced post can be restored through a second create', async ({ page }) => {
  page.on('dialog', (dialog) => dialog.accept());

  let remoteExists = true;
  const post = {
    id: 'trash-e2e-post',
    path: 'content/posts/trash-e2e-post/index.md',
    body: 'Texto original preservado.',
    file: {
      title: 'Post para testar a lixeira',
      description: '',
      pubDate: '2026-12-13',
      tags: ['teste'],
      draft: false,
    },
    _sha: 'trash-base-sha-e2e',
  };
  const sentOperations: Array<Record<string, unknown>> = [];

  await page.route('**/api/settings', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ mode: 'cloud', workspace: { root: null, contentRoot: 'content' } }),
    });
  });
  await page.route('**/api/posts', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(remoteExists ? [{
        id: post.id,
        title: post.file.title,
        pubDate: post.file.pubDate,
        draft: post.file.draft,
        tags: post.file.tags,
      }] : []),
    });
  });
  await page.route('**/api/projects', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.route('**/api/post/trash-e2e-post', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    if (!remoteExists) {
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Post excluído.' }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(post) });
  });
  await page.route('**/api/sync', async (route) => {
    const payload = route.request().postDataJSON() as { operations: Array<Record<string, unknown>> };
    const operation = payload.operations[0];
    sentOperations.push(operation);
    if (operation.type === 'delete') {
      expect(operation.baseSha).toBe('trash-base-sha-e2e');
      remoteExists = false;
    } else {
      expect(operation.type).toBe('create');
      expect(operation.baseSha).toBeNull();
      remoteExists = true;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, commitSha: 'trash-e2e-commit-' + sentOperations.length }),
    });
  });

  await page.goto('/v2');
  const postCard = page.locator('[data-kind="post"][data-id="trash-e2e-post"]');
  await expect(postCard).toBeVisible();
  await page.locator('[data-menu="post"][data-id="trash-e2e-post"]').click();
  await page.getByRole('button', { name: 'Mover para a lixeira' }).click();
  await expect(postCard).toHaveCount(0);

  await page.locator('#settings-toggle').click();
  const trash = page.locator('#offline-trash-items');
  await expect(trash).toContainText('Post para testar a lixeira');
  await expect(trash).toContainText('aguardando sincronização');
  expect(sentOperations).toHaveLength(0);

  await page.locator('#sync-offline').click();
  await expect(page.locator('#settings-status')).toContainText('1 documento(s) sincronizado(s) no GitHub', { timeout: 10_000 });
  expect(sentOperations).toHaveLength(1);
  expect(sentOperations[0].type).toBe('delete');
  await expect(trash).toContainText('retenção de 30 dias');

  await trash.locator('[data-trash-restore]').click();
  await expect(trash).toContainText('Nenhum conteúdo na lixeira.');
  await expect(page.locator('[data-kind="post"][data-id="trash-e2e-post"]')).toBeVisible();

  const queuedRestore = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return records;
  });
  expect(queuedRestore).toHaveLength(1);
  expect((queuedRestore[0] as { type: string }).type).toBe('create');

  await page.locator('#sync-offline').click();
  // The previous successful sync leaves the same status text in place while
  // loadBackendMode() runs; wait for the second network request, not stale UI.
  await expect.poll(() => sentOperations.length, { timeout: 10_000 }).toBe(2);
  await expect(page.locator('#settings-status')).toContainText('1 documento(s) sincronizado(s) no GitHub', { timeout: 10_000 });
  expect(sentOperations).toHaveLength(2);
  expect(sentOperations[1].type).toBe('create');
  expect(sentOperations[1].baseSha).toBeNull();

  const remaining = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return records;
  });
  expect(remaining).toHaveLength(0);
});
test('PWA caches the Writer V2 shell and reopens the library without a network connection', async ({ page }) => {
  await page.addInitScript(() => {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const requestUrl = new URL(
        typeof input === 'string' ? input : input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      // Simulate the Vercel backend whenever online. Once the context enters
      // airplane mode, the request is allowed to fail so the stored mode is used.
      if (requestUrl.pathname === '/api/settings' && navigator.onLine) {
        return new Response(JSON.stringify({
          mode: 'cloud',
          workspace: { root: null, contentRoot: 'content' },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return nativeFetch(input, init);
    };
  });
  await page.goto('/v2');
  await expect(page.locator('#v2-main')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Biblioteca' })).toBeVisible();
  const post = page.locator('[data-kind="post"][data-id="e2e-post"]');
  await expect(post).toBeVisible();
  await page.locator('[data-menu="post"][data-id="e2e-post"]').click();
  await page.getByRole('button', { name: 'Salvar texto offline' }).click();
  await expect(page.locator('#status-line')).toContainText('recurso(s) visual(is) salvos neste dispositivo.');
  await post.click();
  await expect(page.locator('.block-editor-canvas')).toContainText('Texto original.');
  await page.locator('#back-library').click();
  await expect(page.getByRole('heading', { name: 'Biblioteca' })).toBeVisible();

  const pwa = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const manifest = await fetch('/writer.webmanifest').then((response) => response.json());
    const keys = await caches.keys();
    const cache = await caches.open('writer-v2-shell-v2');
    const cachedShell = await Promise.all(
      ['/v2', '/v2/client.js', '/v2/client.css'].map(async (url) => Boolean(await cache.match(url))),
    );
    return {
      active: Boolean(registration.active),
      manifestStart: manifest.start_url,
      manifestDisplay: manifest.display,
      cacheExists: keys.includes('writer-v2-shell-v2'),
      cachedShell,
    };
  });

  expect(pwa.active).toBe(true);
  expect(pwa.manifestStart).toBe('/v2');
  expect(pwa.manifestDisplay).toBe('standalone');
  expect(pwa.cacheExists).toBe(true);
  expect(pwa.cachedShell.every(Boolean)).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem('writer-v2-backend-mode'))).toBe('cloud');
  const offlineSelection = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const record = await new Promise<{key:string;resourceUrls:string[]}|undefined>((resolve, reject) => {
      const request = db.transaction('catalog', 'readonly').objectStore('catalog').get('selection:post:e2e-post');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return record;
  });
  expect(offlineSelection?.resourceUrls).toContain('/api/post/e2e-post');
  const offlineGif = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const keys = await new Promise<string[]>((resolve, reject) => {
      const request = db.transaction('assets', 'readonly').objectStore('assets').getAllKeys();
      request.onsuccess = () => resolve(request.result as string[]);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return keys.find((key) => String(key).includes('tiny.gif')) ?? null;
  });
  expect(offlineGif).toContain('/api/post-image?name=tiny.gif');

  await page.context().setOffline(true);
  const gifResponse = await page.evaluate(async () => {
    const response = await fetch('/api/post-image?post=e2e-post&name=tiny.gif');
    return { ok: response.ok, type: response.headers.get('content-type'), size: (await response.blob()).size };
  });
  expect(gifResponse.ok).toBe(true);
  expect(gifResponse.type).toContain('image/gif');
  expect(gifResponse.size).toBeGreaterThan(0);
  await page.reload();
  await expect(page.locator('#v2-main')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Biblioteca' })).toBeVisible();
  const cachedPost = page.locator('[data-kind="post"][data-id="e2e-post"]');
  await expect(cachedPost).toBeVisible();
  await cachedPost.click();
  await expect(page.locator('.block-editor-canvas')).toContainText('Texto original.');
  await expect(page.locator('#publish-document')).toHaveText('Preparar sincronização');
});


test('cloud attachment stays local until manual sync and is sent as a binary asset', async ({ page }) => {
  let syncPayload: Record<string, unknown> | null = null;
  const fileBytes = Buffer.from('<!doctype html><title>Guia</title><p>Arquivo de teste</p>', 'utf8');

  await page.route('**/api/settings', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ mode: 'cloud', workspace: { root: null, contentRoot: 'content' } }),
  }));
  await page.route('**/api/sync', async (route) => {
    syncPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, commitSha: 'asset-upload-commit' }),
    });
  });

  await openTestPost(page);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('#attach-file').click(),
  ]);
  await chooser.setFiles({ name: 'manual.html', mimeType: 'text/html', buffer: fileBytes });
  await page.locator('#text-dialog-value').fill('Baixar guia');
  await page.locator('#text-dialog-form button[type="submit"]').click();
  await expect(page.locator('.block-editor-canvas')).toContainText('Baixar guia');

  const queued = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rows = await new Promise<Array<{type:string;path:string;body:{content:string;mime:string}}>>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result as Array<{type:string;path:string;body:{content:string;mime:string}}> );
      request.onerror = () => reject(request.error);
    });
    db.close();
    return rows;
  });
  expect(queued).toHaveLength(1);
  expect(queued[0].type).toBe('asset');
  expect(queued[0].path).toMatch(/^apps\\/blog\\/public\\/downloads\\/\\d+-manual\\.html$/);
  expect(queued[0].body.mime).toBe('text/html');
  expect(queued[0].body.content).toBe(fileBytes.toString('base64'));

  await page.locator('#settings-toggle').click();
  await page.locator('#sync-offline').click();
  await expect(page.locator('#settings-status')).toContainText('1 arquivo(s) sincronizado(s) no GitHub', { timeout: 10_000 });

  expect(syncPayload).not.toBeNull();
  const operations = syncPayload!.operations as Array<Record<string, unknown>>;
  expect(operations).toHaveLength(1);
  expect(operations[0].type).toBe('asset');
  expect((operations[0].body as Record<string, unknown>).content).toBe(fileBytes.toString('base64'));

  const remaining = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('writer-v2-local');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('operations', 'readonly').objectStore('operations').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return rows;
  });
  expect(remaining).toHaveLength(0);
});
