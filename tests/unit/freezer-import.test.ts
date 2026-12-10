import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { VaultError, type FileStat, type Vault, type VaultEntry, type WriteData } from '../../src/fs/types';
import { closeNotebook, createStockCollection, flushWrite, openNotebook } from '../../src/notebook/actions';
import { getState } from '../../src/notebook/store';
import { columnName, parseXlsx, readSpreadsheetFiles } from '../../src/lib/xlsx';
import { loadFreezers, useFreezers } from '../../src/stocks/freezerActions';
import { capacity, placesOf, rackOf } from '../../src/stocks/freezers';
import { STOCK_ID_RE, parseStockTable } from '../../src/stocks/model';
import {
  analyzeWorkbookSheets,
  detectSheetMode,
  executeFreezerImport,
  extractBoxWellGrids,
  extractFreezerSections,
} from '../../src/stocks/freezerImport';

class MemVault implements Vault {
  readonly kind = 'browser' as const;
  readonly id = 'freezer-import-test';
  readonly name = 'Freezer Import Test';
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
    if (!f) throw new VaultError(`Missing ${path}`, 'not-found');
    return new TextDecoder().decode(f.data);
  }
  async readBlob(path: string) {
    const f = this.files.get(path);
    if (!f) throw new VaultError(`Missing ${path}`, 'not-found');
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

interface SynthSheet {
  name: string;
  hidden?: boolean;
  cells: Record<string, string | number | { v: string | number; dateStyle?: boolean; inline?: boolean; richPhonetic?: string }>;
  merges?: string[];
}

function escXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildXlsxBytes(sheets: SynthSheet[]): Uint8Array {
  const mainNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const shared: { text: string; phonetic?: string }[] = [];
  const sharedMap = new Map<string, number>();

  const intern = (text: string, phonetic?: string): number => {
    const k = `${text}\u0000${phonetic ?? ''}`;
    const existing = sharedMap.get(k);
    if (existing !== undefined) return existing;
    const idx = shared.length;
    shared.push({ text, phonetic });
    sharedMap.set(k, idx);
    return idx;
  };

  const entries: Record<string, Uint8Array> = {};
  const relsXml = sheets
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    )
    .join('');

  const wbXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="${mainNs}" xmlns:r="${rNs}"><sheets>` +
    sheets.map((sh, i) => `<sheet name="${escXml(sh.name)}" sheetId="${i + 1}"${sh.hidden ? ' state="hidden"' : ''} r:id="rId${i + 1}"/>`).join('') +
    `</sheets></workbook>`;

  entries['[Content_Types].xml'] = strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`);
  entries['xl/workbook.xml'] = strToU8(wbXml);
  entries['xl/_rels/workbook.xml.rels'] = strToU8(
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relsXml}</Relationships>`,
  );
  entries['xl/styles.xml'] = strToU8(
    `<styleSheet xmlns="${mainNs}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
  );

  sheets.forEach((sh, i) => {
    const byRow = new Map<number, { col: number; ref: string; xml: string }[]>();
    for (const [ref, rawSpec] of Object.entries(sh.cells)) {
      const m = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
      if (!m) continue;
      let col = 0;
      for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
      col -= 1;
      const row = Number(m[2]);
      const spec = typeof rawSpec === 'object' && rawSpec !== null ? rawSpec : { v: rawSpec };
      let cellXml = '';
      if (spec.inline) {
        cellXml = `<c r="${ref.toUpperCase()}" t="inlineStr"><is><t>${escXml(String(spec.v))}</t></is></c>`;
      } else if (typeof spec.v === 'number') {
        const sAttr = spec.dateStyle ? ' s="1"' : '';
        cellXml = `<c r="${ref.toUpperCase()}"${sAttr}><v>${spec.v}</v></c>`;
      } else {
        const idx = intern(String(spec.v), spec.richPhonetic);
        cellXml = `<c r="${ref.toUpperCase()}" t="s"><v>${idx}</v></c>`;
      }
      const list = byRow.get(row) ?? [];
      list.push({ col, ref: ref.toUpperCase(), xml: cellXml });
      byRow.set(row, list);
    }

    const rowXml = [...byRow.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(
        ([r, cells]) =>
          `<row r="${r}">${cells
            .sort((a, b) => a.col - b.col)
            .map((c) => c.xml)
            .join('')}</row>`,
      )
      .join('');
    const mergeXml = sh.merges?.length
      ? `<mergeCells count="${sh.merges.length}">${sh.merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
      : '';
    entries[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${mainNs}"><sheetData>${rowXml}</sheetData>${mergeXml}</worksheet>`,
    );
  });

  entries['xl/sharedStrings.xml'] = strToU8(
    `<sst xmlns="${mainNs}" count="${shared.length}" uniqueCount="${shared.length}">` +
      shared
        .map((s) =>
          s.phonetic
            ? `<si><r><t>${escXml(s.text)}</t></r><rPh sb="0" eb="1"><t>${escXml(s.phonetic)}</t></rPh></si>`
            : `<si><t>${escXml(s.text)}</t></si>`,
        )
        .join('') +
      `</sst>`,
  );

  return zipSync(entries);
}

