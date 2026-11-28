import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { decryptDocumentBody, unlockDocument, type EncryptionMeta } from './project-crypto';

function renderProtected(node: HTMLElement, markdown: string) {
  const target = node.querySelector<HTMLElement>('[data-unlocked-content]');
  const form = node.querySelector<HTMLFormElement>('[data-unlock-form]');
  if (!target) return;
  const html = marked.parse(markdown, { async: false });
  target.innerHTML = DOMPurify.sanitize(typeof html === 'string' ? html : String(html));
  target.hidden = false;
  if (form) form.hidden = true;
}

export async function initializeProtectedReader() {
  const nodes = Array.from(document.querySelectorAll<HTMLElement>('[data-protected-document]'));
  for (const node of nodes) {
    const meta = JSON.parse(node.dataset.meta || '{}') as EncryptionMeta;
    const payload = node.dataset.payload || '';
    const projectId = node.dataset.project || '';
    const sessionKey = projectId ? 'molinete-project-access:' + projectId : '';
    const form = node.querySelector<HTMLFormElement>('[data-unlock-form]');
    const input = form?.querySelector<HTMLInputElement>('input[type="password"]');
    const error = node.querySelector<HTMLElement>('[data-unlock-error]');
    const unlock = async (password: string) => {
      const key = await unlockDocument(meta, password);
      const markdown = await decryptDocumentBody(payload, key);
      renderProtected(node, markdown);
      if (sessionKey) sessionStorage.setItem(sessionKey, password);
    };
    if (sessionKey) {
      const cached = sessionStorage.getItem(sessionKey);
      if (cached) {
        try { await unlock(cached); continue; }
        catch { sessionStorage.removeItem(sessionKey); }
      }
    }
    if (form && input) {
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!input.value) return;
        if (error) error.textContent = '';
        const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
        if (button) button.disabled = true;
        try { await unlock(input.value); input.value = ''; }
        catch { if (error) error.textContent = 'Senha incorreta. Confira e tente novamente.'; }
        finally { if (button) button.disabled = false; }
      });
    }
  }
}
