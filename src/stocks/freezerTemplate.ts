/**
 * Generates clean, universal `.xlsx` workbook templates for freezer organization + tube inventories,
 * and exports existing freezers (together with their placed tubes & biological fields) into that
 * exact round-trippable format. Zero external dependencies (`fflate` only).
 */
import { strToU8, zipSync } from 'fflate';
import { downloadBlob } from '../lib/download';
import { columnName } from '../lib/xlsx';
import type { DocMeta } from '../notebook/model';
import { getState, toast } from '../notebook/store';
import { boxesPerDrawerOf, parsePos, posName, rackOf, racksOfFreezer, type Box, type Freezer } from './freezers';
import { parseStockTable, stockType, type StockTable } from './model';

export const TEMPLATE_BIO_COLUMNS = [
  'Promoter',
  'Gene',
  'Tag',
  'Vector',
  'Strain',
  'Bacterial Resistance',
  'Plant Resistance',
  'Source',
  'Notes',
] as const;

export const TEMPLATE_TUBE_COLUMNS = ['Box Name', 'ID', 'Name', 'Collection', 'Type', ...TEMPLATE_BIO_COLUMNS] as const;

export interface TemplateBoxRow {
  boxName: string;
  rack: number;
  drawer: number;
  slot: number;
  boxSize: string;
  notes?: string;
}

export interface TemplateTubeRow {
  boxName: string;
  position?: string;
  id: string;
  name: string;
  collection: string;
  type: string;
  values: Record<string, string>;
}

export interface FreezerTemplateSeed {
  freezerName?: string;
  temp?: string;
  racks?: number;
  shelves?: number;
  boxesPerDrawer?: number;
  boxes?: TemplateBoxRow[];
  extraBioColumns?: string[];
  tubes?: TemplateTubeRow[];
  starterExamples?: boolean;
}

interface SheetCellSpec {
  v: string | number;
  style?: number;
}

interface ValidationSpec {
  sqref: string;
  formula1: string;
}

