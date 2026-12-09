import { afterEach, describe, expect, it } from 'vitest';
import type { FileStat, Vault, VaultEntry, WriteData } from '../../src/fs/types';
import {
  closeNotebook,
  findSyncCopies,
  flushWrite,
  hadVersionOrMoved,
  keepOneDuplicate,
  openNotebook,
  patchMeta,
  renumberDuplicate,
  rescan,
  syncFileName,
  trashDoc,
  trashSyncCopies,
} from '../../src/notebook/actions';
import { getState, navigate, setState } from '../../src/notebook/store';
import { historyPathFor } from '../../src/history/store';
import { fingerprint } from '../../src/sync/crypto';

class MemVault implements Vault {
  readonly kind = 'browser' as const;
  readonly id = 'sync-cleanup-test';
  readonly name = 'Sync Cleanup';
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

afterEach(async () => {
  if (getState().vault) await closeNotebook({ discard: true });
});

describe('moved/trashed detection and lossless duplicate cleanup', () => {
  it('recognizes renamed or trashed files via hadVersionOrMoved', async () => {
    const v = new MemVault();
    const oldPath = 'Projects/EXP-0001 Old name.md';
    await v.write(oldPath, '---\nid: EXP-0001\ntitle: Old name\nkind: entry\nstatus: in-progress\n---\n\nMeasured 10 uM.\n');
    await openNotebook(v, { seed: false });

    const preRenameHash = await fingerprint(new TextEncoder().encode(await v.readText(oldPath)));
    patchMeta(oldPath, { title: 'New name' }, 0);
    await flushWrite(oldPath);
    const newPath = await syncFileName(oldPath);
    expect(newPath).toBe('Projects/EXP-0001 New name.md');

    expect(await hadVersionOrMoved(oldPath, preRenameHash)).toBe(true);
    expect(await hadVersionOrMoved(oldPath, await fingerprint(new TextEncoder().encode('offline phone edit')))).toBe(false);

    const beforeTrashHash = await fingerprint(new TextEncoder().encode(await v.readText(newPath)));
    await trashDoc(newPath, { quiet: true });
    expect(await hadVersionOrMoved(newPath, beforeTrashHash)).toBe(true);
  });

  it('detects same-ID and numbered duplicates, cleans identical ones losslessly, and protects shared attachments', async () => {
    const v = new MemVault();
    const p1 = 'Projects/EXP-0001 Main.md';
    const p2 = 'Projects/EXP-0001 Main (from iPhone).md';
    const p3 = 'Projects/Plan A.md';
    const p4 = 'Projects/Plan A (2).md';
    await v.write(p1, '---\nid: EXP-0001\ntitle: Main\nkind: entry\nstatus: in-progress\n---\n\n![gel](attachments/EXP-0001/gel.png)\n');
    await v.write(p2, '---\nid: EXP-0001\ntitle: Main\nkind: entry\nstatus: in-progress\n---\n\n![gel](attachments/EXP-0001/gel.png)\n');
    await v.write('Projects/attachments/EXP-0001/gel.png', 'GEL');
    await v.write(p3, '---\ntitle: Plan A\nkind: entry\nstatus: planned\n---\n\nStep 1\n');
    await v.write(p4, '---\ntitle: Plan A\nkind: entry\nstatus: planned\n---\n\nStep 1\nExtra note\n');
    await openNotebook(v, { seed: false });

    const { older, differ } = await findSyncCopies();
    expect(older.map((c) => c.copy)).toEqual([p2]);
    expect(differ.map((c) => c.copy)).toEqual([p4]);

    // Trashing the identical copy leaves shared EXP-0001 attachments completely intact.
    const removed = await trashSyncCopies(older);
    expect(removed).toBe(1);
    expect(await v.exists(p2)).toBe(false);
    expect(await v.readText('Projects/attachments/EXP-0001/gel.png')).toBe('GEL');
    expect(getState().trash.some((t) => t.from === p2)).toBe(true);

    // keepOneDuplicate preserves discarded notes in survivor's version history and trash.
    await keepOneDuplicate(p3, p4);
    expect(await v.exists(p4)).toBe(false);
    expect(getState().trash.some((t) => t.from === p4)).toBe(true);
    const planHistory = historyPathFor(getState().docs[p3]!);
    expect(await v.exists(planHistory)).toBe(true);
    const historyText = await v.readText(planHistory);
    expect(historyText).toContain('Extra note');
  });

  it('renumbers diverging duplicate IDs with copied attachments and spares shared attachments in trashDoc', async () => {
    const v = new MemVault();
    const p1 = 'Projects/EXP-0001 Alpha.md';
    const p2 = 'Projects/EXP-0001 Beta.md';
    await v.write(p1, '---\nid: EXP-0001\ntitle: Alpha\nkind: entry\nstatus: in-progress\n---\n\nAlpha notes ![a](attachments/EXP-0001/a.png)\n');
    await v.write(p2, '---\nid: EXP-0001\ntitle: Beta\nkind: entry\nstatus: in-progress\n---\n\nBeta notes ![b](attachments/EXP-0001/b.png)\n');
    await v.write('Projects/attachments/EXP-0001/a.png', 'A');
    await v.write('Projects/attachments/EXP-0001/b.png', 'B');
    await openNotebook(v, { seed: false });

    const { differ } = await findSyncCopies();
    expect(differ).toHaveLength(1);
    const dup = differ[0];

    // Renumbering gives Beta its own EXP-0002 ID and copies attachments under EXP-0002.
    const renumbered = await renumberDuplicate(dup.copy);
    expect(renumbered).toMatch(/^Projects\/EXP-0002 /);
    expect(await v.readText('Projects/attachments/EXP-0002/b.png')).toBe('B');
    expect(await v.readText(renumbered)).toContain('attachments/EXP-0002/');
    expect(await v.readText('Projects/attachments/EXP-0001/a.png')).toBe('A');

    // If two entries still share an ID, trashDoc on one must NOT move the shared attachment folder.
    const sibling = 'Projects/EXP-0001 Sibling.md';
    await v.write(sibling, '---\nid: EXP-0001\ntitle: Sibling\nkind: entry\nstatus: in-progress\n---\n\nSibling notes\n');
    await rescan();
    await trashDoc(sibling, { quiet: true });
    expect(await v.exists(sibling)).toBe(false);
    expect(await v.readText('Projects/attachments/EXP-0001/a.png')).toBe('A');
  });

  it('redirects open route and peek panels from the discarded duplicate to the kept entry', async () => {
    const v = new MemVault();
    const keepPath = 'Projects/Plan B.md';
    const discardPath = 'Projects/Plan B (2).md';
    const otherKeep = 'Projects/Plan C.md';
    const otherDiscard = 'Projects/Plan C (2).md';
    await v.write(keepPath, '---\ntitle: Plan B\nkind: entry\nstatus: planned\n---\n\nOriginal\n');
    await v.write(discardPath, '---\ntitle: Plan B\nkind: entry\nstatus: planned\n---\n\nDuplicate copy notes\n');
    await v.write(otherKeep, '---\ntitle: Plan C\nkind: entry\nstatus: planned\n---\n\nOriginal C\n');
    await v.write(otherDiscard, '---\ntitle: Plan C\nkind: entry\nstatus: planned\n---\n\nCopy C notes\n');
    await openNotebook(v, { seed: false });

    navigate({ name: 'doc', path: discardPath });
    expect(getState().route).toEqual({ name: 'doc', path: discardPath });
    await keepOneDuplicate(keepPath, discardPath);
    expect(getState().route).toEqual({ name: 'doc', path: keepPath });

    // When another page (e.g. Connect phone) is open with the duplicate in the peek panel, peek redirects too.
    navigate({ name: 'phone' });
    setState({ peek: otherDiscard });
    await keepOneDuplicate(otherKeep, otherDiscard);
    expect(getState().route).toEqual({ name: 'phone' });
    expect(getState().peek).toBe(otherKeep);
  });
});
