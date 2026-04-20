import { openDB } from 'idb';
import { DB_CONFIG } from '../shared/constants.js';

let dbPromise = null;

export function initDB() {
  if (!dbPromise) {
    dbPromise = openDB(DB_CONFIG.NAME, DB_CONFIG.VERSION, {
      upgrade(db) {
        // v5: recreate stores with tabId support
        if (db.objectStoreNames.contains(DB_CONFIG.CHUNK_STORE)) {
          db.deleteObjectStore(DB_CONFIG.CHUNK_STORE);
        }
        if (db.objectStoreNames.contains(DB_CONFIG.METADATA_STORE)) {
          db.deleteObjectStore(DB_CONFIG.METADATA_STORE);
        }
        const chunkStore = db.createObjectStore(DB_CONFIG.CHUNK_STORE, { autoIncrement: true });
        chunkStore.createIndex('by_tabId', 'tabId');
        db.createObjectStore(DB_CONFIG.METADATA_STORE); // keyed by tabId string
      },
    });
  }
  return dbPromise;
}

export async function saveChunk(tabId, chunk) {
  const db = await initDB();
  const tx = db.transaction(DB_CONFIG.CHUNK_STORE, 'readwrite');
  await tx.store.add({ tabId: String(tabId), data: chunk });
  await tx.done;
}

export async function getAllChunks(tabId) {
  const db = await initDB();
  const tx = db.transaction(DB_CONFIG.CHUNK_STORE, 'readonly');
  const records = await tx.store.index('by_tabId').getAll(IDBKeyRange.only(String(tabId)));
  return records.map(r => r.data);
}

export async function clearChunks(tabId) {
  const db = await initDB();
  const tx = db.transaction(DB_CONFIG.CHUNK_STORE, 'readwrite');
  if (!tabId) {
    await tx.store.clear();
  } else {
    const keys = await tx.store.index('by_tabId').getAllKeys(IDBKeyRange.only(String(tabId)));
    const deletes = keys.map(key => tx.store.delete(key));
    await Promise.all(deletes);
  }
  await tx.done;
}

export async function getChunkCount(tabId) {
  const db = await initDB();
  if (!tabId) return await db.count(DB_CONFIG.CHUNK_STORE);
  const tx = db.transaction(DB_CONFIG.CHUNK_STORE, 'readonly');
  return await tx.store.index('by_tabId').count(IDBKeyRange.only(String(tabId)));
}

export async function setMetadata(tabId, data) {
  const db = await initDB();
  const tx = db.transaction(DB_CONFIG.METADATA_STORE, 'readwrite');
  await tx.store.put({ ...data, tabId: String(tabId) }, String(tabId));
  await tx.done;
}

export async function getMetadata(tabId) {
  const db = await initDB();
  return await db.get(DB_CONFIG.METADATA_STORE, String(tabId));
}

export async function clearMetadata(tabId) {
  const db = await initDB();
  const tx = db.transaction(DB_CONFIG.METADATA_STORE, 'readwrite');
  if (!tabId) {
    await tx.store.clear();
  } else {
    await tx.store.delete(String(tabId));
  }
  await tx.done;
}

export async function getOrphanedSessions() {
  const db = await initDB();
  const allMetadata = await db.getAll(DB_CONFIG.METADATA_STORE);
  const results = [];
  for (const meta of allMetadata) {
    const count = await getChunkCount(meta.tabId);
    if (count > 0) results.push({ tabId: meta.tabId, chunkCount: count, metadata: meta });
  }
  return results;
}