function makeFile(name: string, bytes: Uint8Array | string): File {
  const data = typeof bytes === 'string' ? strToU8(bytes) : bytes;
  const copy = new Uint8Array(data.length);
  copy.set(data);
  return {
    name,
    async arrayBuffer() {
      return copy.buffer;
    },
  } as unknown as File;
}

afterEach(async () => {
  if (getState().vault) await closeNotebook({ discard: true });
  useFreezers.setState({});
});

describe('OOXML & delimited reader (parseXlsx / readSpreadsheetFiles)', () => {
  it('reads shared strings without phonetic guides, inlineStr, serial dates, bottom merges, and hides hidden sheets', async () => {
    const bytes = buildXlsxBytes([
      { name: 'Hidden', hidden: true, cells: { A1: 'secret' } },
      {
        name: 'Inventory',
        cells: {
          A1: { v: 'Sample', richPhonetic: 'ignored-kana' },
          B1: { v: 'InlineBox', inline: true },
          C1: { v: 46325, dateStyle: true },
          A4: 'RACK 0',
        },
        merges: ['A4:A8'],
      },
    ]);

    const allSheets = parseXlsx(bytes, 'test.xlsx');
    expect(allSheets.map((s) => ({ name: s.name, hidden: !!s.hidden }))).toEqual([
      { name: 'Hidden', hidden: true },
      { name: 'Inventory', hidden: false },
    ]);
    // Bottom-edge vertical merge A4:A8 expands row count to 8 instead of truncating at row 4
    expect(allSheets[1].grid.length).toBe(8);
    expect(allSheets[1].grid[0]).toEqual(['Sample', 'InlineBox', '2026-10-30']);
    expect(allSheets[1].merges).toEqual([{ r1: 3, c1: 0, r2: 7, c2: 0 }]);

    const visibleOnly = await readSpreadsheetFiles([
      makeFile('test.xlsx', bytes),
      makeFile('plate.csv', 'ID,Name\nPR-1,Fwd primer\n'),
      makeFile('stocks.tsv', 'ID\tName\nGS-1\tDH5a\n'),
    ]);
    expect(visibleOnly.map((s) => `${s.fileName}:${s.name}`)).toEqual(['test.xlsx:Inventory', 'plate.csv:plate', 'stocks.tsv:stocks']);
    expect(visibleOnly[1].grid).toEqual([
      ['ID', 'Name'],
      ['PR-1', 'Fwd primer'],
    ]);
    expect(visibleOnly[2].grid).toEqual([
      ['ID', 'Name'],
      ['GS-1', 'DH5a'],
    ]);
  });
});

