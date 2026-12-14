/**
 * IndexedDB storage for the Writer V2 PWA.
 *
 * This database is deliberately separate from Cache Storage: records here
 * are application data that must survive browser restarts and SW updates.
 * Schema version 2 repairs and reserves stores for the selective library, binary assets,
 * durable operations, trash, metadata and emergency recovery.
 */
const DATABASE_NAME = 'writer-v2-local';
const DATABASE_VERSION = 2;

type StoreName = 'catalog' | 'documents' | 'assets' | 'operations' | 'trash' | 'meta' | 'recovery';

interface KeyedRecord {
  key: string;
  [field: string]: unknown;
}

interface IdRecord {
  id: string;
  [field: string]: unknown;
}

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB não está disponível neste navegador.'));
  }
  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);

    request.onupgradeneeded = () => {
      const database = request.result;
      const stores: Array<[StoreName, 'key' | 'id']> = [
        ['catalog', 'key'],
        ['documents', 'key'],
        ['assets', 'key'],
        ['operations', 'id'],
        ['trash', 'id'],
        ['meta', 'key'],
        ['recovery', 'key'],
      ];
      for (const [name, keyPath] of stores) {
        if (!database.objectStoreNames.contains(name)) {
          database.createObjectStore(name, { keyPath });
        }
      }
    };

    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        databasePromise = null;
      };
      resolve(database);
    };
    request.onerror = () => {
      databasePromise = null;
      reject(request.error ?? new Error('Não foi possível abrir o armazenamento local.'));
    };
    request.onblocked = () => {
      databasePromise = null;
      reject(new Error('Feche outras abas do Writer para atualizar o armazenamento local.'));
    };
  });

  return databasePromise;
}

function transactionFinished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('A gravação local foi cancelada.'));
    transaction.onerror = () => reject(transaction.error ?? new Error('Falha ao gravar no armazenamento local.'));
  });
}

export async function readRecord<T>(store: StoreName, key: string): Promise<T | null> {
  const database = await openDatabase();
  const transaction = database.transaction(store, 'readonly');
  const done = transactionFinished(transaction);
  const request = transaction.objectStore(store).get(key);
  const result = await new Promise<T | undefined>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T | undefined);
    request.onerror = () => reject(request.error ?? new Error('Falha ao ler o armazenamento local.'));
  });
  await done;
  return result ?? null;
}

export async function writeRecord<T extends KeyedRecord | IdRecord>(store: StoreName, value: T): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(store, 'readwrite');
  const done = transactionFinished(transaction);
  transaction.objectStore(store).put(value);
  await done;
}

export async function writeOfflineMutationAndDocument<
  O extends IdRecord,
  D extends KeyedRecord,
>(operation: O, document: D): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(['operations', 'documents'], 'readwrite');
  const done = transactionFinished(transaction);
  transaction.objectStore('operations').put(operation);
  transaction.objectStore('documents').put(document);
  await done;
}

export async function writeOfflineTrashMutation<
  O extends IdRecord,
  T extends IdRecord,
  D extends KeyedRecord,
>(
  operations: O[],
  trashItem: T,
  documents: D[],
  removeOperationIds: string[] = [],
): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(['operations', 'trash', 'documents'], 'readwrite');
  const done = transactionFinished(transaction);
  const operationStore = transaction.objectStore('operations');
  for (const id of removeOperationIds) operationStore.delete(id);
  for (const operation of operations) operationStore.put(operation);
  transaction.objectStore('trash').put(trashItem);
  for (const document of documents) transaction.objectStore('documents').put(document);
  await done;
}

export async function restoreOfflineTrashMutation<
  O extends IdRecord,
  D extends KeyedRecord,
>(
  trashId: string,
  operations: O[],
  documents: D[],
  removeOperationIds: string[] = [],
): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(['operations', 'trash', 'documents'], 'readwrite');
  const done = transactionFinished(transaction);
  const operationStore = transaction.objectStore('operations');
  for (const id of removeOperationIds) operationStore.delete(id);
  for (const operation of operations) operationStore.put(operation);
  for (const document of documents) transaction.objectStore('documents').put(document);
  transaction.objectStore('trash').delete(trashId);
  await done;
}

export async function removeRecord(store: StoreName, key: string): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(store, 'readwrite');
  const done = transactionFinished(transaction);
  transaction.objectStore(store).delete(key);
  await done;
}

export async function listRecords<T>(store: StoreName): Promise<T[]> {
  const database = await openDatabase();
  const transaction = database.transaction(store, 'readonly');
  const done = transactionFinished(transaction);
  const request = transaction.objectStore(store).getAll();
  const result = await new Promise<T[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error ?? new Error('Falha ao listar o armazenamento local.'));
  });
  await done;
  return result;
}

export async function readRecovery<T>(): Promise<T | null> {
  const record = await readRecord<{ key: string; value: T }>('recovery', 'active');
  return record?.value ?? null;
}

export async function writeRecovery<T>(value: T): Promise<void> {
  await writeRecord('recovery', { key: 'active', value, updatedAt: Date.now() });
}

export async function clearRecoveryRecord(): Promise<void> {
  await removeRecord('recovery', 'active');
}

export async function getStorageEstimate(): Promise<StorageEstimate | null> {
  if (!navigator.storage?.estimate) return null;
  return navigator.storage.estimate();
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (!navigator.storage?.persist) return false;
  return navigator.storage.persist();
}
