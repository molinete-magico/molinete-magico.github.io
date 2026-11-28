export interface EncryptionMeta {
  version: 1;
  salt: string;
  verifier: { iv: string; ciphertext: string };
}

const VERIFY_TEXT = 'molinete-magico-project-document-v1';
const ITERATIONS = 310_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
}

export async function unlockDocument(meta: EncryptionMeta, password: string): Promise<CryptoKey> {
  if (meta.version !== 1 || !meta.salt || !meta.verifier?.iv || !meta.verifier?.ciphertext) {
    throw new Error('Metadados de proteção inválidos ou incompatíveis.');
  }
  const key = await deriveKey(password, fromBase64(meta.salt));
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(meta.verifier.iv) },
      key,
      fromBase64(meta.verifier.ciphertext),
    );
    if (decoder.decode(plaintext) !== VERIFY_TEXT) throw new Error('Senha incorreta.');
    return key;
  } catch {
    throw new Error('Senha incorreta ou dados de proteção inválidos.');
  }
}

export async function decryptDocumentBody(payload: string, key: CryptoKey): Promise<string> {
  const match = /^MOLINAS_ENC_V1:([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(payload.trim());
  if (!match) throw new Error('O conteúdo protegido está em um formato inválido.');
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(match[1]) },
      key,
      fromBase64(match[2]),
    );
    return decoder.decode(plaintext);
  } catch {
    throw new Error('Não foi possível descriptografar este documento.');
  }
}
