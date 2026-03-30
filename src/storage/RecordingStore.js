import { openDB } from 'idb';
import { DB_CONFIG } from '../shared/constants.js';

let dbPromise = null;

export function initDB() {
  if (!dbPromise) {
    dbPromise = openDB(DB_CONFIG.NAME, DB_CONFIG.VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(DB_CONFIG.CHUNK_STORE)) {
          db.createObjectStore(DB_CONFIG.CHUNK_STORE, { autoIncrement: true });
        }
      },
    });
  }
  return dbPromise;
}

export async function clearChunks() {
  const db = await initDB();
  const tx = db.transaction(DB_CONFIG.CHUNK_STORE, 'readwrite');
  await tx.store.clear();
  await tx.done;
}

export async function saveChunk(chunk) {
  const db = await initDB();
  const tx = db.transaction(DB_CONFIG.CHUNK_STORE, 'readwrite');
  await tx.store.add(chunk);
  await tx.done;
}

export async function getAllChunks() {
  const db = await initDB();
  return await db.getAll(DB_CONFIG.CHUNK_STORE);
}
