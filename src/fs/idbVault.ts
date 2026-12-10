import { openDb, reqToPromise, txDone, deleteDb } from '../lib/idb';
import { splitPath, basename } from '../lib/path';
import { VaultError, type FileStat, type Vault, type VaultEntry, type WriteData } from './types';

/** A file's or folder's details: what listing the notebook needs, without the file's contents. */
interface Meta {
  path: string;
  kind: 'file' | 'directory';
  size?: number;
  type?: string;
  lastModified: number;
}

interface Rec extends Meta {
  /**
   * Text as a string, anything else as an ArrayBuffer (with its media type in `type`). Safari's
   * private windows cannot store Blobs in IndexedDB; notebooks saved before that was known may
   * still hold Blobs, which are read as before.
   */
  data?: Blob | string | ArrayBuffer;
}

/** The files, with their contents. */
const FILES = 'files';
/**
 * Every file's and folder's details. Listing a folder, or asking a file's size and date, reads only
 * these: reading them from FILES loaded every file's contents, attachments included, which made a
 * notebook stored in the browser slow to scan (on a phone, at every change the computer sent).
 */
const META = 'meta';

const sizeOf = (data: Rec['data']) =>
  typeof data === 'string' ? new TextEncoder().encode(data).length : data instanceof Blob ? data.size : (data?.byteLength ?? 0);
const metaOf = (rec: Rec): Meta => ({
  path: rec.path,
  kind: rec.kind,
  size: rec.size ?? sizeOf(rec.data),
  type: rec.type,
  lastModified: rec.lastModified,
});
const below = (p: string) => IDBKeyRange.bound(p + '/', p + '/\uffff');

/**
 * Vault stored inside the browser (IndexedDB). Works in every modern browser;
 * the notebook can be exported as a .zip of Markdown files at any time.
 */
export class IdbVault implements Vault {
  readonly kind = 'browser' as const;
  readonly id: string;
  readonly name: string;
  private db: IDBDatabase;
  /** Short-lived stats populated by list()/walk() so scanVault() avoids opening a transaction per file. */
  private stats = new Map<string, { stat: FileStat; at: number }>();

  private constructor(db: IDBDatabase, id: string, name: string) {
    this.db = db;
    this.id = id;
    this.name = name;
  }

  static dbName(id: string) {
    // The app's former name: kept so notebooks stored in the browser before the rename stay available.
    return `genecraft-notebook-${id}`;
  }