describe('freezer-map extraction (Side-View & Front-View)', () => {
  it('extracts dual side-by-side tracks, stacked shelf compartments, Back/Front order, and skips stray single lowercase cells', () => {
    const bytes = buildXlsxBytes([
      {
        name: 'INSTRUCTIONS',
        cells: {
          A1: 'How to update the -80 freezer inventory before adding boxes',
          A2: 'Write the name of every box in the exact position inside the rack diagram',
          A3: 'Do not remove any existing labels without checking with the lab manager first',
        },
      },
      {
        name: 'ORGANIZATION -80',
        cells: {
          D2: 'TOP SHELF',
          C3: 'Left',
          I3: 'Right',
          C4: 'RACK 0',
          D4: 'Seeds 1',
          F4: 'Seeds Back',
          H4: 'Back',
          C9: 'RACK 1',
          D9: 'E. coli pDEST Box 2',
          E9: 'w', // stray single-letter typo
          H9: 'Back',
          // Second stacked shelf section underneath (rack restarts at RACK 0)
          D15: 'SECOND SHELF',
          C16: 'RACK 0',
          D16: 'Primers 1',
          H16: 'Back',
          // Right-hand side-by-side track at col K (index 10)
          J4: 'Front',
          K4: 'RACK 0',
          L4: 'Agro Box 1',
          P4: 'Back',
        },
        merges: ['D2:G2', 'C4:C8', 'C9:C13', 'D15:G15', 'C16:C20', 'K4:K8'],
      },
      {
        name: 'Sheet1',
        cells: {
          B2: 'RACK 1',
          C2: 'RACK 2',
          D2: 'RACK 3',
          E2: 'RACK 4',
          F2: 'RACK 5',
          A3: 'DRAWER 1',
          B3: 'Yeast 1',
          E3: 'GreenGate',
          A4: 'DRAWER 2',
          C4: 'Pto 1',
        },
      },
    ]);

    const sheets = parseXlsx(bytes, '-80_distribution.xlsx');
    expect(detectSheetMode(sheets[0])).toBe('skip');
    expect(detectSheetMode(sheets[1])).toBe('freezer-map');
    expect(detectSheetMode(sheets[2])).toBe('freezer-map');

    const orgSecs = extractFreezerSections(sheets[1]);
    expect(orgSecs.length).toBeGreaterThanOrEqual(2);
    const allBoxNames = orgSecs.flatMap((s) => s.boxes.map((b) => b.name));
    expect(allBoxNames).toContain('Seeds 1');
    expect(allBoxNames).toContain('Seeds Back');
    expect(allBoxNames).toContain('E. coli pDEST Box 2');
    expect(allBoxNames).toContain('Primers 1');
    expect(allBoxNames).toContain('Agro Box 1');
    expect(allBoxNames).not.toContain('w');

    const pDest = orgSecs.flatMap((s) => s.boxes).find((b) => b.name === 'E. coli pDEST Box 2')!;
    expect(pDest.rack).toBe(2); // RACK 0 -> 1, RACK 1 -> 2
    expect(pDest.shelf).toBe(1);
    expect(pDest.depth).toBe(1); // Col D is closest to track / Front

    const frontSecs = extractFreezerSections(sheets[2]);
    expect(frontSecs).toHaveLength(1);
    expect(frontSecs[0].racks).toBe(5);
    expect(frontSecs[0].shelves).toBe(2);
    expect(frontSecs[0].boxes.map((b) => `${b.name}@R${b.rack}D${b.shelf}`)).toEqual(['Yeast 1@R1D1', 'Pto 1@R2D2', 'GreenGate@R4D1']);
  });
});

