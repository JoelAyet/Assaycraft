/**
 * Reads the cells of an Excel workbook (.xlsx, .xlsm) for a preview: sheet names, and each
 * sheet's values as text, the way Excel shows them (dates as dates, percentages as %, formulas
 * by their last result). Formatting, charts and pictures are left out.
 *
 * Also provides merged-range-aware workbook & CSV/TSV extraction (`parseXlsx`,
 * `readSpreadsheetFiles`) for importing freezers and stock inventories.
 */
import { strFromU8, unzipSync } from 'fflate';
import { parseDelimited, sniffDelimiter } from '../sheet/tsv';
import { stem } from './path';

export interface XlsxSheet {
  name: string;
  /** Cell text, row by row, without trailing empty rows and columns. */
  rows: string[][];
  /** Which cells hold numbers (to align them right). */
  numeric: boolean[][];
  /** More rows or columns than were read. */
  truncated: boolean;
  /** Too big to read in the browser. */
  tooLarge?: boolean;
}

export interface XlsxBook {
  sheets: { name: string }[];
  read(index: number): XlsxSheet;
}

export interface MergeRange {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

export interface WorkbookSheet {
  name: string;
  fileName: string;
  hidden?: boolean;
  grid: string[][];
  merges: MergeRange[];
}

export const XLSX_MAX_ROWS = 5000;
export const XLSX_MAX_COLS = 200;
const MAX_XML_BYTES = 40 * 1024 * 1024;

export function isXlsxName(name: string): boolean {
  return /\.(xlsx|xlsm)$/i.test(name);
}

function xml(text: string): Document {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('The workbook is damaged');
  return doc;
}

/** Elements by local name, whatever prefix the file gives them (x:sheet, sheet). */
const all = (root: Document | Element, name: string) => Array.from(root.getElementsByTagNameNS('*', name));

function attr(el: Element, name: string): string | null {
  for (const a of Array.from(el.attributes)) if (a.localName === name) return a.value;
  return null;
}

/** Text of an <si> or <is>: its runs, without the phonetic guides (<rPh>) Japanese files carry. */
function richText(el: Element): string {
  let out = '';
  for (const t of all(el, 't')) {
    let p = t.parentElement;
    let phonetic = false;
    while (p && p !== el) {
      if (p.localName === 'rPh' || p.localName === 'phoneticPr') phonetic = true;
      p = p.parentElement;
    }
    if (!phonetic) out += t.textContent ?? '';
  }
  return out;
}

/** "BC12" → [11, 54] (row, column, from 0). */
export function cellIndex(ref: string): [number, number] | null {
  const m = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(ref);
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return [Number(m[2]) - 1, col - 1];
}

/** Excel's column letters: 0 → A, 26 → AA. */
export function columnName(index: number): string {
  let s = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const BUILTIN_DATE = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58]);
const BUILTIN_TIME = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47, 55, 56]);
const BUILTIN_PERCENT = new Set([9, 10]);

type Kind = 'date' | 'time' | 'datetime' | 'percent' | null;

/** What a number format shows: a date, a time, both, a percentage, or a plain number. */
export function formatKind(id: number, code: string | undefined): Kind {
  if (BUILTIN_DATE.has(id)) return id === 22 ? 'datetime' : 'date';
  if (BUILTIN_TIME.has(id)) return 'time';
  if (BUILTIN_PERCENT.has(id)) return 'percent';
  if (!code) return null;
  // Quoted text, escaped characters and [colors] / [conditions] are not part of the pattern.
  const bare = code
    .split(';')[0]
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '')
    .replace(/\[(?!h\]|hh\]|m\]|mm\]|s\]|ss\])[^\]]*\]/gi, '');
  if (/%/.test(bare)) return 'percent';
  const date = /[dy]/i.test(bare) || /(^|[^h:])m{3,}/i.test(bare);
  const time = /[hs]/i.test(bare) || /am\/pm/i.test(bare);
  if (date && time) return 'datetime';
  if (date) return 'date';
  if (time) return 'time';
  // "m" or "mm" alone (no hours or seconds nearby) is a month.
  if (/m/i.test(bare)) return 'date';
  return null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** A serial date (days since 1900, or 1904 on old Macs) as Excel would show it, in ISO order. */