interface SheetSpec {
  name: string;
  rows: { row: number; cells: Record<number, SheetCellSpec> }[];
  colWidths: number[];
  merges?: string[];
  autoFilter?: string;
  freezeRows?: number;
  validations?: ValidationSpec[];
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function escXml(s: string): string {
  return s
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildWorkbookXlsx(sheets: SheetSpec[]): Uint8Array {
  const shared: string[] = [];
  const sharedIdx = new Map<string, number>();
  const intern = (s: string): number => {
    const clean = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
    const hit = sharedIdx.get(clean);
    if (hit !== undefined) return hit;
    const idx = shared.length;
    shared.push(clean);
    sharedIdx.set(clean, idx);
    return idx;
  };

  const entries: Record<string, Uint8Array> = {};
  const mainNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

  const sheetOverrides = sheets
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join('');

  entries['[Content_Types].xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
      `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
      sheetOverrides +
      `</Types>`,
  );

  entries['_rels/.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
      `</Relationships>`,
  );

  entries['xl/workbook.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<workbook xmlns="${mainNs}" xmlns:r="${rNs}">` +
      `<bookViews><workbookView activeTab="0"/></bookViews>` +
      `<sheets>` +
      sheets.map((s, i) => `<sheet name="${escXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
      `</sheets>` +
      `</workbook>`,
  );

  entries['xl/_rels/workbook.xml.rels'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      sheets
        .map(
          (_, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
        )
        .join('') +
      `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      `<Relationship Id="rId${sheets.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
      `</Relationships>`,
  );

  // Styles:
  // 0 = normal, 1 = banner (white bold on blue), 2 = table header (bold dark on slate),
  // 3 = setting label (bold on light slate, bordered), 4 = setting editable value (white, bordered), 5 = muted hint
  entries['xl/styles.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<styleSheet xmlns="${mainNs}">` +
      `<fonts count="4">` +
      `<font><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>` +
      `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>` +
      `<font><b/><sz val="11"/><color rgb="FF1E293B"/><name val="Calibri"/></font>` +
      `<font><sz val="10"/><color rgb="FF64748B"/><name val="Calibri"/></font>` +
      `</fonts>` +
      `<fills count="5">` +
      `<fill><patternFill patternType="none"/></fill>` +
      `<fill><patternFill patternType="gray125"/></fill>` +
      `<fill><patternFill patternType="solid"><fgColor rgb="FF1D4ED8"/></patternFill></fill>` +
      `<fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>` +
      `<fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>` +
      `</fills>` +
      `<borders count="3">` +
      `<border><left/><right/><top/><bottom/><diagonal/></border>` +
      `<border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>` +
      `<border><left/><right/><top/><bottom style="medium"><color rgb="FF94A3B8"/></bottom><diagonal/></border>` +
      `</borders>` +
      `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
      `<cellXfs count="6">` +
      `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
      `<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>` +
      `<xf numFmtId="0" fontId="2" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>` +
      `<xf numFmtId="0" fontId="2" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>` +
      `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>` +
      `<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>` +
      `</cellXfs>` +
      `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
      `</styleSheet>`,
  );

  sheets.forEach((s, i) => {
    const freezeXml =
      s.freezeRows && s.freezeRows > 0
        ? `<sheetViews><sheetView tabSelected="${i === 0 ? 1 : 0}" workbookViewId="0"><pane ySplit="${s.freezeRows}" topLeftCell="A${s.freezeRows + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
        : `<sheetViews><sheetView tabSelected="${i === 0 ? 1 : 0}" workbookViewId="0"/></sheetViews>`;

    const colsXml = s.colWidths.length
      ? `<cols>${s.colWidths.map((w, ci) => `<col min="${ci + 1}" max="${ci + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
      : '';

    const rowsXml = s.rows
      .slice()
      .sort((a, b) => a.row - b.row)
      .map((r) => {
        const cellEntries = Object.entries(r.cells)
          .map(([ciStr, spec]) => ({ ci: Number(ciStr), spec }))
          .sort((a, b) => a.ci - b.ci);
        const cellsXml = cellEntries
          .map(({ ci, spec }) => {
            const ref = `${columnName(ci)}${r.row}`;
            const stAttr = spec.style ? ` s="${spec.style}"` : '';
            if (typeof spec.v === 'number') {
              return `<c r="${ref}"${stAttr}><v>${spec.v}</v></c>`;
            }
            const ssId = intern(String(spec.v));
            return `<c r="${ref}" t="s"${stAttr}><v>${ssId}</v></c>`;
          })
          .join('');
        return `<row r="${r.row}">${cellsXml}</row>`;
      })
      .join('');

    const autoFilterXml = s.autoFilter ? `<autoFilter ref="${s.autoFilter}"/>` : '';
    const mergesXml = s.merges?.length
      ? `<mergeCells count="${s.merges.length}">${s.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
      : '';
    const dvXml = s.validations?.length
      ? `<dataValidations count="${s.validations.length}">${s.validations
          .map(
            (dv) =>
              `<dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="0" sqref="${dv.sqref}"><formula1>${escXml(dv.formula1)}</formula1></dataValidation>`,
          )
          .join('')}</dataValidations>`
      : '';

    entries[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<worksheet xmlns="${mainNs}">` +
        freezeXml +
        `<sheetFormatPr defaultRowHeight="19"/>` +
        colsXml +
        `<sheetData>${rowsXml}</sheetData>` +
        autoFilterXml +
        mergesXml +
        dvXml +
        `</worksheet>`,
    );
  });

  entries['xl/sharedStrings.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<sst xmlns="${mainNs}" count="${shared.length}" uniqueCount="${shared.length}">` +
      shared
        .map((text) => {
          const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
          return `<si><t${preserve}>${escXml(text)}</t></si>`;
        })
        .join('') +
      `</sst>`,
  );

  return zipSync(entries);
}

/**
 * Builds the universal Assaycraft freezer & stock import `.xlsx` workbook:
 *  - `Organization`: Cabinet geometry (`Racks`, `Drawers per Rack`, `Boxes per Drawer`) + box coordinate table
 *  - `Tubes`: Biological inventory (`Box Name`, `Position`, `ID`, `Name`, `Collection`, `Type`, `Promoter`, `Gene`, …)
 *  - `Instructions`: Coordinate reference guide (auto-skipped on import)
 */
export function buildFreezerTemplateXlsx(seed: FreezerTemplateSeed = {}): Uint8Array {
  const useStarters = seed.starterExamples ?? !seed.boxes;
  const freezerName = seed.freezerName ?? '−80 °C Freezer 1';
  const temp = seed.temp ?? '−80 °C';
  const racks = Math.min(12, Math.max(1, seed.racks ?? 5));
  const shelves = Math.min(20, Math.max(1, seed.shelves ?? 5));
  const boxesPerDrawer = Math.min(12, Math.max(1, seed.boxesPerDrawer ?? 4));

  const starterBoxes: TemplateBoxRow[] = useStarters
    ? [
        { boxName: 'E. coli pENTR Box 1', rack: 1, drawer: 1, slot: 1, boxSize: '9x9', notes: 'Example row — replace with your boxes' },
        { boxName: 'E. coli pDEST Box 1', rack: 1, drawer: 1, slot: 2, boxSize: '10x10', notes: '10×10 box in slot 2 (behind Box 1)' },
        { boxName: 'Agro GV3101 Box 1', rack: 2, drawer: 1, slot: 1, boxSize: '9x9', notes: 'Rack 2, top drawer, front slot' },
      ]
    : (seed.boxes ?? []);

  const bioCols = [...TEMPLATE_BIO_COLUMNS];
  for (const extra of seed.extraBioColumns ?? []) {
    if (!bioCols.some((c) => c.toLowerCase() === extra.trim().toLowerCase())) {
      const notesIdx = bioCols.indexOf('Notes');
      if (notesIdx >= 0) bioCols.splice(notesIdx, 0, extra as (typeof bioCols)[number]);
      else bioCols.push(extra as (typeof bioCols)[number]);
    }
  }
  const starterTubes: TemplateTubeRow[] = useStarters
    ? [
        {
          boxName: 'E. coli pENTR Box 1',
          id: 'EE-0001',
          name: 'pENTR-GFP',
          collection: 'E. coli pENTR',
          type: 'Glycerol stocks',
          values: {
            Promoter: '35S',
            Gene: 'GFP',
            Tag: 'C-His',
            Vector: 'pDONR207',
            Strain: 'DH5α',
            'Bacterial Resistance': 'Gent',
            Source: 'Lab stock',
            Notes: 'Example tube — replace with your inventory',
          },
        },
        {
          boxName: 'E. coli pENTR Box 1',
          id: 'EE-0002',
          name: '',
          collection: 'E. coli pENTR',
          type: 'Glycerol stocks',
          values: {
            Promoter: 'pUBQ10',
            Gene: 'BAK1',
            Tag: '3xHA',
            Vector: 'pDONR221',
            Strain: 'DH5α',
            'Bacterial Resistance': 'Kan',
            Notes: 'Blank Name auto-builds from Promoter · Gene · Tag',
          },
        },
        {
          boxName: 'E. coli pDEST Box 1',
          id: 'ED-0001',
          name: 'pGWB505-BAK1',
          collection: 'E. coli pDEST',
          type: 'Plasmids',
          values: {
            Promoter: '35S',
            Gene: 'BAK1',
            Tag: 'C-GFP',
            Vector: 'pGWB505',
            Strain: 'DB3.1',
            'Bacterial Resistance': 'Spec',
            'Plant Resistance': 'Hyg',
          },
        },
        {
          boxName: 'Agro GV3101 Box 1',
          id: 'AG-0001',
          name: 'GV3101 pGWB505-BAK1',
          collection: 'Agro GV3101',
          type: 'Glycerol stocks',
          values: {
            Promoter: '35S',
            Gene: 'BAK1',
            Tag: 'C-GFP',
            Vector: 'pGWB505',
            Strain: 'GV3101',
            'Bacterial Resistance': 'Spec + Rif + Gent',
            'Plant Resistance': 'Hyg',
          },
        },
      ]
    : (seed.tubes ?? []);

  const includePositionCol = starterTubes.some((t) => Boolean(t.position?.trim()));
  const tubeHeaders = ['Box Name', 'ID', 'Name', 'Collection', 'Type', ...bioCols, ...(includePositionCol ? ['Position (optional)'] : [])];

  // ── Sheet 1: Organization ──
  const orgRows: SheetSpec['rows'] = [
    {
      row: 1,
      cells: {
        0: { v: 'ASSAYCRAFT FREEZER TEMPLATE — 1. FREEZER & BOX ORGANIZATION', style: 1 },
        1: { v: '', style: 1 },
        2: { v: '', style: 1 },
        3: { v: '', style: 1 },
        4: { v: '', style: 1 },
        5: { v: '', style: 1 },
      },
    },
    {
      row: 2,
      cells: {
        0: { v: 'Freezer Name', style: 3 },
        1: { v: freezerName, style: 4 },
        2: { v: 'Label shown on the 3D virtual freezer cabinet', style: 5 },
      },
    },
    {
      row: 3,
      cells: { 0: { v: 'Temperature', style: 3 }, 1: { v: temp, style: 4 }, 2: { v: '−80 °C, −20 °C, 4 °C, or Liquid nitrogen', style: 5 } },
    },
    {
      row: 4,
      cells: {
        0: { v: 'Racks (left to right)', style: 3 },
        1: { v: racks, style: 4 },
        2: { v: 'Vertical stainless-steel racks (1 = leftmost, max 12)', style: 5 },
      },
    },
    {
      row: 5,
      cells: {
        0: { v: 'Drawers per Rack (top to bottom)', style: 3 },
        1: { v: shelves, style: 4 },
        2: { v: 'Drawers/shelves per rack (1 = top, max 20)', style: 5 },
      },
    },
    {
      row: 6,
      cells: {
        0: { v: 'Boxes per Drawer (front to back)', style: 3 },
        1: { v: boxesPerDrawer, style: 4 },
        2: { v: 'Cryo-box slots deep inside each drawer (1 = front, max 12)', style: 5 },
      },
    },
    { row: 7, cells: {} },
    {
      row: 8,
      cells: {
        0: { v: 'Box Name', style: 2 },
        1: { v: 'Rack', style: 2 },
        2: { v: 'Drawer', style: 2 },
        3: { v: 'Slot', style: 2 },
        4: { v: 'Box Size', style: 2 },
        5: { v: 'Notes', style: 2 },
      },
    },
  ];
  starterBoxes.forEach((b, idx) => {
    orgRows.push({
      row: 9 + idx,
      cells: {
        0: { v: b.boxName },
        1: { v: b.rack },
        2: { v: b.drawer },
        3: { v: b.slot },
        4: { v: b.boxSize || '9x9' },
        5: { v: b.notes ?? '' },
      },
    });
  });

  // ── Sheet 2: Tubes ──
  const tubeRows: SheetSpec['rows'] = [
    {
      row: 1,
      cells: Object.fromEntries(tubeHeaders.map((h, ci) => [ci, { v: h, style: 2 }])),
    },
  ];
  starterTubes.forEach((t, idx) => {
    const cells: Record<number, SheetCellSpec> = {
      0: { v: t.boxName },
      1: { v: t.id },
      2: { v: t.name },
      3: { v: t.collection },
      4: { v: t.type },
    };
    bioCols.forEach((col, bi) => {
      const val = t.values[col] ?? '';
      if (val !== '') cells[5 + bi] = { v: val };
    });
    if (includePositionCol && t.position?.trim()) {
      cells[5 + bioCols.length] = { v: t.position.trim() };
    }
    tubeRows.push({ row: 2 + idx, cells });
  });

  // ── Sheet 3: Instructions ──
  const instLines: [string, string][] = [
    ['Assaycraft Virtual Freezer Excel Template', 'Fill one workbook per physical freezer, then drag-and-drop or Import into Stocks -> Freezers.'],
    ['', ''],
    ['Sheet 1: Organization', 'Defines the 3D cabinet layout and the exact slot of every cryo-box.'],
    ['Freezer Name (B2)', 'Exact label displayed on the 3D freezer cabinet (e.g. "P2 -80 C").'],
    ['Temperature (B3)', 'One of: -80 C, -20 C, 4 C, Liquid nitrogen.'],
    ['Racks (B4)', 'Number of vertical racks from left (1) to right (up to 12).'],
    ['Drawers per Rack (B5)', 'Number of drawers/shelves from top (1) to bottom (up to 20).'],
    ['Boxes per Drawer (B6)', 'How many cryo-boxes fit deep in one drawer (1 = frontmost, up to 12).'],
    ['Box Name (Col A, Row 9+)', 'Unique cryo-box label referenced by the "Box Name" column in the Tubes sheet.'],
    ['Rack / Drawer / Slot', '1-based coordinates inside the freezer (Rack 1 = left, Drawer 1 = top, Slot 1 = front).'],
    ['Box Size', 'Standard cryo-box dimensions: 9x9 (81 wells), 10x10 (100 wells), 8x12 (96 wells), or 5x5 (25 wells).'],
    ['', ''],
    ['Sheet 2: Tubes', 'Lists every sample/tube and its biological metadata.'],
    ['Box Name', 'Must match a Box Name from the Organization sheet (dropdown provided).'],
    [
      'Well Position (automatic)',
      'Tubes are placed automatically row-by-row (A1, A2...) matching their order in the box and the Box Size on Organization. Optional "Position (optional)" column is only needed if a box has empty gaps.',
    ],
    ['ID', 'Stock identifier like EE-0001, ED-0012, PR-0005. Numeric IDs or blank IDs are auto-formatted on import.'],
    ['Name', 'Display name of the stock. If left blank, Assaycraft combines Promoter · Gene · Tag (or Vector).'],
    [
      'Collection & Type',
      'Optional collection name (e.g. "E. coli pENTR") and kind ("Glycerol stocks", "Plasmids", "Primers", etc.) to split rows into separate stock tables automatically.',
    ],
    [
      'Biology Columns',
      'Promoter, Gene, Tag, Vector, Strain, Bacterial Resistance, Plant Resistance, Source, Notes (plus any extra columns you add!).',
    ],
  ];
  const instRows: SheetSpec['rows'] = instLines.map(([a, b], i) => ({
    row: i + 1,
    cells: {
      0: { v: a, style: i === 0 ? 1 : a ? 3 : 0 },
      1: { v: b, style: i === 0 ? 1 : a ? 4 : 0 },
    },
  }));

  const orgMaxFilterRow = Math.max(9, 8 + starterBoxes.length);
  const tubesMaxFilterRow = Math.max(2, 1 + starterTubes.length);

  return buildWorkbookXlsx([
    {
      name: 'Organization',
      rows: orgRows,
      colWidths: [32, 18, 12, 12, 14, 42],
      merges: ['A1:F1', 'C2:F2', 'C3:F3', 'C4:F4', 'C5:F5', 'C6:F6'],
      autoFilter: `A8:F${orgMaxFilterRow}`,
      freezeRows: 8,
      validations: [
        { sqref: 'B3', formula1: '"−80 °C,−20 °C,4 °C,Liquid nitrogen"' },
        { sqref: 'E9:E500', formula1: '"9x9,10x10,8x12,5x5"' },
      ],
    },
    {
      name: 'Tubes',
      rows: tubeRows,
      colWidths: [
        24,
        13,
        24,
        22,
        17,
        15,
        16,
        14,
        18,
        16,
        20,
        18,
        18,
        34,
        ...Array(Math.max(0, bioCols.length - 9)).fill(18),
        ...(includePositionCol ? [18] : []),
      ],
      autoFilter: `A1:${columnName(tubeHeaders.length - 1)}${tubesMaxFilterRow}`,
      freezeRows: 1,
      validations: [
        { sqref: 'A2:A5000', formula1: 'Organization!$A$9:$A$500' },
        { sqref: 'E2:E5000', formula1: '"Glycerol stocks,Plasmids,Primers,Seeds,Antibodies,Cell lines,Other"' },
      ],
    },
    {
      name: 'Instructions',
      rows: instRows,
      colWidths: [32, 92],
    },
  ]);
}

function mapStockColumnKey(header: string): string | null {
  const h = header.trim().toLowerCase();
  if (/^(?:id|name|location|well|pos(?:ition)?)$/.test(h)) return null;
  if (/^(?:length(?:\s*\(nt\))?|gc\s*%|tm\s*\(°c\))$/.test(h)) return null;
  if (/^promoter$/.test(h)) return 'Promoter';
  if (/^(?:gene|insert|effector|target)$/.test(h)) return 'Gene';
  if (/^tag$/.test(h)) return 'Tag';
  if (/^(?:vector|plasmid|backbone)$/.test(h)) return 'Vector';
  if (/^(?:strain|species|cell\s*line|host)$/.test(h)) return 'Strain';
  if (/^(?:bact(?:erial)?\s*(?:r|res(?:istance)?)|antibiotic|resistance)$/.test(h)) return 'Bacterial Resistance';
  if (/^plant\s*(?:r|res(?:istance)?)$/.test(h)) return 'Plant Resistance';
  if (/^(?:source|procedence|supplier|origin)$/.test(h)) return 'Source';
  if (/^(?:notes?|comments?|description)$/.test(h)) return 'Notes';
  return header.trim() || null;
}

/**
 * Exports an existing freezer cabinet, its cryo-boxes, and every accessible tube's biological
 * metadata into the clean round-trippable Excel template `.xlsx` format.
 */
export async function buildFreezerExportXlsx(freezer: Freezer, boxes: Box[], docs: Record<string, DocMeta>): Promise<Uint8Array> {
  const unitBoxes = boxes
    .filter((b) => b.freezer === freezer.id)
    .sort((a, b) => rackOf(a) - rackOf(b) || a.shelf - b.shelf || (a.depth ?? 99) - (b.depth ?? 99) || a.name.localeCompare(b.name));

  const vault = getState().vault;
  const tableCache = new Map<string, StockTable | null>();
  const getTable = async (path: string): Promise<StockTable | null> => {
    if (!path || !vault) return null;
    if (tableCache.has(path)) return tableCache.get(path)!;
    try {
      const body = await vault.readText(path);
      const doc = docs[path];
      const parsed = parseStockTable(body, stockType(String(doc?.extra.stock ?? '')).columns);
      tableCache.set(path, parsed);
      return parsed;
    } catch {
      tableCache.set(path, null);
      return null;
    }
  };

  const resolveCollectionDoc = (path: string, stockId: string): DocMeta | undefined => {
    const direct = docs[path];
    if (direct?.kind === 'stocks') return direct;
    return Object.values(docs).find((d) => d.kind === 'stocks' && d.stockItems?.some((s) => s.id === stockId));
  };

  const extraBioColumns: string[] = [];
  const bioLowerSet = new Set<string>(TEMPLATE_BIO_COLUMNS.map((c) => c.toLowerCase()));
  const tubeRows: TemplateTubeRow[] = [];
  let hasNonSequentialPositions = false;

  for (const b of unitBoxes) {
    const slotEntries = Object.entries(b.slots).sort(([posA], [posB]) => {
      const pa = parsePos(posA);
      const pb = parsePos(posB);
      if (pa && pb) return pa.row - pb.row || pa.col - pb.col;
      return posA.localeCompare(posB);
    });
    let seqIdx = 0;
    for (const [pos, slot] of slotEntries) {
      if (slot.owner) continue;
      const expectedPos = posName(Math.floor(seqIdx / b.cols), seqIdx % b.cols);
      const parsedPos = parsePos(pos);
      const parsedExpected = parsePos(expectedPos);
      if (!parsedPos || !parsedExpected || parsedPos.row !== parsedExpected.row || parsedPos.col !== parsedExpected.col) {
        hasNonSequentialPositions = true;
      }
      seqIdx++;
      const colDoc = resolveCollectionDoc(slot.path, slot.id);
      const colPath = colDoc?.path ?? slot.path;
      const table = await getTable(colPath);
      const row = table?.rows.find((r) => (r[0] ?? '').trim() === slot.id);
      const values: Record<string, string> = {};
      if (table && row) {
        table.columns.forEach((colHeader, ci) => {
          const val = (row[ci] ?? '').trim();
          if (!val) return;
          const mapped = mapStockColumnKey(colHeader);
          if (!mapped) return;
          values[mapped] = values[mapped] ? `${values[mapped]} · ${val}` : val;
          if (!bioLowerSet.has(mapped.toLowerCase()) && !extraBioColumns.some((x) => x.toLowerCase() === mapped.toLowerCase())) {
            extraBioColumns.push(mapped);
          }
        });
      }
      const fallbackName = colDoc?.stockItems?.find((s) => s.id === slot.id)?.name ?? '';
      tubeRows.push({
        boxName: b.name,
        position: pos,
        id: slot.id,
        name: (row?.[1] ?? '').trim() || fallbackName,
        collection: colDoc?.title ?? '',
        type: colDoc ? stockType(String(colDoc.extra.stock ?? '')).name : 'Other',
        values,
      });
    }
  }

  const finalTubes: TemplateTubeRow[] = hasNonSequentialPositions ? tubeRows : tubeRows.map(({ position: _position, ...rest }) => rest);

  return buildFreezerTemplateXlsx({
    freezerName: freezer.name,
    temp: freezer.temp || '−80 °C',
    racks: Math.max(racksOfFreezer(freezer), ...unitBoxes.map((b) => rackOf(b)), 1),
    shelves: Math.max(freezer.shelves, ...unitBoxes.map((b) => b.shelf), 1),
    boxesPerDrawer: Math.max(boxesPerDrawerOf(freezer), ...unitBoxes.map((b) => b.depth ?? 1), 1),
    boxes: unitBoxes.map((b) => ({
      boxName: b.name,
      rack: rackOf(b),
      drawer: b.shelf,
      slot: b.depth ?? 1,
      boxSize: `${b.rows}x${b.cols}`,
      notes: '',
    })),
    extraBioColumns,
    tubes: finalTubes,
    starterExamples: false,
  });
}

export function downloadFreezerTemplateFile(): void {
  const bytes = buildFreezerTemplateXlsx();
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  downloadBlob(new Blob([copy], { type: XLSX_MIME }), 'Assaycraft_Freezer_Template.xlsx');
  toast('Downloaded Assaycraft_Freezer_Template.xlsx.');
}

export async function exportFreezerToXlsxFile(freezer: Freezer, boxes: Box[], docs: Record<string, DocMeta>): Promise<void> {
  const bytes = await buildFreezerExportXlsx(freezer, boxes, docs);
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const safeName = (freezer.name || 'Freezer')
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
  downloadBlob(new Blob([copy], { type: XLSX_MIME }), `${safeName || 'Freezer'}_Template.xlsx`);
  toast(`Exported ${freezer.name || 'freezer'} to Excel.`);
}