  static async open(id: string, name: string): Promise<IdbVault> {
    const db = await openDb(IdbVault.dbName(id), 2, (d, oldVersion, tx) => {
      if (!d.objectStoreNames.contains(FILES)) d.createObjectStore(FILES, { keyPath: 'path' });
      if (d.objectStoreNames.contains(META)) return;
      const meta = d.createObjectStore(META, { keyPath: 'path' });
      if (oldVersion < 1) return;
      // A notebook from before: its details, once, from the files themselves.
      const cursor = tx.objectStore(FILES).openCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c) return;
        meta.put(metaOf(c.value as Rec));
        c.continue();
      };
    });
    return new IdbVault(db, id, name);
  }

  static async destroy(id: string) {
    await deleteDb(IdbVault.dbName(id));
  }

  close() {
    this.stats.clear();
    this.db.close();
  }

  private changed(path: string) {
    this.stats.delete(path);
    for (const key of this.stats.keys()) if (key.startsWith(`${path}/`)) this.stats.delete(key);
  }

  private tx(stores: string[], mode: IDBTransactionMode) {
    return this.db.transaction(stores, mode);
  }

  private async meta(path: string): Promise<Meta | undefined> {
    return reqToPromise(this.tx([META], 'readonly').objectStore(META).get(path) as IDBRequest<Meta | undefined>);
  }

  private async file(path: string): Promise<Rec | undefined> {
    return reqToPromise(this.tx([FILES], 'readonly').objectStore(FILES).get(path) as IDBRequest<Rec | undefined>);
  }

  async list(dir: string): Promise<VaultEntry[]> {
    const prefix = splitPath(dir).join('/');
    const store = this.tx([META], 'readonly').objectStore(META);
    const recs = await reqToPromise((prefix ? store.getAll(below(prefix)) : store.getAll()) as IDBRequest<Meta[]>);
    const at = Date.now();
    const seen = new Map<string, VaultEntry>();
    const start = prefix ? prefix.length + 1 : 0;
    for (const rec of recs) {
      if (rec.kind === 'file') this.stats.set(rec.path, { stat: { size: rec.size ?? 0, lastModified: rec.lastModified }, at });
      const rest = rec.path.slice(start);
      if (!rest) continue;
      const slash = rest.indexOf('/');
      const name = slash === -1 ? rest : rest.slice(0, slash);
      const kind = slash === -1 ? rec.kind : 'directory';
      const path = prefix ? `${prefix}/${name}` : name;
      const prev = seen.get(name);
      if (!prev || kind === 'directory') seen.set(name, { name, kind, path });
    }
    return [...seen.values()];
  }

  async walk(dir: string, skip: (entry: VaultEntry) => boolean = () => false): Promise<VaultEntry[]> {
    const prefix = splitPath(dir).join('/');
    const store = this.tx([META], 'readonly').objectStore(META);
    const recs = await reqToPromise((prefix ? store.getAll(below(prefix)) : store.getAll()) as IDBRequest<Meta[]>);
    const at = Date.now();
    const byPath = new Map<string, VaultEntry>();
    const start = prefix ? prefix.length + 1 : 0;
    for (const rec of recs) {
      if (rec.kind === 'file') this.stats.set(rec.path, { stat: { size: rec.size ?? 0, lastModified: rec.lastModified }, at });
      const rest = rec.path.slice(start);
      if (!rest) continue;
      const parts = rest.split('/');
      for (let i = 0; i < parts.length - 1; i++) {
        const p = prefix ? `${prefix}/${parts.slice(0, i + 1).join('/')}` : parts.slice(0, i + 1).join('/');
        if (!byPath.has(p)) byPath.set(p, { name: parts[i], path: p, kind: 'directory' });
      }
      const name = parts[parts.length - 1];
      const prev = byPath.get(rec.path);
      if (!prev || rec.kind === 'directory') byPath.set(rec.path, { name, path: rec.path, kind: rec.kind });
    }
    // Parents before children so skipped directories exclude their entire subtree.
    const ordered = [...byPath.values()].sort((a, b) => a.path.split('/').length - b.path.split('/').length);
    const skippedDirs = new Set<string>();
    const out: VaultEntry[] = [];
    for (const entry of ordered) {
      let ancestorSkipped = false;
      let cur = entry.path;
      for (;;) {
        const slash = cur.lastIndexOf('/');
        if (slash <= prefix.length) break;
        cur = cur.slice(0, slash);
        if (skippedDirs.has(cur)) {
          ancestorSkipped = true;
          break;
        }
      }
      if (ancestorSkipped) continue;
      if (skip(entry)) {
        if (entry.kind === 'directory') skippedDirs.add(entry.path);
        continue;
      }
      out.push(entry);
    }
    return out;
  }

  async stat(path: string): Promise<FileStat | null> {
    const p = splitPath(path).join('/');
    const hit = this.stats.get(p);
    if (hit && Date.now() - hit.at < 3000) return hit.stat;
    const rec = await this.meta(p);
    if (!rec || rec.kind !== 'file') return null;
    const stat = { size: rec.size ?? 0, lastModified: rec.lastModified };
    this.stats.set(p, { stat, at: Date.now() });
    return stat;
  }

  async readText(path: string): Promise<string> {
    const rec = await this.file(splitPath(path).join('/'));
    if (!rec || rec.kind !== 'file') throw new VaultError(`Not found: ${path}`, 'not-found');
    if (rec.data instanceof ArrayBuffer) return new TextDecoder().decode(rec.data);
    return typeof rec.data === 'string' ? rec.data : (rec.data?.text() ?? '');
  }

  async readBlob(path: string): Promise<Blob> {
    const p = splitPath(path).join('/');
    const rec = await this.file(p);
    if (!rec || rec.kind !== 'file') throw new VaultError(`Not found: ${path}`, 'not-found');
    const data = rec.data ?? '';
    const blob =
      typeof data === 'string'
        ? new Blob([data], { type: 'text/plain' })
        : data instanceof ArrayBuffer
          ? new Blob([data], { type: rec.type ?? '' })
          : data;
    return new File([blob], basename(p), { lastModified: rec.lastModified, type: blob.type });
  }

  async write(path: string, data: WriteData): Promise<void> {
    const parts = splitPath(path);
    if (!parts.length) throw new VaultError('Invalid path');
    const p = parts.join('/');
    // Read the bytes before the transaction starts: it would close while waiting for them.
    let stored: string | ArrayBuffer;
    let type: string | undefined;
    if (typeof data === 'string') stored = data;
    else if (data instanceof Blob) {
      stored = await data.arrayBuffer();
      type = data.type || undefined;
    } else if (data instanceof ArrayBuffer) stored = data.slice(0);
    else stored = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const size = sizeOf(stored);
    const tx = this.tx([FILES, META], 'readwrite');
    const meta = tx.objectStore(META);
    const now = Date.now();
    for (let i = 1; i < parts.length; i++) meta.put({ path: parts.slice(0, i).join('/'), kind: 'directory', lastModified: now } satisfies Meta);
    const rec: Rec = { path: p, kind: 'file', data: stored, type, size, lastModified: now };
    tx.objectStore(FILES).put(rec);
    meta.put(metaOf(rec));
    await txDone(tx);
    this.stats.set(p, { stat: { size, lastModified: now }, at: Date.now() });
  }

  async remove(path: string): Promise<void> {
    const p = splitPath(path).join('/');
    if (!p) throw new VaultError('Refusing to remove the notebook root');
    this.changed(p);
    const tx = this.tx([FILES, META], 'readwrite');
    for (const name of [FILES, META]) {
      tx.objectStore(name).delete(p);
      tx.objectStore(name).delete(below(p));
    }
    await txDone(tx);
  }

  async mkdir(path: string): Promise<void> {
    const parts = splitPath(path);
    if (!parts.length) return;
    const tx = this.tx([META], 'readwrite');
    const now = Date.now();
    for (let i = 1; i <= parts.length; i++)
      tx.objectStore(META).put({ path: parts.slice(0, i).join('/'), kind: 'directory', lastModified: now } satisfies Meta);
    await txDone(tx);
  }

  async exists(path: string): Promise<boolean> {
    const p = splitPath(path).join('/');
    if (!p) return true;
    const hit = this.stats.get(p);
    if (hit && Date.now() - hit.at < 3000) return true;
    if (await this.meta(p)) return true;
    return (await reqToPromise(this.tx([META], 'readonly').objectStore(META).count(below(p)))) > 0;
  }

  async moveFile(from: string, to: string): Promise<void> {
    const parts = splitPath(to);
    if (!parts.length) throw new VaultError('Invalid path');
    const fromPath = splitPath(from).join('/');
    const toPath = parts.join('/');
    if (fromPath === toPath) return;
    const src = await this.file(fromPath);
    if (!src || src.kind !== 'file') throw new VaultError(`Not found: ${from}`, 'not-found');
    this.changed(fromPath);
    this.changed(toPath);
    const now = Date.now();
    const data = src.data instanceof ArrayBuffer ? src.data.slice(0) : src.data;
    const size = src.size ?? sizeOf(data);
    const rec: Rec = { ...src, path: toPath, data, size, lastModified: src.lastModified || now };
    const tx = this.tx([FILES, META], 'readwrite');
    const meta = tx.objectStore(META);
    const files = tx.objectStore(FILES);
    for (let i = 1; i < parts.length; i++) meta.put({ path: parts.slice(0, i).join('/'), kind: 'directory', lastModified: now } satisfies Meta);
    files.put(rec);
    meta.put(metaOf(rec));
    files.delete(fromPath);
    meta.delete(fromPath);
    await txDone(tx);
    this.stats.set(toPath, { stat: { size, lastModified: rec.lastModified }, at: Date.now() });
  }
}