export function serialToText(serial: number, kind: 'date' | 'time' | 'datetime', date1904 = false): string {
  let days = serial;
  // Excel counts 29 February 1900, which did not exist.
  if (!date1904 && days < 60) days += 1;
  const ms = Math.round(((date1904 ? days + 1462 : days) - 25569) * 86400000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const ymd = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  const sec = d.getUTCSeconds() ? `:${pad(d.getUTCSeconds())}` : '';
  if (kind === 'time') return hm + sec;
  if (kind === 'datetime' && serial % 1 !== 0) return `${ymd} ${hm}${sec}`;
  return ymd;
}

/** A number without floating-point noise (0.1 + 0.2 shows as 0.3). */
function plainNumber(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  return String(Number(n.toPrecision(12)));
}

export function openXlsx(data: Uint8Array): XlsxBook {
  const tooLarge = new Set<string>();
  const files = unzipSync(data, {
    filter: (f) => {
      if (!/\.(xml|rels)$/i.test(f.name) || /^xl\/(media|drawings|charts|printerSettings)\//i.test(f.name)) return false;
      if (f.originalSize > MAX_XML_BYTES) {
        tooLarge.add(f.name);
        return false;
      }
      return true;
    },
  });
  const text = (path: string) => (files[path] ? strFromU8(files[path]) : null);
  const workbookXml = text('xl/workbook.xml');
  if (!workbookXml) throw new Error('This is not an Excel workbook');
  const workbook = xml(workbookXml);
  const date1904 = all(workbook, 'workbookPr').some((el) => /^(1|true)$/i.test(attr(el, 'date1904') ?? ''));

  const targets = new Map<string, string>();
  const relsXml = text('xl/_rels/workbook.xml.rels');
  if (relsXml) {
    for (const rel of all(xml(relsXml), 'Relationship')) {
      const target = attr(rel, 'Target') ?? '';
      const id = attr(rel, 'Id');
      if (id) targets.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target}`.replace(/\/\.\//g, '/'));
    }
  }
  const sheets = all(workbook, 'sheet').map((el, i) => {
    const rid = attr(el, 'id');
    return { name: attr(el, 'name') ?? `Sheet ${i + 1}`, path: (rid && targets.get(rid)) || `xl/worksheets/sheet${i + 1}.xml` };
  });

  const ssXml = text('xl/sharedStrings.xml');
  const shared = ssXml ? all(xml(ssXml), 'si').map(richText) : [];

  // Number formats of each cell style.
  const kinds: Kind[] = [];
  const stylesXml = text('xl/styles.xml');
  if (stylesXml) {
    const styles = xml(stylesXml);
    const codes = new Map<number, string>();
    for (const f of all(styles, 'numFmt')) codes.set(Number(attr(f, 'numFmtId')), attr(f, 'formatCode') ?? '');
    const cellXfs = all(styles, 'cellXfs')[0];
    if (cellXfs) {
      for (const xf of Array.from(cellXfs.children).filter((c) => c.localName === 'xf')) {
        const id = Number(attr(xf, 'numFmtId') ?? 0);
        kinds.push(formatKind(id, codes.get(id)));
      }
    }
  }

  const read = (index: number): XlsxSheet => {
    const info = sheets[index];
    if (!info) throw new Error('No such sheet');
    if (tooLarge.has(info.path)) return { name: info.name, rows: [], numeric: [], truncated: true, tooLarge: true };
    const sheetXml = text(info.path);
    if (sheetXml == null) return { name: info.name, rows: [], numeric: [], truncated: false };
    const doc = xml(sheetXml);
    const rows: string[][] = [];
    const numeric: boolean[][] = [];
    let truncated = false;
    let nextRow = 0;
    for (const rowEl of all(doc, 'row')) {
      const r = Number(attr(rowEl, 'r') ?? nextRow + 1) - 1;
      nextRow = r + 1;
      if (r >= XLSX_MAX_ROWS) {
        truncated = true;
        break;
      }
      let nextCol = 0;
      for (const c of Array.from(rowEl.children).filter((e) => e.localName === 'c')) {
        const at = cellIndex(attr(c, 'r') ?? '');
        const col = at ? at[1] : nextCol;
        nextCol = col + 1;
        if (col >= XLSX_MAX_COLS) {
          truncated = true;
          continue;
        }
        const type = attr(c, 't') ?? 'n';
        const v = Array.from(c.children).find((e) => e.localName === 'v')?.textContent ?? null;
        const f = Array.from(c.children).find((e) => e.localName === 'f')?.textContent ?? null;
        let shown = '';
        let isNum = false;
        if (type === 's') shown = v != null ? (shared[Number(v)] ?? '') : '';
        else if (type === 'inlineStr') {
          const is = Array.from(c.children).find((e) => e.localName === 'is');
          shown = is ? richText(is) : '';
        } else if (type === 'b') shown = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : (v ?? '');
        else if (type === 'str' || type === 'e' || type === 'd') shown = v ?? '';
        else if (v != null && v !== '') {
          const n = Number(v);
          const kind = kinds[Number(attr(c, 's') ?? 0)] ?? null;
          if (Number.isNaN(n)) shown = v;
          else if (kind === 'percent') shown = `${plainNumber(n * 100)}%`;
          else if (kind) shown = serialToText(n, kind, date1904);
          else shown = plainNumber(n);
          isNum = !Number.isNaN(n);
        }
        if (!shown && f) shown = `=${f}`;
        if (!shown) continue;
        while (rows.length <= r) {
          rows.push([]);
          numeric.push([]);
        }
        rows[r][col] = shown;
        numeric[r][col] = isNum;
      }
    }
    const width = rows.reduce((w, row) => Math.max(w, row.length), 0);
    return {
      name: info.name,
      rows: rows.map((row) => Array.from({ length: width }, (_, i) => row[i] ?? '')),
      numeric: numeric.map((row) => Array.from({ length: width }, (_, i) => !!row[i])),
      truncated,
    };
  };

  return { sheets: sheets.map((s) => ({ name: s.name })), read };
}

const cleanCell = (s: string): string =>
  s
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .trim();

function parseOptionalXml(xmlText: string): Document | null {
  if (!xmlText) return null;
  const cleaned = xmlText.replace(/^\uFEFF/, '');
  const doc = new DOMParser().parseFromString(cleaned, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return null;
  return doc;
}

function childrenByLocal(parent: Element | Document, name: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    const ch = parent.children[i];
    if (ch.localName === name) out.push(ch);
  }
  return out;
}

function resolveWorkbookTarget(target: string): string {
  let clean = target.replace(/\\/g, '/').trim();
  if (clean.startsWith('/')) clean = clean.slice(1);
  else if (!clean.startsWith('xl/')) clean = `xl/${clean.replace(/^\.\//, '')}`;
  const parts: string[] = [];
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/').toLowerCase();
}

/**
 * Parses all sheets of an `.xlsx` / `.xlsm` workbook as normalized grids plus merged cell ranges,
 * expanding sheet bounds when a populated bottom/edge cell spans further via `<mergeCell>`.
 */
export function parseXlsx(bytes: Uint8Array, fileName = 'workbook.xlsx'): WorkbookSheet[] {
  const entries = unzipSync(bytes, {
    filter: (f) => {
      if (!/\.(xml|rels)$/i.test(f.name) || /^xl\/(media|drawings|charts|printerSettings)\//i.test(f.name)) return false;
      return f.originalSize <= MAX_XML_BYTES;
    },
  });
  const files = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(entries)) {
    files.set(k.replace(/^\/+/, '').replace(/\\/g, '/').toLowerCase(), v);
  }
  const readEntry = (path: string): string => {
    const u8 = files.get(path.toLowerCase());
    return u8 ? strFromU8(u8) : '';
  };

  const wbDoc = parseOptionalXml(readEntry('xl/workbook.xml'));
  if (!wbDoc) throw new Error(`${fileName} does not contain a readable Excel workbook.`);

  const date1904 = all(wbDoc, 'workbookPr').some((el) => /^(1|true)$/i.test(attr(el, 'date1904') ?? ''));

  const rels = new Map<string, string>();
  const relsDoc = parseOptionalXml(readEntry('xl/_rels/workbook.xml.rels'));
  if (relsDoc) {
    for (const rel of all(relsDoc, 'Relationship')) {
      const id = attr(rel, 'Id');
      const target = attr(rel, 'Target');
      if (id && target) rels.set(id, resolveWorkbookTarget(target));
    }
  }

  const ssDoc = parseOptionalXml(readEntry('xl/sharedStrings.xml'));
  const sharedStrings = ssDoc ? all(ssDoc, 'si').map((si) => cleanCell(richText(si))) : [];

  const kinds: Kind[] = [];
  const stylesDoc = parseOptionalXml(readEntry('xl/styles.xml'));
  if (stylesDoc) {
    const codes = new Map<number, string>();
    for (const f of all(stylesDoc, 'numFmt')) {
      codes.set(Number(attr(f, 'numFmtId')), attr(f, 'formatCode') ?? '');
    }
    const cellXfs = all(stylesDoc, 'cellXfs')[0];
    if (cellXfs) {
      for (const xf of childrenByLocal(cellXfs, 'xf')) {
        const id = Number(attr(xf, 'numFmtId') ?? 0);
        kinds.push(formatKind(id, codes.get(id)));
      }
    }
  }

  const sheetsEl = all(wbDoc, 'sheets')[0];
  const sheetEls = sheetsEl ? childrenByLocal(sheetsEl, 'sheet') : all(wbDoc, 'sheet');

  const result: WorkbookSheet[] = [];
  sheetEls.forEach((sh, sheetIndex) => {
    const name = cleanCell(attr(sh, 'name') || '') || `Sheet ${sheetIndex + 1}`;
    const state = (attr(sh, 'state') || '').toLowerCase();
    const hidden = state === 'hidden' || state === 'veryhidden';
    const rid = attr(sh, 'id') ?? '';
    const fallbackTarget = `xl/worksheets/sheet${sheetIndex + 1}.xml`;
    const target = (rid ? rels.get(rid) : undefined) ?? fallbackTarget;
    const sheetDoc = parseOptionalXml(readEntry(target));
    if (!sheetDoc) return;

    const coords = new Map<string, string>();
    let maxRow = -1;
    let maxCol = -1;

    const sheetData = all(sheetDoc, 'sheetData')[0];
    const rowEls = sheetData ? childrenByLocal(sheetData, 'row') : all(sheetDoc, 'row');
    let nextRow = 0;

    for (const rowEl of rowEls) {
      const rAttr = Number(attr(rowEl, 'r'));
      const rowIdx = Number.isFinite(rAttr) && rAttr >= 1 ? rAttr - 1 : nextRow;
      nextRow = rowIdx + 1;
      if (rowIdx >= XLSX_MAX_ROWS) break;
      let nextCol = 0;

      for (const cEl of childrenByLocal(rowEl, 'c')) {
        const refAttr = attr(cEl, 'r') ?? '';
        const parsedRef = refAttr ? cellIndex(refAttr) : null;
        const r = parsedRef ? parsedRef[0] : rowIdx;
        const c = parsedRef ? parsedRef[1] : nextCol;
        nextCol = c + 1;
        if (r < 0 || r >= XLSX_MAX_ROWS || c < 0 || c >= XLSX_MAX_COLS) continue;

        const t = (attr(cEl, 't') || '').trim();
        const sAttr = attr(cEl, 's');
        const vEl = childrenByLocal(cEl, 'v')[0];
        const isEl = childrenByLocal(cEl, 'is')[0];
        const vText = vEl?.textContent ?? '';
        let val = '';

        if (t === 's') {
          const idx = Number(vText);
          val = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        } else if (t === 'inlineStr') {
          val = isEl ? cleanCell(richText(isEl)) : cleanCell(vText);
        } else if (t === 'b') {
          val = vText === '1' || vText.toLowerCase() === 'true' ? 'TRUE' : vText === '0' || vText.toLowerCase() === 'false' ? 'FALSE' : '';
        } else if (t === 'e') {
          val = '';
        } else if (t === 'str' || t === 'd') {
          val = cleanCell(vText);
        } else if (vText !== '') {
          const num = Number(vText);
          if (Number.isFinite(num)) {
            const styleIdx = sAttr != null ? Number(sAttr) : -1;
            const kind = styleIdx >= 0 ? (kinds[styleIdx] ?? null) : null;
            if (kind === 'percent') val = `${plainNumber(num * 100)}%`;
            else if (kind && num >= 0 && num < 2958465) val = serialToText(num, kind, date1904);
            else val = plainNumber(num);
          } else {
            val = cleanCell(vText);
          }
        }

        if (val !== '') {
          coords.set(`${r}:${c}`, val);
          if (r > maxRow) maxRow = r;
          if (c > maxCol) maxCol = c;
        }
      }
    }

    const rawMerges: MergeRange[] = [];
    for (const mc of all(sheetDoc, 'mergeCell')) {
      const ref = attr(mc, 'ref');
      if (!ref || !ref.includes(':')) continue;
      const [a, b] = ref.split(':');
      const p1 = cellIndex(a);
      const p2 = cellIndex(b);
      if (!p1 || !p2) continue;
      const r1 = Math.min(p1[0], p2[0]);
      const c1 = Math.min(p1[1], p2[1]);
      const r2 = Math.max(p1[0], p2[0]);
      const c2 = Math.max(p1[1], p2[1]);
      rawMerges.push({ r1, c1, r2, c2 });
      if (coords.has(`${r1}:${c1}`) || (r1 <= maxRow && c1 <= maxCol)) {
        maxRow = Math.max(maxRow, Math.min(r2, XLSX_MAX_ROWS - 1));
        maxCol = Math.max(maxCol, Math.min(c2, XLSX_MAX_COLS - 1));
      }
    }

    const rowCount = Math.max(0, maxRow + 1);
    const colCount = Math.max(0, maxCol + 1);
    const grid: string[][] = Array.from({ length: rowCount }, (_, r) => Array.from({ length: colCount }, (_, c) => coords.get(`${r}:${c}`) ?? ''));

    const merges: MergeRange[] = [];
    for (const m of rawMerges) {
      if (m.r1 >= rowCount || m.c1 >= colCount) continue;
      merges.push({
        r1: m.r1,
        c1: m.c1,
        r2: Math.min(m.r2, rowCount - 1),
        c2: Math.min(m.c2, colCount - 1),
      });
    }

    result.push({ name, fileName, ...(hidden ? { hidden: true } : {}), grid, merges });
  });

  return result;
}

export async function readSpreadsheetFiles(files: File[]): Promise<WorkbookSheet[]> {
  const out: WorkbookSheet[] = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (isZip || /\.xlsx?m?$/i.test(file.name)) {
      if (!isZip) throw new Error(`${file.name} is not a modern .xlsx workbook (if it is an older .xls file, save it as .xlsx or .csv).`);
      const sheets = parseXlsx(bytes, file.name);
      const visible = sheets.filter((s) => !s.hidden);
      out.push(...(visible.length ? visible : sheets));
      continue;
    }
    const text = new TextDecoder().decode(bytes).replace(/^\uFEFF/, '');
    const parsed = parseDelimited(text, sniffDelimiter(text)).map((r) => r.map(cleanCell));
    let lastRow = -1;
    let maxCol = -1;
    parsed.forEach((row, r) => {
      row.forEach((cell, c) => {
        if (cell) {
          lastRow = r;
          if (c > maxCol) maxCol = c;
        }
      });
    });
    const grid =
      lastRow >= 0 && maxCol >= 0 ? parsed.slice(0, lastRow + 1).map((row) => Array.from({ length: maxCol + 1 }, (_, c) => row[c] ?? '')) : [];
    out.push({ name: stem(file.name) || 'Sheet 1', fileName: file.name, grid, merges: [] });
  }
  return out;
}