describe('box-grid, box-table, and stock-table parsing + fuzzy execution', () => {
  it('parses a 2D A..I x 1..9 box-grid and links existing stock IDs without duplicating rows', async () => {
    const v = new MemVault();
    await openNotebook(v, { seed: false });
    const colPath = await createStockCollection({ type: 'plasmid', title: 'Lab Plasmids', prefix: 'PL-', open: false });
    await flushWrite(colPath);
    // Add PL-1 to existing collection
    const body = await v.readText(colPath);
    const t = parseStockTable(body);
    t.rows.push(['PL-1', 'Existing Binary Vector', '', '', '', '', '']);
    const { saveStockTable } = await import('../../src/notebook/actions');
    await saveStockTable(colPath, t);
    await flushWrite(colPath);

    const gridBytes = buildXlsxBytes([
      {
        name: 'CryoGrid',
        cells: {
          A1: 'Shared Plasmid Box A',
          ...Object.fromEntries(Array.from({ length: 9 }, (_, c) => [`${columnName(c + 1)}2`, c + 1])),
          A3: 'A',
          B3: 'PL-1', // Already exists in Lab Plasmids
          C3: 'PL-2 pGFP', // New stock ID + name
          A4: 'B',
          D4: 'ø',
          E4: 'pCas9-Sp', // Free-text sample
          A5: 'C',
          A6: 'D',
          A7: 'E',
        },
      },
    ]);

    const sheets = parseXlsx(gridBytes, 'boxgrid.xlsx');
    expect(detectSheetMode(sheets[0])).toBe('box-grid');
    const extracted = extractBoxWellGrids(sheets[0]);
    expect(extracted.boxes[0].wells.map((w) => `${w.pos}:${w.cell}`)).toEqual(['A1:PL-1', 'A2:PL-2 pGFP', 'B4:pCas9-Sp']);

    const drafts = analyzeWorkbookSheets(sheets, undefined, getState().docs);
    expect(drafts[0].parsedStocks.rows).toHaveLength(3);
    expect(drafts[0].parsedStocks.rows[0].existingStockPath).toBe(colPath);
    expect(drafts[0].parsedStocks.rows[1].id).toBe('PL-2');

    const summary = await executeFreezerImport({ drafts, freezerSpace: '' });
    expect(summary.stocksImported).toBe(2); // PL-1 was linked, not recreated
    expect(summary.tubesPlaced).toBe(3);

    const loaded = await loadFreezers('');
    expect(loaded.boxes).toHaveLength(1);
    expect(loaded.boxes[0].slots.A1).toEqual({ path: colPath, id: 'PL-1' });
    expect(loaded.boxes[0].slots.A2.id).toBe('PL-2');
    expect(loaded.boxes[0].slots.B4.id).toMatch(STOCK_ID_RE);

    // Existing Lab Plasmids collection gained its Location without a duplicate PL-1 row
    const colText = await v.readText(colPath);
    const reParsed = parseStockTable(colText);
    expect(reParsed.rows.filter((r) => r[0] === 'PL-1')).toHaveLength(1);
    expect(reParsed.rows[0][reParsed.columns.indexOf('Location')]).toBe('Shared Plasmid Box A · A1');
  });

  it('handles box-table manifests and messy stock sheets (forward-fill, ID normalization, duplicates, placeholders, trailing notes, >81/100 split, and fuzzy matching)', async () => {
    const v = new MemVault();
    await openNotebook(v, { seed: false });

    const manifestBytes = buildXlsxBytes([
      {
        name: 'BoxManifest',
        cells: {
          A1: 'Freezer',
          B1: 'Rack',
          C1: 'Drawer',
          D1: 'Slot',
          E1: 'Box',
          A2: '-80 Tower',
          B2: 2,
          C2: 1,
          D2: 1,
          E2: 'E. coli pDEST Box 2',
          A3: '-80 Tower',
          B3: 2,
          C3: 1,
          D3: 2,
          E3: 'Pto Large Box',
        },
      },
    ]);

    // Build 105 rows in Pto Large Box to test auto 10x10 / >100 split + 85-tube 10x10 box + ID/placeholder quirks
    const stockCells: SynthSheet['cells'] = {
      A1: 'Legend',
      A2: 'xxx',
      B2: 'Do not use',
    };
    const pDestCells: SynthSheet['cells'] = {
      A1: 'BOX',
      B1: 'ID',
      C1: 'Name',
      D1: 'Vector',
      E1: 'Resistance',
      // Row 2..3: merged BOX 2 with ID quirks, placeholder 'ø', unheadered trailing note in F
      A2: 'E.coli pDEST Box 2',
      B2: 'ED173',
      C2: 'ø',
      D2: 'pGWB505',
      E2: 'Spec',
      F2: 'Sequenced OK',
      B3: 'ED-173', // Duplicate of ED173 above!
      C3: 'No',
      D3: 'pGWB602',
      // Row 4: ID-only row inside unmerged carry-forward box so well position never shifts
      B4: 'ED-189',
      // Row 5: Unmerged switch to Box 3 with numeric ID
      A5: 'Box 3',
      B5: '1',
      C5: 'pEARLYGATE101',
    };

    const yCells: SynthSheet['cells'] = {
      A1: 'ID',
      B1: 'Plasmid',
      C1: 'Box',
    };
    for (let i = 1; i <= 105; i++) {
      const r = i + 1;
      yCells[`A${r}`] = `Y${i}`; // Non-hyphenated Y1..Y105
      yCells[`B${r}`] = `Yeast strain ${i}`;
      yCells[`C${r}`] = 'Pto Large Box';
    }

    const stockBytes = buildXlsxBytes([
      { name: 'Legend', cells: stockCells },
      { name: 'E.coli pDEST', cells: pDestCells, merges: ['A2:A4'] },
      { name: 'Yeast', cells: yCells },
    ]);

    const allSheets = [...parseXlsx(manifestBytes, 'manifest.xlsx'), ...parseXlsx(stockBytes, 'stocks.xlsx')];
    expect(detectSheetMode(allSheets[0])).toBe('box-table');
    expect(detectSheetMode(allSheets[1])).toBe('skip');
    expect(detectSheetMode(allSheets[2])).toBe('stock-table');
    expect(detectSheetMode(allSheets[3])).toBe('stock-table');

    const drafts = analyzeWorkbookSheets(allSheets, undefined, getState().docs);
    const pDestDraft = drafts[2];
    expect(pDestDraft.parsedStocks.rows).toHaveLength(4);
    expect(pDestDraft.parsedStocks.rows[0].id).toBe('ED-173');
    expect(pDestDraft.parsedStocks.rows[0].name).toBe('pGWB505'); // Skipped 'ø' placeholder
    expect(pDestDraft.parsedStocks.rows[0].values.at(-1)).toContain('Sequenced OK'); // Trailing note kept
    expect(pDestDraft.parsedStocks.rows[1].id).toMatch(STOCK_ID_RE);
    expect(pDestDraft.parsedStocks.rows[1].id).not.toBe('ED-173');
    expect(pDestDraft.parsedStocks.rows[1].values.at(-1)).toContain('Duplicate ID');
    expect(pDestDraft.parsedStocks.rows[2].id).toBe('ED-189'); // Empty-name ID row preserved
    expect(pDestDraft.parsedStocks.rows[3].id).toMatch(/^[A-Z]{1,6}-\d+$/); // Numeric ID '1' padded with prefix

    // Fuzzy matcher links 'E.coli pDEST Box 2' to BoxManifest's planned 'E. coli pDEST Box 2'
    const pDestBox2Key = pDestDraft.parsedStocks.groups[0].key;
    const pDestBox2Assign = pDestDraft.boxAssignments[pDestBox2Key];
    expect(pDestBox2Assign?.target).toMatch(/^planned:/);

    // Yeast has 105 tubes in Pto Large Box -> split into 100-tube 10x10 box + 5-tube part 2
    const yeastDraft = drafts[3];
    expect(yeastDraft.parsedStocks.rows.every((r) => STOCK_ID_RE.test(r.id))).toBe(true);
    expect(yeastDraft.parsedStocks.groups).toHaveLength(2);
    expect(yeastDraft.parsedStocks.groups[0].rows).toHaveLength(100);
    expect(yeastDraft.parsedStocks.groups[0].recommendedSize).toEqual({ rows: 10, cols: 10 });
    expect(yeastDraft.parsedStocks.groups[1].label).toContain('(2)');

    // Execute all sheets together
    const summary = await executeFreezerImport({ drafts, freezerSpace: '' });
    expect(summary.freezersCreated).toBe(1);
    expect(summary.collectionsCreated).toBe(2);
    expect(summary.stocksImported).toBe(109);
    expect(summary.tubesPlaced).toBe(109);

    const freezers = await loadFreezers('');
    const pDestBox = freezers.boxes.find((b) => b.name === 'E. coli pDEST Box 2')!;
    expect(pDestBox).toBeTruthy();
    expect(rackOf(pDestBox)).toBe(2);
    expect(pDestBox.slots.A1.id).toBe('ED-173');
    expect(pDestBox.slots.A3.id).toBe('ED-189'); // Physical well A3 preserved after A2!
    const largeBox = freezers.boxes.find((b) => b.name === 'Pto Large Box')!;
    expect(capacity(largeBox)).toBe(100);
    expect(Object.keys(largeBox.slots)).toHaveLength(100);
  });

  it('supports combineSections mode merging shelf compartments into consecutive drawers of one freezer', async () => {
    const v = new MemVault();
    await openNotebook(v, { seed: false });
    const bytes = buildXlsxBytes([
      {
        name: 'P2 -80',
        cells: {
          D2: 'TOP SHELF',
          C3: 'RACK 0',
          D3: 'Top Box',
          H3: 'Back',
          D10: 'SECOND SHELF',
          C11: 'RACK 0',
          D11: 'Second Box',
          H11: 'Back',
        },
        merges: ['D2:G2', 'C3:C5', 'D10:G10', 'C11:C13'],
      },
    ]);
    const drafts = analyzeWorkbookSheets(parseXlsx(bytes, 'p2.xlsx'), undefined, getState().docs);
    expect(drafts[0].sections).toHaveLength(2);
    drafts[0].combineSections = true;
    drafts[0].combinedFreezerName = 'P2 −80 °C';

    const summary = await executeFreezerImport({ drafts, freezerSpace: '' });
    expect(summary.freezersCreated).toBe(1);
    const freezers = await loadFreezers('');
    expect(freezers.freezers).toHaveLength(1);
    expect(freezers.freezers[0].name).toBe('P2 −80 °C');
    expect(freezers.freezers[0].shelves).toBe(6); // 3 drawers top + 3 drawers second
    const topBox = freezers.boxes.find((b) => b.name === 'Top Box')!;
    const secondBox = freezers.boxes.find((b) => b.name === 'Second Box')!;
    expect(topBox.shelf).toBe(1);
    expect(secondBox.shelf).toBe(4);
    expect(placesOf(freezers, 'NONE')).toEqual([]);
  });
});
