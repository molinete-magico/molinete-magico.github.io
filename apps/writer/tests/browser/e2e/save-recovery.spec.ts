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


test('cloud saves synchronize immediately and leave no queued operation', async ({ page }) => {
  let syncPayload: Record<string, unknown> | null = null;
  await page.route('**/api/settings', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ mode: 'cloud', workspace: { root: null, contentRoot: 'content' } }),
  }));
  await page.route('**/api/sync', async (route) => {
    syncPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, commitSha: 'online-save-commit' }),
    });
  });

  await page.route('**/api/post/e2e-post', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const post = await response.json() as Record<string, unknown>;
    post._sha = 'e2e-cloud-base-sha';
    await route.fulfill({ response, json: post });
  });
  await openTestPost(page);
  await placeCaretAtEnd(page);
  await page.keyboard.type(' salvo online');
  await page.locator('#save-document').click();
  await expect(page.locator('#status-line')).toContainText('sincronizado com o GitHub', { timeout: 10_000 });
  expect(syncPayload).not.toBeNull();
  const operations = syncPayload!.operations as Array<Record<string, unknown>>;
  expect(operations).toHaveLength(1);
  expect(operations[0].type).toBe('update');
  expect((operations[0].body as Record<string, unknown>).body).toContain('salvo online');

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

test('cloud mode refuses offline saves without queueing new operations and preserves editor recovery', async ({ page }) => {
  await page.route('**/api/settings', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ mode: 'cloud', workspace: { root: null, contentRoot: 'content' } }),
  }));
  await openTestPost(page);
  await page.context().setOffline(true);
  await placeCaretAtEnd(page);
  await page.keyboard.type(' edição que precisa de conexão');
  await page.locator('#save-document').click();
  await expect(page.locator('#status-line')).toContainText('online', { timeout: 10_000 });
  await expect(page.locator('.block-editor-canvas')).toContainText('edição que precisa de conexão');

  await expect.poll(() => page.evaluate(() => localStorage.getItem('writer-v2-recovery')))
    .toContain('edição que precisa de conexão');
  const recovery = await page.evaluate(() => localStorage.getItem('writer-v2-recovery'));
  expect(recovery).toContain('edição que precisa de conexão');
  const operations = await page.evaluate(async () => {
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
  expect(operations).toHaveLength(0);
});

test('cloud attachments synchronize immediately as binary assets', async ({ page }) => {
  let syncPayload: Record<string, unknown> | null = null;
  const fileBytes = Buffer.from('<!doctype html><title>Guia</title><p>Arquivo de teste</p>', 'utf8');
  await page.route('**/api/settings', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ mode: 'cloud', workspace: { root: null, contentRoot: 'content' } }),
  }));
  await page.route('**/api/sync', async (route) => {
    syncPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, commitSha: 'asset-online-commit' }),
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
  expect(syncPayload).not.toBeNull();
  const operations = syncPayload!.operations as Array<Record<string, unknown>>;
  expect(operations).toHaveLength(1);
  expect(operations[0].type).toBe('asset');
  expect((operations[0].body as Record<string, unknown>).content).toBe(fileBytes.toString('base64'));
});

test('PWA remains installable but does not cache the application shell for offline use', async ({ page }) => {
  await page.goto('/v2');
  await expect(page.locator('#v2-main')).toBeVisible();
  const pwa = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const manifest = await fetch('/writer.webmanifest').then((response) => response.json());
    const keys = await caches.keys();
    return {
      active: Boolean(registration.active),
      manifestStart: manifest.start_url,
      manifestDisplay: manifest.display,
      writerCaches: keys.filter((key) => key.startsWith('writer-v2-shell-')),
    };
  });
  expect(pwa.active).toBe(true);
  expect(pwa.manifestStart).toBe('/v2');
  expect(pwa.manifestDisplay).toBe('standalone');
  expect(pwa.writerCaches).toHaveLength(0);
});
