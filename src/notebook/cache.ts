/**
 * Cached metadata of each notebook's Markdown files, keyed by notebook id and validated against
 * each file's lastModified time on open. Unchanged files skip readText(), YAML parsing, and
 * bodyFacts() on reload; any missing or unreadable cache falls back to a full scan.
 */
import { openDb, reqToPromise, txDone } from '../lib/idb';
import type { DocMeta } from './model';

const DB = 'assaycraft-cache';
const STORE = 'meta';
/** Bump whenever DocMeta / bodyFacts changes shape so older caches refresh automatically. */
const CACHE_VERSION = 1;

export interface MetaCache {
  v: number;
  docs: Record<string, DocMeta>;
  unicodeNames?: boolean;
}

let dbPromise: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('No IndexedDB'));
  dbPromise ??= openDb(DB, 1, (d) => {
    if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE);
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

export async function loadMetaCache(id: string): Promise<MetaCache | undefined> {
  try {
    const d = await open();
    const rec = await reqToPromise(d.transaction(STORE).objectStore(STORE).get(id) as IDBRequest<MetaCache | undefined>);
    if (!rec || rec.v !== CACHE_VERSION || !rec.docs || typeof rec.docs !== 'object') return undefined;
    return rec;
  } catch {
    return undefined;
  }
}

export async function saveMetaCache(id: string, data: Omit<MetaCache, 'v'>): Promise<void> {
  try {
    const d = await open();
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put({ v: CACHE_VERSION, ...data } satisfies MetaCache, id);
    await txDone(tx);
  } catch {
    /* cache is optional; ignore quota or private-mode errors */
  }
}

export async function deleteMetaCache(id: string): Promise<void> {
  try {
    const d = await open();
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    await txDone(tx);
  } catch {
    /* ignore */
  }
}
