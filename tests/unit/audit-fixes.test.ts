import { afterEach, describe, expect, it } from 'vitest';
import type { FileStat, Vault, VaultEntry, WriteData } from '../../src/fs/types';
import { closeNotebook, createNote, flushWrite, openNotebook, patchMeta, protocolOutline, saveBody, syncFileName } from '../../src/notebook/actions';
import { getState } from '../../src/notebook/store';
import type { DocMeta } from '../../src/notebook/model';
import { parseDate } from '../../src/lib/dates';
import { evaluateSheet } from '../../src/sheet/formula';
import { emptySheet, sortByColumn } from '../../src/sheet/model';
import { normalizeResult } from '../../src/result/model';
import { parseBibtex, parseIdentifier, parseRis } from '../../src/literature/model';
import { deepToRGBA } from '../../src/lib/tiff';
import { notebookCalendar } from '../../src/calendar/ics';
import { encodeLinkPath, splitFragment } from '../../src/lib/path';
import { flowToMarkdown } from '../../src/flow/model';
import { parseMarkdown } from '../../src/markdown/parse';
import { serializeMarkdown } from '../../src/markdown/serialize';
import { parseFreezers } from '../../src/stocks/freezers';
import { featureBounds } from '../../src/bio/types';

class MemVault implements Vault {
  readonly kind = 'browser' as const;
  readonly id = 'audit-fixes-test';
  readonly name = 'Audit Fixes';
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

describe('audit regression fixes', () => {
  it('#1: reusing a previous untitled path after rename does not overwrite the older renamed document', async () => {
    const v = new MemVault();
    await openNotebook(v, { seed: false });

    const note1 = await createNote();
    await saveBody(note1, 'First note body.\n');
    await flushWrite(note1);
    patchMeta(note1, { title: 'Lab meeting' }, 0);
    await flushWrite(note1);
    const renamed = await syncFileName(note1);
    expect(renamed).toBe('Notes/Lab meeting.md');

    const note2 = await createNote();
    expect(note2).toBe('Notes/Untitled note.md');
    await saveBody(note2, 'Second note body.\n');
    await flushWrite(note2);

    const disk1 = await v.readText(renamed);
    const disk2 = await v.readText(note2);
    expect(disk1).toContain('title: Lab meeting');
    expect(disk1).toContain('First note body.');
    expect(disk1).not.toContain('Second note body.');
    expect(disk2).toContain('Second note body.');
    expect(getState().docs[renamed]?.title).toBe('Lab meeting');
  });

  it('#12: parseDate parses YYYY-MM-DD in local calendar time and rejects impossible dates', () => {
    const d = parseDate('2026-05-10');
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2026);
    expect(d!.getMonth()).toBe(4);
    expect(d!.getDate()).toBe(10);
    expect(d!.getHours()).toBe(0);
    expect(parseDate('2026-02-31')).toBeNull();
    expect(parseDate('2026-13-01')).toBeNull();
  });

  it('#15: ROUND handles scientific notation and sortByColumn remaps formulas with transitive comparison', () => {
    expect(evaluateSheet([['=ROUND(2.5e-7, 7)', '=ROUND(1.2345e22, -21)']])).toEqual([['3e-7', '1.2e+22']]);

    const sheet = emptySheet(4, 2, ['Name', 'Val']);
    sheet.rows[1] = ['50%', '=A2'];
    sheet.rows[2] = ['1', '=A3'];
    sheet.rows[3] = ['2 uL', '=A4'];
    const sorted = sortByColumn(sheet, 0, 1, sheet.rows);
    // Numeric prefix sorting: 1 < 2 uL < 50%; verify transitivity and formula row remapping.
    const rowOf = (name: string) => sorted.rows.findIndex((r, idx) => idx > 0 && r[0] === name);
    for (const name of ['1', '2 uL', '50%']) {
      const idx = rowOf(name);
      expect(idx).toBeGreaterThan(0);
      expect(sorted.rows[idx][1]).toBe(`=A${idx + 1}`);
    }
  });

  it('#16: normalizeResult preserves explicit empty condition values', () => {
    const res = normalizeResult({
      kind: 'blot',
      unit: 'kDa',
      lanes: [{ label: 'Lane 1', conditions: { Drug: '', Control: '+' } }],
    });
    const cond = res.lanes[0].conditions!;
    expect(cond).toBeDefined();
    expect('Drug' in cond).toBe(true);
    expect(cond.Drug).toBe('');
    expect(cond.Control).toBe('+');
  });

  it('#17: parseIdentifier handles % safely and deepToRGBA guards planar mode and truncated buffers', () => {
    expect(parseIdentifier('10% SDS-PAGE')).toBeNull();
    expect(deepToRGBA({ t284: [2], t262: [1], t277: [1], data: new Uint8Array(16) } as never, 2, 2, 16)).toBeNull();
    const truncated = deepToRGBA({ t258: [16], t262: [1], t277: [1], t284: [1], t339: [1], data: new Uint8Array(4) } as never, 4, 4, 16);
    expect(truncated).toBeInstanceOf(Uint8ClampedArray);
    expect(truncated?.length).toBe(4 * 4 * 4);
  });

  it('#25: protocolOutline produces a 4-row table and Procedure heading synchronously', () => {
    const out = protocolOutline();
    expect(out).toContain('| Reagent or equipment | Amount | Supplier · cat. no. | Notes |');
    expect(out).toContain('## Procedure');
  });

  it('#29a: notebookCalendar output stays byte-identical across prose/modified edits when calendar fields match', () => {
    const base: DocMeta = {
      kind: 'entry',
      id: 'EXP-0001',
      title: 'Growth curve',
      date: '2026-05-10',
      modified: '2026-05-10T10:00:00Z',
      status: 'in-progress',
      tags: [],
      extra: {},
      path: 'Projects/EXP-0001 Growth curve.md',
      mtime: 100,
      text: 'Initial paragraph',
    };
    const edited: DocMeta = {
      ...base,
      modified: '2026-05-10T10:05:00Z',
      mtime: 200,
      text: 'Edited while typing a long paragraph in the editor',
    };
    const feedOpts = {
      name: 'Lab',
      feedId: 'feed12345678',
      statuses: [{ id: 'in-progress', name: 'In progress', color: 'blue' as const }],
      projectOf: () => '',
    };
    const a = notebookCalendar({ [base.path]: base }, feedOpts);
    const b = notebookCalendar({ [edited.path]: edited }, feedOpts);
    const moved = notebookCalendar({ [base.path]: { ...edited, date: '2026-05-11' } }, feedOpts);
    expect(a.count).toBe(1);
    expect(b.ics).toBe(a.ics);
    expect(moved.ics).not.toBe(a.ics);
  });

  it('#30: Markdown round-trips preserve # in filenames, spaces in linked flow steps, and mixed bullet/task lists', () => {
    expect(splitFragment('Notes/v1.2#3.md#aim')).toEqual(['Notes/v1.2#3.md', '#aim']);
    expect(encodeLinkPath('Notes/v1.2#3.md')).toBe('Notes/v1.2%233.md');

    const flowDoc = parseMarkdown(flowToMarkdown({ steps: [{ title: 'Assay *2X* _lacZ_', ref: 'EXP-0001', href: 'Projects/EXP-0001.md' }] }));
    const stepData = flowDoc.firstChild?.attrs?.data as { steps: { title: string }[] } | undefined;
    expect(stepData?.steps[0]?.title).toBe('Assay *2X* _lacZ_');

    const mixedMd = serializeMarkdown(parseMarkdown('- Bullet item\n- [x] Checked task\n- [ ] Open task\n'));
    expect(mixedMd).toContain('- Bullet item');
    expect(mixedMd).toContain('- [x] Checked task');
    expect(mixedMd).toContain('- [ ] Open task');
  });

  it('#31: parseFreezers preserves depth: 1, RIS strips BOM, BibTeX ignores % and nested braces, and featureBounds handles minus-strand exons', () => {
    const f = parseFreezers(
      JSON.stringify({
        version: 1,
        freezers: [{ id: 'f1', name: 'Freezer', temp: '−80 °C', shelves: 3 }],
        boxes: [{ id: 'b1', name: 'Box 1', freezer: 'f1', shelf: 1, rack: 1, depth: 1, rows: 9, cols: 9, slots: {} }],
      }),
    );
    expect(f.boxes[0]?.depth).toBe(1);

    const ris = parseRis('\uFEFFTY  - JOUR\nTI  - Test Paper\nPY  - 2026\nER  -\n');
    expect(ris[0]?.title).toBe('Test Paper');

    const bib = parseBibtex('% comment @article{ignored, title={No}}\n@article{k1, title = {Outer {Inner} Title}, year = {2026}}');
    expect(bib).toHaveLength(1);
    expect(bib[0]?.title).toBe('Outer Inner Title');
    expect(bib[0]?.year).toBe('2026');

    expect(
      featureBounds(
        [
          { start: 500, end: 600 },
          { start: 200, end: 300 },
        ],
        true,
        -1,
      ),
    ).toEqual({ start: 200, end: 600 });
  });
});
