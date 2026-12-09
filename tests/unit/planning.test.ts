import { afterEach, describe, expect, it } from 'vitest';
import type { FileStat, Vault, VaultEntry, WriteData } from '../../src/fs/types';
import {
  closeNotebook,
  createEntry,
  createNote,
  fillPlannedTemplate,
  flushWrite,
  openNotebook,
  patchMeta,
  repeatEntry,
  rescan,
  saveBody,
  startEntry,
  syncFileName,
} from '../../src/notebook/actions';
import { backlinksOf, isPlannedEntry, unnumberedEntryLabel } from '../../src/notebook/model';
import { getState } from '../../src/notebook/store';
import { localDate } from '../../src/lib/dates';

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

class MemNotebookVault implements Vault {
  readonly kind = 'browser' as const;
  readonly id = 'planning-test';
  readonly name = 'Planning Test';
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

async function setupVault() {
  const v = new MemNotebookVault();
  await openNotebook(v, { seed: false });
  return v;
}

afterEach(async () => {
  if (getState().vault) await closeNotebook({ discard: true });
});

describe('planned experiments lifecycle', () => {
  it('keeps planned entries unnumbered until Start and does not consume experiment IDs', async () => {
    const v = await setupVault();
    const plannedPath = await createEntry({
      status: 'planned',
      title: 'Western blot',
      date: '2026-12-20',
      end: '2026-12-21',
      time: '09:30',
      endTime: '11:00',
      open: false,
    });
    expect(plannedPath).toBe('Projects/Western blot.md');
    const plannedMeta = getState().docs[plannedPath];
    expect(plannedMeta?.id).toBe('');
    expect(plannedMeta?.status).toBe('planned');
    expect(plannedMeta?.end).toBe('2026-12-21');
    expect(plannedMeta?.time).toBe('09:30');
    expect(plannedMeta?.endTime).toBe('11:00');
    expect(isPlannedEntry(plannedMeta)).toBe(true);

    // An immediately started experiment still gets EXP-0001.
    const livePath = await createEntry({ title: 'PCR check', open: false });
    expect(livePath).toBe('Projects/EXP-0001 PCR check.md');
    expect(getState().docs[livePath]?.id).toBe('EXP-0001');
    expect(isPlannedEntry(getState().docs[livePath])).toBe(false);

    // Clicking Start assigns the next ID (EXP-0002), renames the file, and updates status.
    const startedPath = await startEntry(plannedPath, { open: false });
    expect(startedPath).toBe('Projects/EXP-0002 Western blot.md');
    expect(await v.exists(plannedPath)).toBe(false);
    expect(await v.exists(startedPath)).toBe(true);
    const startedMeta = getState().docs[startedPath];
    expect(startedMeta?.id).toBe('EXP-0002');
    expect(startedMeta?.status).toBe('in-progress');
    expect(isPlannedEntry(startedMeta)).toBe(false);
  });

  it('preserves planning notes across deferred template expansion, {{id}} fill, and pre-start fillPlannedTemplate', async () => {
    const v = await setupVault();
    await v.write(
      'Templates/Cloning.md',
      [
        '---',
        'kind: template',
        'id: cloning',
        'title: Cloning',
        'entry-title: "Cloning {{Construct}}"',
        'tags: [cloning]',
        'protocols: [P-0001]',
        '---',
        '',
        '# Cloning {{id}}',
        '',
        'Construct: {{Construct}}',
        '',
      ].join('\n'),
    );
    await rescan();

    // Case 1: Deferred template expanded at Start while preserving notes written during planning.
    const planA = await createEntry({
      status: 'planned',
      title: 'Cloning plan A',
      templatePath: 'Templates/Cloning.md',
      deferTemplate: true,
      body: 'Thaw DH5a cells',
      date: '2026-12-22',
      open: false,
    });
    expect(getState().docs[planA]?.id).toBe('');
    expect(getState().docs[planA]?.extra.deferredTemplate).toBe('cloning');
    expect(getState().docs[planA]?.protocols).toEqual(['P-0001']);
    expect(await v.readText(planA)).toContain('Thaw DH5a cells');

    const startedA = await startEntry(planA, {
      values: { Construct: 'pGFP' },
      title: 'Cloning pGFP',
      open: false,
    });
    expect(startedA).toBe('Projects/EXP-0001 Cloning pGFP.md');
    const textA = await v.readText(startedA);
    expect(textA).toContain('# Cloning EXP-0001');
    expect(textA).toContain('Construct: pGFP');
    expect(textA).toContain('## Planning notes');
    expect(textA).toContain('Thaw DH5a cells');
    expect(getState().docs[startedA]?.extra.deferredTemplate).toBeUndefined();

    // Case 2: Fill template variables early via fillPlannedTemplate without consuming an ID; Start later fills {{id}}.
    const planB = await createEntry({
      status: 'planned',
      title: 'Cloning plan B',
      templatePath: 'Templates/Cloning.md',
      deferTemplate: true,
      date: '2026-12-25',
      open: false,
    });
    const preppedB = await fillPlannedTemplate(planB, {
      values: { Construct: 'pRFP' },
      title: 'Cloning pRFP',
    });
    expect(preppedB).toBe('Projects/Cloning pRFP.md');
    expect(getState().docs[preppedB]?.id).toBe('');
    expect(getState().docs[preppedB]?.status).toBe('planned');
    const preppedText = await v.readText(preppedB);
    expect(preppedText).toContain('# Cloning {{id}}');
    expect(preppedText).toContain('Construct: pRFP');

    const startedB = await startEntry(preppedB, { open: false });
    expect(startedB).toBe('Projects/EXP-0002 Cloning pRFP.md');
    const startedTextB = await v.readText(startedB);
    expect(startedTextB).toContain('# Cloning EXP-0002');
    expect(startedTextB).toContain('Construct: pRFP');
  });

  it('migrates pre-bench attachments across unnumbered renames and upon Start', async () => {
    const v = await setupVault();
    const planned = await createEntry({
      status: 'planned',
      title: 'Gel run',
      date: '2026-12-20',
      open: false,
    });
    await v.write('Projects/attachments/Gel run/band.png', 'PNGDATA');
    await saveBody(planned, '![band](attachments/Gel%20run/band.png)\n');

    patchMeta(planned, { title: 'Gel run v2' }, 0);
    await flushWrite(planned);
    const renamed = await syncFileName(planned);
    expect(renamed).toBe('Projects/Gel run v2.md');
    expect(await v.exists('Projects/attachments/Gel run/band.png')).toBe(false);
    expect(await v.readText('Projects/attachments/Gel run v2/band.png')).toBe('PNGDATA');
    expect(await v.readText(renamed)).toContain('attachments/Gel%20run%20v2/band.png');

    const started = await startEntry(renamed, { open: false });
    expect(started).toBe('Projects/EXP-0001 Gel run v2.md');
    expect(await v.exists('Projects/attachments/Gel run v2/band.png')).toBe(false);
    expect(await v.readText('Projects/attachments/EXP-0001/band.png')).toBe('PNGDATA');
    expect(await v.readText(started)).toContain('attachments/EXP-0001/band.png');
  });

  it('keeps repeated experiments unnumbered until Start', async () => {
    await setupVault();
    const first = await createEntry({ title: 'Assay A', open: false });
    expect(getState().docs[first]?.id).toBe('EXP-0001');

    const rep = await repeatEntry(first);
    expect(rep).toBe('Projects/Assay A (repeat).md');
    expect(getState().docs[rep]?.id).toBe('');
    expect(getState().docs[rep]?.status).toBe('planned');

    const startedRep = await startEntry(rep, { open: false });
    expect(startedRep).toBe('Projects/EXP-0002 Assay A (repeat).md');
    expect(getState().docs[startedRep]?.id).toBe('EXP-0002');
    expect(getState().docs[startedRep]?.status).toBe('in-progress');
  });

  it('preserves multi-day span when started past or ahead of the planned window', async () => {
    await setupVault();
    const today = localDate();

    const overdue = await createEntry({
      status: 'planned',
      title: 'Three-day past plan',
      date: addDaysYmd(today, -10),
      end: addDaysYmd(today, -8),
      open: false,
    });
    const startedOverdue = await startEntry(overdue, { open: false });
    expect(getState().docs[startedOverdue]?.date).toBe(today);
    expect(getState().docs[startedOverdue]?.end).toBe(addDaysYmd(today, 2));

    const future = await createEntry({
      status: 'planned',
      title: 'Four-day future plan',
      date: addDaysYmd(today, 14),
      end: addDaysYmd(today, 17),
      open: false,
    });
    const startedFuture = await startEntry(future, { open: false });
    expect(getState().docs[startedFuture]?.date).toBe(today);
    expect(getState().docs[startedFuture]?.end).toBe(addDaysYmd(today, 3));
  });

  it('retargets inbound links created before Start and keeps Cancelled entries unnumbered', async () => {
    const v = await setupVault();
    await v.write('Projects/Cas9/.keep', '');
    await rescan();

    const planned = await createEntry({
      status: 'planned',
      folder: 'Projects/Cas9',
      title: 'Western blot',
      date: '2026-12-20',
      open: false,
    });
    const note = await createNote({ title: 'Lab meeting', open: false });
    await saveBody(note, 'Follow up on [Western blot](../Projects/Cas9/Western%20blot.md#steps) soon.\n');

    const started = await startEntry(planned, { open: false });
    expect(started).toBe('Projects/Cas9/EXP-0001 Western blot.md');
    const noteBody = await v.readText(note);
    expect(noteBody).toContain('[EXP-0001 Western blot](../Projects/Cas9/EXP-0001%20Western%20blot.md#steps)');
    const backlinks = backlinksOf(getState().docs[started]!, Object.values(getState().docs));
    expect(backlinks.some((d) => d.path === note)).toBe(true);

    // Cancelling an unnumbered plan changes badge label without allocating an ID.
    const cancelledPlan = await createEntry({
      status: 'planned',
      title: 'Skipped blot',
      date: '2026-12-21',
      open: false,
    });
    expect(unnumberedEntryLabel(getState().docs[cancelledPlan]!)).toBe('Planned');
    patchMeta(cancelledPlan, { status: 'cancelled' }, 0);
    await flushWrite(cancelledPlan);
    const metaAfter = getState().docs[cancelledPlan]!;
    expect(metaAfter.id).toBe('');
    expect(isPlannedEntry(metaAfter)).toBe(false);
    expect(unnumberedEntryLabel(metaAfter)).toBe('Cancelled');
  });
});
