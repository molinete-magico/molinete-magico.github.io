import type { EncryptionMeta } from '../shared/types';

const VERIFY_TEXT = 'molinete-magico-project-document-v1';
const ITERATIONS = 310_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

// Web Crypto's newer TypeScript definitions require an ArrayBuffer-backed view.
// Copying keeps the bytes identical while avoiding ArrayBufferLike incompatibilities.
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: toArrayBuffer(salt), iterations: ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function createDocumentEncryption(password: string): Promise<{ meta: EncryptionMeta; key: CryptoKey }> {
  if (password.length < 8) throw new Error('Use uma senha com pelo menos 8 caracteres.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(password, salt);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv) }, key, encoder.encode(VERIFY_TEXT));
  return {
    key,
    meta: { version: 1, salt: toBase64(salt), verifier: { iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) } },
  };
}

export async function unlockDocument(meta: EncryptionMeta, password: string): Promise<CryptoKey> {
  if (meta.version !== 1 || !meta.salt || !meta.verifier?.iv || !meta.verifier?.ciphertext) {
    throw new Error('Metadados de proteção inválidos ou incompatíveis.');
  }
  const key = await deriveKey(password, fromBase64(meta.salt));
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(fromBase64(meta.verifier.iv)) },
      key,
      toArrayBuffer(fromBase64(meta.verifier.ciphertext)),
    );
    if (decoder.decode(plaintext) !== VERIFY_TEXT) throw new Error('Senha incorreta.');
    return key;
  } catch {
    throw new Error('Senha incorreta ou dados de proteção inválidos.');
  }
}

export async function encryptDocumentBody(markdown: string, key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv) }, key, encoder.encode(markdown));
  return 'MOLINAS_ENC_V1:' + toBase64(iv) + ':' + toBase64(new Uint8Array(ciphertext));
}

export async function decryptDocumentBody(payload: string, key: CryptoKey): Promise<string> {
  const match = /^MOLINAS_ENC_V1:([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(payload.trim());
  if (!match) throw new Error('O conteúdo protegido está em um formato inválido.');
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(fromBase64(match[1])) },
      key,
      toArrayBuffer(fromBase64(match[2])),
    );
    return decoder.decode(plaintext);
  } catch {
    throw new Error('Não foi possível descriptografar este documento.');
  }
}
