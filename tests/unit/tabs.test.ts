import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileStat, Vault, VaultEntry, WriteData } from '../../src/fs/types';
import {
  closeNotebook,
  flushWrite,
  moveDoc,
  openNotebook,
  patchMeta,
  readDoc,
  renameFolder,
  saveBody,
  startEntry,
  syncFileName,
  trashDoc,
  trashFolder,
} from '../../src/notebook/actions';
import { closeAllTabs, closeOtherTabs, closeTab, closeTabsToRight, getState, navigate, openInNewTab, reorderTabs } from '../../src/notebook/store';

class MemVault implements Vault {
  readonly kind = 'browser' as const;
  readonly id = 'tabs-test-vault';
  readonly name = 'Tabs Test';
  files = new Map<string, { data: Uint8Array<ArrayBuffer>; m: number }>();
  private clock = 1;

  async list(dir: string): Promise<VaultEntry[]> {
    const prefix = dir ? dir + '/' : '';
    const out = new Map<string, VaultEntry>();
    for (const p of this.files.keys()) {
      if (!p.startsWith(prefix)) continue;
      const name = p.slice(prefix.length).split('/')[0];
      const path = prefix + name;
      out.set(name, { name, path, kind: this.files.has(path) ? 'file' : 'directory' });
    }
    return [...out.values()];
  }
  async stat(path: string): Promise<FileStat | null> {
    const f = this.files.get(path);
    return f ? { size: f.data.length, lastModified: f.m } : null;
  }
  async readText(path: string) {
    const f = this.files.get(path);
    if (!f) throw new Error(`Missing ${path}`);
    return new TextDecoder().decode(f.data);
  }
  async readBlob(path: string) {
    const f = this.files.get(path);
    if (!f) throw new Error(`Missing ${path}`);
    return new Blob([f.data]);
  }
  async write(path: string, data: WriteData) {
    const bytes =
      typeof data === 'string'
        ? new TextEncoder().encode(data)
        : data instanceof Blob
          ? new Uint8Array(await data.arrayBuffer())
          : new Uint8Array(data instanceof ArrayBuffer ? data : data.slice().buffer);
    this.files.set(path, { data: bytes, m: this.clock++ });
  }
  async remove(path: string) {
    for (const p of [...this.files.keys()]) if (p === path || p.startsWith(path + '/')) this.files.delete(p);
  }
  async mkdir() {}
  async exists(path: string) {
    return this.files.has(path) || [...this.files.keys()].some((p) => p.startsWith(path + '/'));
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

afterEach(async () => {
  if (getState().vault) await closeNotebook({ discard: true });
  if (typeof sessionStorage !== 'undefined') sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe('multi-entry tabs', () => {
  it('opens tabbable doc kinds in order without duplicates and excludes stocks and boards', async () => {
    const v = new MemVault();
    const entryPath = 'Projects/EXP-0001 Assay.md';
    const protocolPath = 'Protocols/PROT-0001 Buffer.md';
    const notePath = 'Notes/Meeting.md';
    const tplPath = 'Templates/PCR.md';
    const stocksPath = 'Stocks/Plasmids.md';
    const boardPath = 'Boards/Experiments/_board.md';

    await v.write(entryPath, '---\nid: EXP-0001\ntitle: Assay\nkind: entry\nstatus: in-progress\n---\n\nBody\n');
    await v.write(protocolPath, '---\nid: PROT-0001\ntitle: Buffer\nkind: protocol\n---\n\nProtocol\n');
    await v.write(notePath, '---\ntitle: Meeting\nkind: note\n---\n\nNote\n');
    await v.write(tplPath, '---\ntitle: PCR\nkind: template\n---\n\nTemplate\n');
    await v.write(stocksPath, '---\ntitle: Plasmids\nkind: stocks\n---\n\n| Name |\n| --- |\n');
    await v.write(boardPath, '---\ntitle: Experiments\nkind: board\n---\n');
    await openNotebook(v, { seed: false });

    navigate({ name: 'doc', path: entryPath });
    navigate({ name: 'doc', path: protocolPath });
    navigate({ name: 'doc', path: notePath });
    navigate({ name: 'doc', path: tplPath });
    navigate({ name: 'doc', path: protocolPath }); // Already open: preserves order without duplicate
    navigate({ name: 'doc', path: stocksPath });
    navigate({ name: 'doc', path: boardPath });

    expect(getState().openTabs).toEqual([entryPath, protocolPath, notePath, tplPath]);
  });

  it('preserves openTabs on non-doc routes and supports opening background tabs', async () => {
    const v = new MemVault();
    const p1 = 'Projects/EXP-0001 First.md';
    const p2 = 'Projects/EXP-0002 Second.md';
    await v.write(p1, '---\nid: EXP-0001\ntitle: First\nkind: entry\nstatus: in-progress\n---\n');
    await v.write(p2, '---\nid: EXP-0002\ntitle: Second\nkind: entry\nstatus: in-progress\n---\n');
    await openNotebook(v, { seed: false });

    navigate({ name: 'doc', path: p1 });
    openInNewTab(p2, false);
    expect(getState().route).toEqual({ name: 'doc', path: p1 });
    expect(getState().openTabs).toEqual([p1, p2]);

    navigate({ name: 'calendar' });
    expect(getState().openTabs).toEqual([p1, p2]);
    navigate({ name: 'home' });
    expect(getState().openTabs).toEqual([p1, p2]);
    navigate({ name: 'settings' });
    expect(getState().openTabs).toEqual([p1, p2]);
  });

  it('reorders tabs, closes neighbor or right/other tabs, and navigates home when all tabs close', async () => {
    const v = new MemVault();
    const p1 = 'Projects/EXP-0001 One.md';
    const p2 = 'Projects/EXP-0002 Two.md';
    const p3 = 'Projects/EXP-0003 Three.md';
    const p4 = 'Projects/EXP-0004 Four.md';
    await v.write(p1, '---\nid: EXP-0001\ntitle: One\nkind: entry\nstatus: in-progress\n---\n');
    await v.write(p2, '---\nid: EXP-0002\ntitle: Two\nkind: entry\nstatus: in-progress\n---\n');
    await v.write(p3, '---\nid: EXP-0003\ntitle: Three\nkind: entry\nstatus: in-progress\n---\n');
    await v.write(p4, '---\nid: EXP-0004\ntitle: Four\nkind: entry\nstatus: in-progress\n---\n');
    await openNotebook(v, { seed: false });

    navigate({ name: 'doc', path: p1 });
    navigate({ name: 'doc', path: p2 });
    navigate({ name: 'doc', path: p3 });
    openInNewTab(p4, false);
    reorderTabs(0, 2); // [p2, p3, p1, p4]
    expect(getState().openTabs).toEqual([p2, p3, p1, p4]);

    // Active is p3 (index 1); closing active switches to right neighbor (p1)
    closeTab(p3);
    expect(getState().openTabs).toEqual([p2, p1, p4]);
    expect(getState().route).toEqual({ name: 'doc', path: p1 });

    // Close tabs to the right of p2 -> removes p1 and p4 and activates p2
    closeTabsToRight(p2);
    expect(getState().openTabs).toEqual([p2]);
    expect(getState().route).toEqual({ name: 'doc', path: p2 });

    // Closing last tab redirects to Home
    closeTab(p2);
    expect(getState().openTabs).toEqual([]);
    expect(getState().route).toEqual({ name: 'home' });

    // Reopen three tabs and verify closeOtherTabs & closeAllTabs
    navigate({ name: 'doc', path: p1 });
    navigate({ name: 'doc', path: p2 });
    navigate({ name: 'doc', path: p3 });
    closeOtherTabs(p2);
    expect(getState().openTabs).toEqual([p2]);
    expect(getState().route).toEqual({ name: 'doc', path: p2 });

    closeAllTabs();
    expect(getState().openTabs).toEqual([]);
    expect(getState().route).toEqual({ name: 'home' });
  });

  it('keeps openTabs synchronized across renames, startEntry, folder moves, and trashing', async () => {
    const v = new MemVault();
    const planned = 'Projects/FolderA/Planned Run.md';
    const docTwo = 'Projects/FolderA/EXP-0001 Second.md';
    const outside = 'Projects/FolderB/EXP-0002 Keep.md';
    await v.write(planned, '---\ntitle: Planned Run\nkind: entry\nstatus: planned\n---\n');
    await v.write(docTwo, '---\nid: EXP-0001\ntitle: Second\nkind: entry\nstatus: in-progress\n---\n');
    await v.write(outside, '---\nid: EXP-0002\ntitle: Keep\nkind: entry\nstatus: in-progress\n---\n');
    await openNotebook(v, { seed: false });

    navigate({ name: 'doc', path: planned });
    openInNewTab(docTwo, false);
    openInNewTab(outside, false);

    // startEntry numbers and renames the open planned tab
    const started = await startEntry(planned, { open: true });
    expect(started).toBe('Projects/FolderA/EXP-0003 Planned Run.md');
    expect(getState().openTabs).toEqual([started, docTwo, outside]);
    expect(getState().route).toEqual({ name: 'doc', path: started });

    // syncFileName after title change updates tab path in place
    patchMeta(started, { title: 'Updated Run' }, 0);
    await flushWrite(started);
    const synced = await syncFileName(started);
    expect(synced).toBe('Projects/FolderA/EXP-0003 Updated Run.md');
    expect(getState().openTabs).toEqual([synced, docTwo, outside]);

    // moveDoc updates tab path
    const moved = await moveDoc(synced, 'Projects/FolderB');
    expect(moved).toBe('Projects/FolderB/EXP-0003 Updated Run.md');
    expect(getState().openTabs).toEqual([moved, docTwo, outside]);

    // renameFolder remaps open tabs inside the folder
    await renameFolder('Projects/FolderA', 'FolderRenamed');
    const movedTwo = 'Projects/FolderRenamed/EXP-0001 Second.md';
    expect(getState().openTabs).toEqual([moved, movedTwo, outside]);

    // trashDoc moves active focus to adjacent tab, or home when last tab is trashed
    navigate({ name: 'doc', path: moved });
    await trashDoc(moved, { quiet: true });
    expect(getState().openTabs).toEqual([movedTwo, outside]);
    expect(getState().route).toEqual({ name: 'doc', path: movedTwo });

    await trashFolder('Projects/FolderRenamed');
    expect(getState().openTabs).toEqual([outside]);
    expect(getState().route).toEqual({ name: 'doc', path: outside });

    await trashDoc(outside, { quiet: true });
    expect(getState().openTabs).toEqual([]);
    expect(getState().route).toEqual({ name: 'home' });
  });

  it('returns buffered edits from readDoc during rapid tab switches', async () => {
    const v = new MemVault();
    const p1 = 'Projects/EXP-0001 Draft.md';
    await v.write(p1, '---\nid: EXP-0001\ntitle: Draft\nkind: entry\nstatus: in-progress\n---\n\nInitial text\n');
    await openNotebook(v, { seed: false });

    const savePromise = saveBody(p1, 'Rapidly edited body\n');
    const loaded = await readDoc(p1);
    expect(loaded.body).toBe('Rapidly edited body\n');
    await savePromise;
  });

  it('persists openTabs per notebook in sessionStorage, prunes stale docs, and clears on discard', async () => {
    if (typeof sessionStorage === 'undefined') {
      vi.stubGlobal('sessionStorage', createMemoryStorage());
    }
    const v = new MemVault();
    const p1 = 'Projects/EXP-0001 Keep.md';
    const p2 = 'Projects/EXP-0002 Gone.md';
    await v.write(p1, '---\nid: EXP-0001\ntitle: Keep\nkind: entry\nstatus: in-progress\n---\n');
    await v.write(p2, '---\nid: EXP-0002\ntitle: Gone\nkind: entry\nstatus: in-progress\n---\n');
    await openNotebook(v, { seed: false });

    navigate({ name: 'doc', path: p1 });
    navigate({ name: 'doc', path: p2 });
    await closeNotebook();

    // Remove p2 while notebook is closed; reopening should restore p1 and prune stale p2
    await v.remove(p2);
    await openNotebook(v, { seed: false });
    expect(getState().openTabs).toEqual([p1]);

    // Discarding clears stored tabs for this vault id
    await closeNotebook({ discard: true });
    await openNotebook(v, { seed: false });
    expect(getState().openTabs).toEqual([]);
  });
});
