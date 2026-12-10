import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { VaultError, type FileStat, type Vault, type VaultEntry, type WriteData } from '../../src/fs/types';
import { closeNotebook, createStockCollection, flushWrite, openNotebook } from '../../src/notebook/actions';
import { getState } from '../../src/notebook/store';
import { columnName, parseXlsx, readSpreadsheetFiles } from '../../src/lib/xlsx';
import { loadFreezers, useFreezers } from '../../src/stocks/freezerActions';
import { boxesPerDrawerOf, capacity, placesOf, rackOf, racksOfFreezer } from '../../src/stocks/freezers';
import { STOCK_ID_RE, parseStockTable, stockType } from '../../src/stocks/model';
import { TEMPLATE_TUBE_COLUMNS, buildFreezerExportXlsx, buildFreezerTemplateXlsx } from '../../src/stocks/freezerTemplate';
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

describe('universal Excel freezer template & lossless export round-trip', () => {
  it('generates a schema-valid 3-sheet OOXML workbook with dropdown validations and exact headers', () => {
    const bytes = buildFreezerTemplateXlsx();
    const zip = unzipSync(bytes);
    const dec = new TextDecoder();
    const orgXml = dec.decode(zip['xl/worksheets/sheet1.xml']);
    const tubesXml = dec.decode(zip['xl/worksheets/sheet2.xml']);

    // Verify ECMA-376 child element order inside both worksheets so Excel opens cleanly
    const assertOrder = (xml: string, tags: string[]) => {
      let prev = -1;
      for (const t of tags) {
        const idx = xml.indexOf(t);
        expect(idx).toBeGreaterThan(prev);
        prev = idx;
      }
    };
    assertOrder(orgXml, ['<sheetViews>', '<sheetFormatPr', '<cols>', '<sheetData>', '<autoFilter', '<mergeCells', '<dataValidations']);
    assertOrder(tubesXml, ['<sheetViews>', '<sheetFormatPr', '<cols>', '<sheetData>', '<autoFilter', '<dataValidations']);
    expect(tubesXml).toContain('Organization!$A$9:$A$500');
    expect(tubesXml).toContain('E2:E5000');
    expect(orgXml).toContain('E9:E500');

    const sheets = parseXlsx(bytes, 'Assaycraft_Freezer_Template.xlsx');
    expect(sheets.map((s) => s.name)).toEqual(['Organization', 'Tubes', 'Instructions']);
    expect(TEMPLATE_TUBE_COLUMNS).toHaveLength(14);
    expect(sheets[1].grid[0]).toEqual([...TEMPLATE_TUBE_COLUMNS]);
  });

  it('imports the starter template end-to-end into a 3D freezer, mixed box sizes, and 3 typed stock collections', async () => {
    const v = new MemVault();
    await openNotebook(v, { seed: false });

    const sheets = parseXlsx(buildFreezerTemplateXlsx(), 'Assaycraft_Freezer_Template.xlsx');
    const drafts = analyzeWorkbookSheets(sheets, undefined, getState().docs);

    const orgDraft = drafts.find((d) => d.sheetName === 'Organization')!;
    const instDraft = drafts.find((d) => d.sheetName === 'Instructions')!;
    const pEntr = drafts.find((d) => d.collectionTitle === 'E. coli pENTR')!;
    const pDest = drafts.find((d) => d.collectionTitle === 'E. coli pDEST')!;
    const agro = drafts.find((d) => d.collectionTitle === 'Agro GV3101')!;

    expect(orgDraft.mode).toBe('box-table');
    expect(instDraft.mode).toBe('skip');
    expect(pEntr.stockTypeId).toBe('glycerol');
    expect(pDest.stockTypeId).toBe('plasmid');
    expect(agro.stockTypeId).toBe('glycerol');
    // Blank Name row EE-0002 synthesizes from Promoter · Gene · Tag
    expect(pEntr.parsedStocks.rows.find((r) => r.id === 'EE-0002')?.name).toBe('pUBQ10 · BAK1 · 3xHA');

    const summary = await executeFreezerImport({ drafts, freezerSpace: '' });
    expect(summary.freezersCreated).toBe(1);
    expect(summary.boxesCreated).toBe(3);
    expect(summary.collectionsCreated).toBe(3);
    expect(summary.stocksImported).toBe(4);
    expect(summary.tubesPlaced).toBe(4);
    expect(summary.tubesSkipped).toBe(0);
    expect(summary.firstFreezerId).toBeTruthy();

    const freezers = await loadFreezers('');
    expect(freezers.freezers).toHaveLength(1);
    const fz = freezers.freezers[0];
    expect(summary.firstFreezerId).toBe(fz.id);
    expect(fz.name).toBe('−80 °C Freezer 1');
    expect(racksOfFreezer(fz)).toBe(5);
    expect(fz.shelves).toBe(5);
    expect(boxesPerDrawerOf(fz)).toBe(4);

    const entrBox = freezers.boxes.find((b) => b.name === 'E. coli pENTR Box 1')!;
    const destBox = freezers.boxes.find((b) => b.name === 'E. coli pDEST Box 1')!;
    const agroBox = freezers.boxes.find((b) => b.name === 'Agro GV3101 Box 1')!;
    expect([entrBox.rows, entrBox.cols]).toEqual([9, 9]);
    expect([destBox.rows, destBox.cols]).toEqual([10, 10]);
    expect(destBox.depth).toBe(2);
    expect(rackOf(agroBox)).toBe(2);
    expect(entrBox.slots.A1.id).toBe('EE-0001');
    expect(entrBox.slots.A2.id).toBe('EE-0002');
    expect(destBox.slots.A1.id).toBe('ED-0001');
    expect(agroBox.slots.A1.id).toBe('AG-0001');
  });

  it('matches literal Box 1 / Box 2 names 1-to-1, auto-expands J10, and round-trips through buildFreezerExportXlsx', async () => {
    const v1 = new MemVault();
    await openNotebook(v1, { seed: false });

    const bytes = buildFreezerTemplateXlsx({
      freezerName: 'Lab ULT',
      temp: '−80 °C',
      racks: 4,
      shelves: 4,
      boxesPerDrawer: 3,
      boxes: [
        { boxName: 'Box 1', rack: 1, drawer: 2, slot: 1, boxSize: '9x9' },
        { boxName: 'Box 2', rack: 3, drawer: 4, slot: 2, boxSize: '9x9' },
      ],
      tubes: [
        {
          boxName: 'Box 1',
          position: 'B3',
          id: 'PL-01',
          name: 'Control Vector',
          collection: 'Vectors',
          type: 'Plasmids',
          values: { Promoter: 'pUBQ10', Gene: 'GFP', Vector: 'pGWB505', 'Bacterial Resistance': 'Spec' },
        },
        {
          boxName: 'Box 2',
          position: 'J10',
          id: 'PL-99',
          name: 'Deep Corner',
          collection: 'Vectors',
          type: 'Plasmids',
          values: { Promoter: '35S', Gene: 'FLS2', Tag: 'GFP', Vector: 'pCAMBIA', 'Bacterial Resistance': 'Kan' },
        },
      ],
      starterExamples: false,
    });

    const drafts1 = analyzeWorkbookSheets(parseXlsx(bytes, 'custom.xlsx'), undefined, getState().docs);
    const sum1 = await executeFreezerImport({ drafts: drafts1, freezerSpace: '' });
    expect(sum1.freezersCreated).toBe(1);
    expect(sum1.boxesCreated).toBe(2);
    expect(sum1.tubesPlaced).toBe(2);
    expect(sum1.tubesSkipped).toBe(0);

    const loaded1 = await loadFreezers('');
    const box1 = loaded1.boxes.find((b) => b.name === 'Box 1')!;
    const box2 = loaded1.boxes.find((b) => b.name === 'Box 2')!;
    expect([rackOf(box1), box1.shelf, box1.depth, box1.rows, box1.cols]).toEqual([1, 2, 1, 9, 9]);
    expect([rackOf(box2), box2.shelf, box2.depth, box2.rows, box2.cols]).toEqual([3, 4, 2, 10, 10]);
    expect(box1.slots.B3.id).toBe('PL-01');
    expect(box2.slots.J10.id).toBe('PL-99');

    // Export back to Excel — gapped/non-sequential boxes keep Position (optional) at end
    const exported = await buildFreezerExportXlsx(loaded1.freezers[0], loaded1.boxes, getState().docs);
    const exportedSheets = parseXlsx(exported, 'Lab_ULT_Template.xlsx');
    expect(exportedSheets[1].grid[0]).toEqual([...TEMPLATE_TUBE_COLUMNS, 'Position (optional)']);
    await closeNotebook({ discard: true });
    useFreezers.setState({});

    const v2 = new MemVault();
    await openNotebook(v2, { seed: false });
    const drafts2 = analyzeWorkbookSheets(exportedSheets, undefined, getState().docs);
    const sum2 = await executeFreezerImport({ drafts: drafts2, freezerSpace: '' });
    expect(sum2.freezersCreated).toBe(1);
    expect(sum2.boxesCreated).toBe(2);
    expect(sum2.tubesPlaced).toBe(2);
    expect(sum2.tubesSkipped).toBe(0);

    const loaded2 = await loadFreezers('');
    const fz2 = loaded2.freezers[0];
    expect([fz2.name, racksOfFreezer(fz2), fz2.shelves, boxesPerDrawerOf(fz2)]).toEqual(['Lab ULT', 4, 4, 3]);
    const reBox1 = loaded2.boxes.find((b) => b.name === 'Box 1')!;
    const reBox2 = loaded2.boxes.find((b) => b.name === 'Box 2')!;
    expect([reBox1.rows, reBox1.cols, rackOf(reBox1), reBox1.shelf, reBox1.depth]).toEqual([9, 9, 1, 2, 1]);
    expect([reBox2.rows, reBox2.cols, rackOf(reBox2), reBox2.shelf, reBox2.depth]).toEqual([10, 10, 3, 4, 2]);
    expect(reBox1.slots.B3.id).toBe('PL-01');
    expect(reBox2.slots.J10.id).toBe('PL-99');

    const colDoc = getState().docs[sum2.collectionPaths[0]];
    expect(stockType(String(colDoc.extra.stock ?? '')).id).toBe('plasmid');
    const colTable = parseStockTable(await v2.readText(colDoc.path));
    const geneCol = colTable.columns.findIndex((c) => /^gene$/i.test(c));
    const pl99Row = colTable.rows.find((r) => r[0] === 'PL-99')!;
    expect(pl99Row[geneCol]).toBe('FLS2');
  });

  it('auto-positions tubes by box order & known box size (5x5, multi-collection 9x9, 8x12, 10x10) and omits Position (optional) when sequential', async () => {
    const v1 = new MemVault();
    await openNotebook(v1, { seed: false });

    const tubes = [
      // 7 tubes in a 5x5 box -> A1..A5, B1, B2
      ...Array.from({ length: 7 }, (_, i) => ({
        boxName: 'Rack5 Box',
        id: `RF-${String(i + 1).padStart(2, '0')}`,
        name: `FiveSample ${i + 1}`,
        collection: 'Collection A',
        type: 'Glycerol stocks',
        values: { Gene: `G5_${i + 1}` },
      })),
      // 12 tubes interleaved across 2 collections in ONE shared 9x9 box -> A1..A9, B1..B3
      ...Array.from({ length: 12 }, (_, i) => ({
        boxName: 'Shared 9x9',
        id: `SH-${String(i + 1).padStart(2, '0')}`,
        name: `SharedSample ${i + 1}`,
        collection: i % 2 === 0 ? 'Collection A' : 'Collection B',
        type: i % 2 === 0 ? 'Glycerol stocks' : 'Plasmids',
        values: { Gene: `GSH_${i + 1}` },
      })),
      // 13 tubes in an 8x12 plate box -> A1..A12, B1
      ...Array.from({ length: 13 }, (_, i) => ({
        boxName: 'Plate 8x12',
        id: `PL-${String(i + 1).padStart(2, '0')}`,
        name: `PlateSample ${i + 1}`,
        collection: 'Collection B',
        type: 'Plasmids',
        values: { Gene: `GPL_${i + 1}` },
      })),
      // 12 tubes in a 10x10 box -> A1..A10, B1, B2
      ...Array.from({ length: 12 }, (_, i) => ({
        boxName: 'Deep 10x10',
        id: `DP-${String(i + 1).padStart(2, '0')}`,
        name: `DeepSample ${i + 1}`,
        collection: 'Collection A',
        type: 'Glycerol stocks',
        values: { Gene: `GDP_${i + 1}` },
      })),
    ];

    const bytes = buildFreezerTemplateXlsx({
      freezerName: 'AutoPos ULT',
      temp: '−80 °C',
      racks: 2,
      shelves: 4,
      boxesPerDrawer: 2,
      boxes: [
        { boxName: 'Rack5 Box', rack: 1, drawer: 1, slot: 1, boxSize: '5x5' },
        { boxName: 'Shared 9x9', rack: 1, drawer: 2, slot: 1, boxSize: '9x9' },
        { boxName: 'Plate 8x12', rack: 2, drawer: 1, slot: 1, boxSize: '8x12' },
        { boxName: 'Deep 10x10', rack: 2, drawer: 2, slot: 1, boxSize: '10x10' },
      ],
      tubes,
      starterExamples: false,
    });

    const parsedSheets = parseXlsx(bytes, 'auto_pos.xlsx');
    expect(parsedSheets[1].grid[0]).toEqual([...TEMPLATE_TUBE_COLUMNS]);

    const drafts1 = analyzeWorkbookSheets(parsedSheets, undefined, getState().docs);
    const sum1 = await executeFreezerImport({ drafts: drafts1, freezerSpace: '' });
    expect(sum1.freezersCreated).toBe(1);
    expect(sum1.boxesCreated).toBe(4);
    expect(sum1.tubesPlaced).toBe(44);
    expect(sum1.tubesSkipped).toBe(0);

    const loaded1 = await loadFreezers('');
    expect(loaded1.boxes).toHaveLength(4);
    const b5 = loaded1.boxes.find((b) => b.name === 'Rack5 Box')!;
    const b9 = loaded1.boxes.find((b) => b.name === 'Shared 9x9')!;
    const b12 = loaded1.boxes.find((b) => b.name === 'Plate 8x12')!;
    const b10 = loaded1.boxes.find((b) => b.name === 'Deep 10x10')!;

    expect(b5.slots.A5.id).toBe('RF-05');
    expect(b5.slots.B1.id).toBe('RF-06');
    expect(b5.slots.B2.id).toBe('RF-07');

    // Verify interleaved sheet order across both collections inside Shared 9x9
    expect(b9.slots.A1.id).toBe('SH-01');
    expect(b9.slots.A2.id).toBe('SH-02');
    expect(b9.slots.A3.id).toBe('SH-03');
    expect(b9.slots.A9.id).toBe('SH-09');
    expect(b9.slots.B1.id).toBe('SH-10');
    expect(b9.slots.B3.id).toBe('SH-12');

    expect(b12.slots.A12.id).toBe('PL-12');
    expect(b12.slots.B1.id).toBe('PL-13');

    expect(b10.slots.A10.id).toBe('DP-10');
    expect(b10.slots.B1.id).toBe('DP-11');
    expect(b10.slots.B2.id).toBe('DP-12');

    // Purely sequential layout omits Position (optional) column on export and re-imports identically
    const exportedSeq = await buildFreezerExportXlsx(loaded1.freezers[0], loaded1.boxes, getState().docs);
    const seqSheets = parseXlsx(exportedSeq, 'AutoPos_ULT_Template.xlsx');
    expect(seqSheets[1].grid[0]).toEqual([...TEMPLATE_TUBE_COLUMNS]);

    await closeNotebook({ discard: true });
    useFreezers.setState({});

    const v2 = new MemVault();
    await openNotebook(v2, { seed: false });
    const drafts2 = analyzeWorkbookSheets(seqSheets, undefined, getState().docs);
    const sum2 = await executeFreezerImport({ drafts: drafts2, freezerSpace: '' });
    expect(sum2.boxesCreated).toBe(4);
    expect(sum2.tubesPlaced).toBe(44);
    expect(sum2.tubesSkipped).toBe(0);

    const loaded2 = await loadFreezers('');
    expect(loaded2.boxes.find((b) => b.name === 'Rack5 Box')!.slots.B1.id).toBe('RF-06');
    expect(loaded2.boxes.find((b) => b.name === 'Shared 9x9')!.slots.A2.id).toBe('SH-02');
    expect(loaded2.boxes.find((b) => b.name === 'Shared 9x9')!.slots.B3.id).toBe('SH-12');
    expect(loaded2.boxes.find((b) => b.name === 'Plate 8x12')!.slots.B1.id).toBe('PL-13');
    expect(loaded2.boxes.find((b) => b.name === 'Deep 10x10')!.slots.B2.id).toBe('DP-12');
  });
});
