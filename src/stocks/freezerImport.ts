/**
 * Universal virtual freezer & stock spreadsheet importer (.xlsx, .xlsm, .csv, .tsv).
 *
 * Detects four general lab spreadsheet shapes per sheet:
 *   1. 'freezer-map' — 2D side-view rack diagrams (e.g. RACK 0..5 with Front/Back depths & stacked
 *      shelf sections) OR front-view Rack x Drawer matrices.
 *   2. 'box-grid'    — 2D cryo-box well maps (A..I x 1..9, A..J x 1..10, A..H x 1..12, etc.).
 *   3. 'box-table'   — Tabular list of boxes with Freezer / Rack / Shelf / Slot coordinates.
 *   4. 'stock-table' — Tabular stock / tube inventory with auto-detected columns, box grouping,
 *      well coordinates, ID normalization and fuzzy box matching.
 */
import type { MergeRange, WorkbookSheet } from '../lib/xlsx';
import type { DocMeta } from '../notebook/model';
import { getState } from '../notebook/store';
import { createStockCollection, flushWrite, saveStockTable } from '../notebook/actions';
import { changeFreezers, useFreezers, writeLocation } from './freezerActions';
import {
  addBox,
  addFreezer,
  boxesPerDrawerOf,
  capacity,
  locationText,
  newFreezerId,
  parsePos,
  posName,
  rackOf,
  racksOfFreezer,
  type Freezer,
  type Freezers,
  type Slot,
} from './freezers';
import { STOCK_ID_RE, parseStockTable, stockType, type StockTable } from './model';

export type SheetMode = 'freezer-map' | 'box-grid' | 'box-table' | 'stock-table' | 'skip';
export type BoxSizeOption = 'auto' | '9x9' | '10x10' | '8x12' | '5x5';

export interface BoxDims {
  rows: number;
  cols: number;
}

export interface DetectedBoxSpec {
  id: string;
  name: string;
  rack: number;
  shelf: number;
  depth: number;
  rows?: number;
  cols?: number;
}

export interface DetectedFreezerSection {
  id: string;
  name: string;
  temp: string;
  racks: number;
  shelves: number;
  boxesPerDrawer: number;
  targetFreezerId: 'new' | string;
  boxSize: BoxDims;
  boxes: DetectedBoxSpec[];
}

export interface StockColumnMapping {
  headerRow: number;
  idCol: number;
  nameCol: number;
  boxCol: number;
  posCol: number;
  rowCol: number;
  colCol: number;
  freezerCol: number;
  shelfCol: number;
  rackCol: number;
  depthCol: number;
  notesCol: number;
  collectionCol?: number;
  typeCol?: number;
}

export interface ParsedStockRow {
  id: string;
  rawId: string;
  name: string;
  values: string[];
  rawBox: string;
  groupKey: string;
  existingStockPath?: string;
  posHint?: string;
  freezerHint?: string;
  shelfHint?: number;
  rackHint?: number;
  depthHint?: number;
}

export interface ParsedBoxGroup {
  key: string;
  label: string;
  rawBoxName?: string;
  boxNumber?: number;
  rows: ParsedStockRow[];
  recommendedSize: BoxDims;
  targetFreezerName?: string;
  targetShelf?: number;
  targetRack?: number;
  targetDepth?: number;
}

export interface ParsedStockTableResult {
  columns: string[];
  rows: ParsedStockRow[];
  groups: ParsedBoxGroup[];
  prefix: string;
  stockTypeId: string;
  synthesizedName: boolean;
}

export interface BoxTargetAssignment {
  groupKey: string;
  /** 'new' | 'skip' | 'planned:<id>' | existing box id */
  target: string;
  newBoxName: string;
}

export interface AnalyzedSheet {
  key: string;
  fileName: string;
  sheetName: string;
  sheet: WorkbookSheet;
  enabled: boolean;
  detectedMode: SheetMode;
  mode: SheetMode;
  rowCount: number;
  // Freezer map / box-table fields:
  sections: DetectedFreezerSection[];
  combineSections: boolean;
  combinedFreezerName: string;
  combinedFreezerTemp: string;
  combinedTargetFreezerId: 'new' | string;
  // Stock-table / box-grid fields:
  collectionTitle: string;
  targetCollectionPath: 'new' | string;
  stockTypeId: string;
  idPrefix: string;
  mapping: StockColumnMapping;
  parsedStocks: ParsedStockTableResult;
  placeInFreezers: boolean;
  targetFreezerKey: 'auto-new' | string;
  boxSizeOption: BoxSizeOption;
  boxAssignments: Record<string, BoxTargetAssignment>;
}

export interface CandidateBox {
  key: string; // existing box id or 'planned:<spec.id>'
  name: string;
  freezerKey: string;
  freezerName: string;
  rack: number;
  shelf: number;
  depth: number;
  rows: number;
  cols: number;
  freeSlots: number;
  totalSlots: number;
  isPlanned: boolean;
}

export interface ImportSummary {
  freezersCreated: number;
  freezersUpdated: number;
  boxesCreated: number;
  collectionsCreated: number;
  collectionsUpdated: number;
  stocksImported: number;
  tubesPlaced: number;
  tubesSkipped: number;
  collectionPaths: string[];
  firstFreezerId?: string;
  firstBoxId?: string;
}

// ───────────────────────────── Helpers ─────────────────────────────

const RACK_ANCHOR_RE = /^\s*(?:rack|torre|tower|columna?)\s*([0-9]{1,2}|[A-L])(?:\s*$|[\s:.\-(]+(.*)$)/i;
const SHELF_BANNER_RE =
  /\b(top|second|third|fourth|fifth|bottom|upper|lower|middle|1st|2nd|3rd|4th|5th)\s+shelf\b|^\s*(?:shelf|compartment|planta|nivel)\s*[0-9A-Z]+\b/i;
const BOUNDARY_RE = /^(?:front|back|rear|left|right|frente|davant|darrere|fondo|esquerra|dreta)$/i;
const EMPTY_PLACEHOLDER_VALUES = new Set(['', 'ø', 'Ø', 'no', 'none', 'na', 'n/a', '-', '--', '—', '–', '?', '??', '???', 'nil', 'empty']);

export function isPlaceholderValue(s: string): boolean {
  return EMPTY_PLACEHOLDER_VALUES.has(s.trim().toLowerCase());
}

export function inferTemperature(texts: string[]): string {
  const joined = texts.join(' ');
  if (/(?:-|−)80|\b80\s*[º°]?\s*c\b|\bult\b/i.test(joined)) return '−80 °C';
  if (/(?:-|−)20|\b20\s*[º°]?\s*c\b/i.test(joined)) return '−20 °C';
  if (/\b4\s*[º°]?\s*c\b|fridge|cold\s*room/i.test(joined)) return '4 °C';
  if (/ln2|liquid\s*nitrogen|nitr[oó]geno/i.test(joined)) return 'Liquid nitrogen';
  return '−80 °C';
}

export function dimsForOption(opt: BoxSizeOption, tubeCount: number): BoxDims {
  if (opt === '9x9') return { rows: 9, cols: 9 };
  if (opt === '10x10') return { rows: 10, cols: 10 };
  if (opt === '8x12') return { rows: 8, cols: 12 };
  if (opt === '5x5') return { rows: 5, cols: 5 };
  if (tubeCount > 81) return { rows: 10, cols: 10 };
  return { rows: 9, cols: 9 };
}

export function parseBoxSizeText(raw: string): BoxDims | undefined {
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  const m = /(\d{1,2})\s*[x×*]\s*(\d{1,2})/.exec(s);
  if (m) {
    const rows = Math.min(26, Math.max(1, Number(m[1])));
    const cols = Math.min(24, Math.max(1, Number(m[2])));
    if (rows >= 2 && cols >= 2) return { rows, cols };
  }
  if (/^81(?:\b|\s*wells?)/.test(s)) return { rows: 9, cols: 9 };
  if (/^100(?:\b|\s*wells?)/.test(s)) return { rows: 10, cols: 10 };
  if (/^96(?:\b|\s*wells?)/.test(s)) return { rows: 8, cols: 12 };
  if (/^25(?:\b|\s*wells?)/.test(s)) return { rows: 5, cols: 5 };
  return undefined;
}

export function parseExplicitStockType(raw: string): string | undefined {
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  if (/^(?:primer|primers|oligo|oligos)$/.test(s)) return 'primer';
  if (/^(?:plasmid|plasmids|vector|vectors|construct|constructs)$/.test(s)) return 'plasmid';
  if (/^(?:glycerol|glycerol\s*stocks?|strains?|bacteria|yeast)$/.test(s)) return 'glycerol';
  if (/^(?:seed|seeds|seed\s*stocks?)$/.test(s)) return 'seed';
  if (/^(?:antibod(?:y|ies))$/.test(s)) return 'antibody';
  if (/^(?:cell[- ]?lines?)$/.test(s)) return 'cell-line';
  if (/^(?:other|chemicals?|reagents?)$/.test(s)) return 'other';
  return undefined;
}

function cleanFileStem(fileName: string): string {
  return fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normBoxKey(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\be\.?\s*coli\b/g, 'ecoli')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function sanitizeStockPrefix(raw: string, fallback = 'ST-'): string {
  const letters = raw
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, 6);
  return letters ? `${letters}-` : fallback;
}

function derivePrefixFromTitle(title: string, takenUpper: Set<string>): string {
  const words = title
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0 && !/^(the|and|of|for|in|de|del|la|el)$/i.test(w));
  const candidates: string[] = [];
  if (words.length >= 2) {
    candidates.push(
      sanitizeStockPrefix(
        words
          .slice(0, 2)
          .map((w) => w[0])
          .join(''),
      ),
    );
    candidates.push(
      sanitizeStockPrefix(
        words
          .slice(0, 3)
          .map((w) => w[0])
          .join(''),
      ),
    );
  }
  if (words.length >= 1) {
    candidates.push(sanitizeStockPrefix(words[0].slice(0, 2)));
    candidates.push(sanitizeStockPrefix(words[0].slice(0, 3)));
  }
  for (const c of candidates) {
    if (!takenUpper.has(c.toUpperCase())) return c;
  }
  for (let i = 0; i < 26; i++) {
    const c = `S${String.fromCharCode(65 + i)}-`;
    if (!takenUpper.has(c.toUpperCase())) return c;
  }
  return 'ST-';
}

export function inferStockType(sheetName: string, headers: string[]): string {
  const text = `${sheetName} ${headers.join(' ')}`.toLowerCase();
  if (/\b(primer|oligo|ssdna)\b|tm\s*\(|sequence/.test(text)) return 'primer';
  if (/\b(antibod|igg|mab|dilution)\b/.test(text)) return 'antibody';
  if (/\b(seed|genotype|harvest)\b/.test(text)) return 'seed';
  if (/\b(cell\s*line|passage|hela|hek)\b/.test(text)) return 'cell-line';
  if (/\b(agro|ralsto|pto|pseudomonas|yeast|strain|glycerol|e\.?\s*coli)\b/.test(text)) return 'glycerol';
  if (/\b(plasmid|vector|greengate|pdest|pentr|backbone|insert|promoter)\b/.test(text)) return 'plasmid';
  return 'other';
}

function buildMergeLookup(merges: MergeRange[]) {
  const byCell = new Map<string, MergeRange>();
  for (const m of merges) {
    for (let r = m.r1; r <= m.r2; r++) {
      for (let c = m.c1; c <= m.c2; c++) {
        byCell.set(`${r}:${c}`, m);
      }
    }
  }
  return byCell;
}

function mergedValueAt(grid: string[][], byCell: Map<string, MergeRange>, r: number, c: number): string {
  const direct = (grid[r]?.[c] ?? '').trim();
  if (direct) return direct;
  const m = byCell.get(`${r}:${c}`);
  return m ? (grid[m.r1]?.[m.c1] ?? '').trim() : '';
}

function shouldSkipNonDataSheet(sheet: WorkbookSheet): boolean {
  const name = sheet.name.trim();
  if (/^(instructions?|readme|help|legend|leyenda|llegenda|info|index)$/i.test(name)) return true;
  const nonEmptyRows = sheet.grid.filter((r) => r.some((c) => c.trim()));
  if (nonEmptyRows.length <= 1) return true;
  const firstBanner = (sheet.grid[0]?.find((c) => c.trim()) ?? '').trim();
  if (/^(legend|instructions?)$/i.test(firstBanner)) return true;
  if (nonEmptyRows.some((r) => r.some((c) => c.trim().toLowerCase() === 'xxx'))) return true;
  const singleLongText = nonEmptyRows.filter((r) => {
    const filled = r.filter((c) => c.trim());
    return filled.length === 1 && filled[0].length > 45;
  });
  if (nonEmptyRows.length >= 3 && singleLongText.length / nonEmptyRows.length >= 0.8) return true;
  return false;
}

function formatBannerTitle(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return 'Freezer';
  if (clean === clean.toUpperCase()) {
    return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
  }
  return clean;
}

function parseRackNumber(token: string): number {
  const upper = token.trim().toUpperCase();
  if (/^\d+$/.test(upper)) return Number(upper);
  if (/^[A-L]$/.test(upper)) return upper.charCodeAt(0) - 64;
  return 1;
}

function cleanFreezerBoxLabel(raw: string): string {
  const t = raw.replace(/\s+/g, ' ').trim();
  if (!t || BOUNDARY_RE.test(t) || isPlaceholderValue(t)) return '';
  // Skip stray single lowercase letters (accidental keystrokes like 'w'), keep single uppercase codes/numbers.
  if (/^[a-z]$/.test(t)) return '';
  return t;
}

// ───────────────────────────── Mode 1: Freezer Maps ─────────────────────────────

interface RawSection {
  banner: string;
  racks: {
    rawRack: number;
    label: string;
    drawers: { boxName: string; drawer: number; depth: number }[];
    drawerCount: number;
    depthCount: number;
  }[];
}

function extractSideViewFreezerSections(sheet: WorkbookSheet): RawSection[] {
  const { grid, merges } = sheet;
  const byCell = buildMergeLookup(merges);
  const colAnchors = new Map<number, { row: number; rawRack: number; label: string }[]>();

  for (let r = 0; r < grid.length; r++) {
    for (let c = 0; c < grid[r].length; c++) {
      const m = RACK_ANCHOR_RE.exec(grid[r][c]);
      if (!m) continue;
      // Only treat the top-left cell of a merge as the anchor.
      const merge = byCell.get(`${r}:${c}`);
      if (merge && (merge.r1 !== r || merge.c1 !== c)) continue;
      const list = colAnchors.get(c) ?? [];
      list.push({ row: r, rawRack: parseRackNumber(m[1]), label: (m[2] ?? '').trim() });
      colAnchors.set(c, list);
    }
  }

  // A column is a Side-View Rack Track if it has >=2 stacked rack anchors OR 1 vertically-merged rack anchor
  // whose right neighbor is NOT itself a rack header (distinguishing side-view from horizontal Front-View headers).
  const trackCols: number[] = [];
  for (const [c, anchors] of colAnchors.entries()) {
    if (anchors.length >= 2) {
      trackCols.push(c);
    } else if (anchors.length === 1) {
      const a = anchors[0];
      const merge = byCell.get(`${a.row}:${c}`);
      const rightVal = (grid[a.row]?.[c + 1] ?? '').trim();
      if (merge && merge.r2 > merge.r1 && !RACK_ANCHOR_RE.test(rightVal)) {
        trackCols.push(c);
      }
    }
  }
  trackCols.sort((a, b) => a - b);
  if (!trackCols.length) return [];

  const allSections: RawSection[] = [];
  const totalCols = Math.max(0, ...grid.map((r) => r.length));

  trackCols.forEach((trackCol, tIdx) => {
    const anchors = (colAnchors.get(trackCol) ?? []).sort((a, b) => a.row - b.row);
    const nextTrackCol = trackCols[tIdx + 1] ?? totalCols;
    // Allow boundary col just before the next track's 'Front' column if present
    let trackMaxCol = nextTrackCol;
    if (tIdx + 1 < trackCols.length) {
      const firstNextRow = colAnchors.get(nextTrackCol)?.[0]?.row ?? 0;
      const beforeNext = (grid[firstNextRow]?.[nextTrackCol - 1] ?? '').trim();
      if (/^(?:front|back|rear)$/i.test(beforeNext)) {
        trackMaxCol = nextTrackCol - 1;
      }
    }

    // Group anchors into shelf sections (splitting whenever rack numbering restarts or a shelf banner appears in between).
    const groups: { banner: string; items: typeof anchors }[] = [];
    const findBannerAbove = (startRow: number, minRow: number): string => {
      for (let rr = startRow - 1; rr >= Math.max(0, minRow); rr--) {
        for (let cc = Math.max(0, trackCol - 1); cc < Math.min(trackMaxCol, trackCol + 8); cc++) {
          const v = (grid[rr]?.[cc] ?? '').trim();
          if (SHELF_BANNER_RE.test(v)) return formatBannerTitle(v);
        }
      }
      return '';
    };

    let current: { banner: string; items: typeof anchors } = {
      banner: findBannerAbove(anchors[0].row, 0),
      items: [],
    };
    anchors.forEach((a, i) => {
      if (i > 0) {
        const prev = anchors[i - 1];
        const prevMerge = byCell.get(`${prev.row}:${trackCol}`);
        const betweenStart = prevMerge ? prevMerge.r2 + 1 : prev.row + 1;
        let betweenBanner = '';
        for (let rr = betweenStart; rr < a.row; rr++) {
          for (let cc = Math.max(0, trackCol - 1); cc < Math.min(trackMaxCol, trackCol + 8); cc++) {
            const v = (grid[rr]?.[cc] ?? '').trim();
            if (SHELF_BANNER_RE.test(v)) {
              betweenBanner = formatBannerTitle(v);
              break;
            }
          }
          if (betweenBanner) break;
        }
        if (a.rawRack <= prev.rawRack || betweenBanner) {
          if (current.items.length) groups.push(current);
          current = { banner: betweenBanner || findBannerAbove(a.row, betweenStart), items: [] };
        }
      }
      current.items.push(a);
    });
    if (current.items.length) groups.push(current);

    for (const grp of groups) {
      const rackBlocks: RawSection['racks'] = [];
      let sectionBackCol = -1;
      let backOnLeft = false;
      let maxDepthUsed = -1;

      grp.items.forEach((a, idx) => {
        const merge = byCell.get(`${a.row}:${trackCol}`);
        const leftMerge = trackCol > 0 ? byCell.get(`${a.row}:${trackCol - 1}`) : undefined;
        let r2 = merge?.r2 ?? leftMerge?.r2 ?? -1;
        if (r2 < a.row) {
          const nextRow = idx + 1 < grp.items.length ? grp.items[idx + 1].row : grid.length;
          r2 = Math.min(a.row + 11, nextRow - 1);
          while (r2 > a.row) {
            const slice = (grid[r2] ?? []).slice(trackCol, trackMaxCol).map((x) => x.trim());
            const hasContent = slice.some((x) => x && !BOUNDARY_RE.test(x) && !SHELF_BANNER_RE.test(x));
            if (hasContent) break;
            r2--;
          }
        }
        const drawerCount = Math.max(1, r2 - a.row + 1);

        // Determine depth columns to the right of trackCol up to trackMaxCol
        let cStart = trackCol + 1;
        const leftSideMarker = (grid[a.row]?.[cStart] ?? '').trim();
        if (/^(?:front|back|rear)$/i.test(leftSideMarker)) {
          if (/^(?:back|rear)$/i.test(leftSideMarker)) backOnLeft = true;
          cStart++;
        } else if (trackCol > 0 && /^(?:back|rear)$/i.test((grid[a.row]?.[trackCol - 1] ?? '').trim())) {
          backOnLeft = true;
        }

        let cEnd = trackMaxCol - 1;
        for (let cc = cStart; cc < trackMaxCol; cc++) {
          const marker = (grid[a.row]?.[cc] ?? '').trim();
          if (/^(?:back|rear|fondo|darrere|front|frente|davant)$/i.test(marker)) {
            if (/^(?:back|rear|fondo|darrere)$/i.test(marker)) sectionBackCol = Math.max(sectionBackCol, cc);
            cEnd = cc - 1;
            break;
          }
        }

        // Check actual populated depth cols for this rack
        const seenMerges = new Set<string>();
        const drawers: { boxName: string; drawer: number; depthCol: number }[] = [];
        for (let r = a.row; r <= r2; r++) {
          for (let c = cStart; c <= cEnd; c++) {
            const m = byCell.get(`${r}:${c}`);
            const raw = (grid[r]?.[c] ?? '').trim();
            if (m) {
              const mKey = `${m.r1}:${m.c1}`;
              if (seenMerges.has(mKey)) continue;
              seenMerges.add(mKey);
              const boxName = cleanFreezerBoxLabel((grid[m.r1]?.[m.c1] ?? '').trim());
              if (boxName) {
                const dRow = Math.max(1, m.r1 - a.row + 1);
                drawers.push({ boxName, drawer: dRow, depthCol: Math.max(cStart, m.c1) });
                maxDepthUsed = Math.max(maxDepthUsed, Math.min(cEnd, m.c2));
              }
            } else {
              const boxName = cleanFreezerBoxLabel(raw);
              if (boxName) {
                drawers.push({ boxName, drawer: r - a.row + 1, depthCol: c });
                maxDepthUsed = Math.max(maxDepthUsed, c);
              }
            }
          }
        }
        rackBlocks.push({
          rawRack: a.rawRack,
          label: a.label,
          drawers: drawers.map((d) => ({ boxName: d.boxName, drawer: d.drawer, depth: d.depthCol - cStart + 1 })),
          drawerCount,
          depthCount: Math.max(1, cEnd - cStart + 1),
        });
      });

      const firstCStart = (() => {
        const m = (grid[grp.items[0].row]?.[trackCol + 1] ?? '').trim();
        return /^(?:front|back|rear)$/i.test(m) ? trackCol + 2 : trackCol + 1;
      })();
      const usedCount = maxDepthUsed >= firstCStart ? maxDepthUsed - firstCStart + 1 : 0;
      const boundedSpan = sectionBackCol > firstCStart ? sectionBackCol - firstCStart : usedCount;
      // Preserve up to bounded Back column when <=5 (e.g., D..H=5 in P2 -80 or D..G=4 in ORGANIZATION),
      // otherwise trim trailing completely unused columns down to max(4, usedCount).
      const finalDepthCount = Math.max(1, sectionBackCol > firstCStart ? Math.min(Math.max(4, usedCount), boundedSpan) : Math.max(4, usedCount));

      if (backOnLeft) {
        for (const rb of rackBlocks) {
          rb.drawers = rb.drawers.map((d) => ({ ...d, depth: Math.max(1, finalDepthCount - d.depth + 1) }));
        }
      }
      for (const rb of rackBlocks) rb.depthCount = finalDepthCount;
      allSections.push({ banner: grp.banner, racks: rackBlocks });
    }
  });

  return allSections;
}

function extractFrontViewFreezerSections(sheet: WorkbookSheet): RawSection[] {
  const { grid } = sheet;
  for (let hr = 0; hr < Math.min(12, grid.length); hr++) {
    const rackCols: { col: number; rawRack: number }[] = [];
    for (let c = 0; c < grid[hr].length; c++) {
      const m = RACK_ANCHOR_RE.exec(grid[hr][c]);
      if (m) rackCols.push({ col: c, rawRack: parseRackNumber(m[1]) });
    }
    if (rackCols.length < 2) continue;

    // Column before first rack holds drawer/shelf numbers
    const labelCol = rackCols[0].col > 0 ? rackCols[0].col - 1 : -1;
    const drawersByRack = new Map<number, { boxName: string; drawer: number; depth: number }[]>();
    for (const rc of rackCols) drawersByRack.set(rc.rawRack, []);
    let autoDrawer = 0;
    let maxDrawer = 0;

    for (let r = hr + 1; r < grid.length; r++) {
      const row = grid[r];
      const hasAny = rackCols.some((rc) => cleanFreezerBoxLabel(row[rc.col] ?? '') !== '');
      if (!hasAny) continue;
      let dNum = 0;
      if (labelCol >= 0) {
        const lbl = (row[labelCol] ?? '').trim();
        const lm = /(\d{1,2})/.exec(lbl);
        if (lm) dNum = Number(lm[1]);
      }
      if (!dNum) dNum = ++autoDrawer;
      maxDrawer = Math.max(maxDrawer, dNum);
      for (const rc of rackCols) {
        const boxName = cleanFreezerBoxLabel(row[rc.col] ?? '');
        if (!boxName) continue;
        const list = drawersByRack.get(rc.rawRack)!;
        const existingAtSlot = list.filter((x) => x.drawer === dNum).length;
        list.push({ boxName, drawer: dNum, depth: existingAtSlot + 1 });
      }
    }

    if (maxDrawer === 0) continue;
    return [
      {
        banner: '',
        racks: rackCols.map((rc) => {
          const dList = drawersByRack.get(rc.rawRack) ?? [];
          return {
            rawRack: rc.rawRack,
            label: '',
            drawers: dList,
            drawerCount: maxDrawer,
            depthCount: Math.max(1, ...dList.map((d) => d.depth)),
          };
        }),
      },
    ];
  }
  return [];
}

function extractBoxTableSections(sheet: WorkbookSheet): { sections: DetectedFreezerSection[]; headerRow: number } | null {
  const { grid, merges } = sheet;
  const byCell = buildMergeLookup(merges);
  for (let hr = 0; hr < Math.min(20, grid.length); hr++) {
    const row = grid[hr];
    const norm = row.map((c) => c.trim().toLowerCase());
    const boxCol = norm.findIndex((h) => /^(?:box|box\s*(?:name|no\.?|id)|cryobox|caixa|caja)(?:\s*\(.*\))?$/i.test(h));
    const freezerCol = norm.findIndex((h) => /^(?:freezer|freezer\s*name)(?:\s*\(.*\))?$/i.test(h));
    const shelfCol = norm.findIndex((h) => /^(?:shelf|drawer|drawer\s*\/\s*shelf|shelf\s*\/\s*drawer|balda|calaix)(?:\s*\(.*\))?$/i.test(h));
    const rackCol = norm.findIndex((h) => /^(?:rack|tower|torre)(?:\s*\(.*\))?$/i.test(h));
    const depthCol = norm.findIndex((h) => /^(?:depth|slot|slot\s*in\s*drawer|drawer\s*slot|position\s*in\s*drawer)(?:\s*\(.*\))?$/i.test(h));
    const sizeCol = norm.findIndex((h) => /^(?:box\s*size|size|grid|dimensions?|wells?)(?:\s*\(.*\))?$/i.test(h));
    const hasCoords = (freezerCol >= 0 ? 1 : 0) + (shelfCol >= 0 ? 1 : 0) + (rackCol >= 0 ? 1 : 0) >= 1;
    const hasBioCols = norm.some((h) =>
      /^(?:#|id|stock\s*id|gene|vector|plasmid|insert|promoter|sequence|seq|strain|species|resistance|bact(?:erial)?\s*resistance|plant\s*resistance|antibody|well)$/i.test(
        h,
      ),
    );
    if (boxCol < 0 || !hasCoords || hasBioCols) continue;

    // Parse optional Freezer Cabinet Settings key-value rows above the box table header
    let metaFreezerName = '';
    let metaTemp = '';
    let metaRacks = 0;
    let metaShelves = 0;
    let metaBoxesPerDrawer = 0;
    for (let rr = 0; rr < hr; rr++) {
      const cells = (grid[rr] ?? []).map((c) => c.trim());
      const kIdx = cells.findIndex(Boolean);
      if (kIdx < 0) continue;
      const key = cells[kIdx];
      const val = cells.slice(kIdx + 1).find(Boolean) ?? '';
      if (!val) continue;
      if (/^freezer(?:\s*name)?(?:\s*\(.*\))?$/i.test(key)) metaFreezerName = val;
      else if (/^temp(?:erature)?(?:\s*\(.*\))?$/i.test(key)) {
        metaTemp = /(?:80|20|4)\s*[°º]?\s*c|ln2|nitrogen|fridge|cold/i.test(val) ? inferTemperature([val]) : val;
      } else if (/^(?:total\s*)?racks?\b/i.test(key)) {
        const n = parseInt(val, 10);
        if (n >= 1 && n <= 12) metaRacks = n;
      } else if (/^(?:total\s*)?(?:drawers?|shelves)\b/i.test(key)) {
        const n = parseInt(val, 10);
        if (n >= 1 && n <= 20) metaShelves = n;
      } else if (/^(?:boxes|slots)\s*per\s*(?:drawer|shelf)\b|^drawer\s*depth\b/i.test(key)) {
        const n = parseInt(val, 10);
        if (n >= 1 && n <= 12) metaBoxesPerDrawer = n;
      }
    }

    const defaultFreezerName =
      metaFreezerName ||
      (!/^(?:\d+\.\s*)?(?:organization|organisation|layout|boxes|freezer\s*map|sheet\s*\d+)$/i.test(sheet.name.trim())
        ? sheet.name.trim()
        : cleanFileStem(sheet.fileName)) ||
      '−80 °C Freezer';

    const groups = new Map<string, { boxName: string; shelf: number; rack: number; depth: number; dims?: BoxDims }[]>();
    for (let r = hr + 1; r < grid.length; r++) {
      const boxName = cleanFreezerBoxLabel(grid[r]?.[boxCol] ?? '');
      if (!boxName) continue;
      const fName = freezerCol >= 0 ? mergedValueAt(grid, byCell, r, freezerCol) || defaultFreezerName : defaultFreezerName;
      const sNum = Math.min(20, Math.max(1, parseInt(mergedValueAt(grid, byCell, r, shelfCol), 10) || 1));
      const rNum = Math.min(12, Math.max(1, parseInt(mergedValueAt(grid, byCell, r, rackCol), 10) || 1));
      const dNum = depthCol >= 0 ? Math.min(12, Math.max(1, parseInt(mergedValueAt(grid, byCell, r, depthCol), 10) || 0)) : 0;
      const dims = sizeCol >= 0 ? parseBoxSizeText(mergedValueAt(grid, byCell, r, sizeCol)) : undefined;
      const list = groups.get(fName) ?? [];
      list.push({ boxName, shelf: sNum, rack: rNum, depth: dNum, dims });
      groups.set(fName, list);
    }

    if (!groups.size) {
      if (!metaFreezerName && !metaRacks && !metaShelves) return null;
      return {
        headerRow: hr,
        sections: [
          {
            id: `${sheet.name}-sec-0`,
            name: defaultFreezerName,
            temp: metaTemp || inferTemperature([defaultFreezerName, sheet.name, sheet.fileName]),
            racks: Math.min(12, Math.max(1, metaRacks || 4)),
            shelves: Math.min(20, Math.max(1, metaShelves || 5)),
            boxesPerDrawer: Math.min(12, Math.max(1, metaBoxesPerDrawer || 4)),
            targetFreezerId: 'new',
            boxSize: { rows: 9, cols: 9 },
            boxes: [],
          },
        ],
      };
    }

    const sections: DetectedFreezerSection[] = [];
    for (const [fName, items] of groups.entries()) {
      const boxes: DetectedBoxSpec[] = [];
      const seenSlots = new Map<string, number>();
      for (const item of items) {
        const key = `${item.rack}:${item.shelf}`;
        const nextDepth = item.depth > 0 ? item.depth : (seenSlots.get(key) ?? 0) + 1;
        seenSlots.set(key, Math.max(seenSlots.get(key) ?? 0, nextDepth));
        boxes.push({
          id: `${sheet.name}:${sections.length}:${boxes.length}`,
          name: item.boxName,
          rack: item.rack,
          shelf: item.shelf,
          depth: Math.min(12, nextDepth),
          ...(item.dims ? { rows: item.dims.rows, cols: item.dims.cols } : {}),
        });
      }
      const racks = Math.min(12, Math.max(metaRacks || 1, ...boxes.map((b) => b.rack)));
      const shelves = Math.min(20, Math.max(metaShelves || 1, ...boxes.map((b) => b.shelf)));
      const boxesPerDrawer = Math.min(12, Math.max(metaBoxesPerDrawer || 1, ...boxes.map((b) => b.depth)));
      sections.push({
        id: `${sheet.name}-sec-${sections.length}`,
        name: fName,
        temp: metaTemp || inferTemperature([fName, sheet.name, sheet.fileName]),
        racks,
        shelves,
        boxesPerDrawer,
        targetFreezerId: 'new',
        boxSize: { rows: 9, cols: 9 },
        boxes,
      });
    }
    return { sections, headerRow: hr };
  }
  return null;
}

export function extractFreezerSections(sheet: WorkbookSheet): DetectedFreezerSection[] {
  const tbl = extractBoxTableSections(sheet);
  if (tbl) return tbl.sections;
  const side = extractSideViewFreezerSections(sheet);
  const rawSections = side.length ? side : extractFrontViewFreezerSections(sheet);
  if (!rawSections.length) return [];
  const sheetText = sheet.grid.slice(0, 5).flat().join(' ');
  const temp = inferTemperature([sheet.name, sheet.fileName, sheetText]);

  return rawSections.map((sec, sIdx) => {
    const minRack = Math.min(...sec.racks.map((r) => r.rawRack));
    const offset = minRack === 0 ? 1 : 0;
    const boxes: DetectedBoxSpec[] = [];
    for (const r of sec.racks) {
      const rackNum = Math.min(12, Math.max(1, r.rawRack + offset));
      for (const d of r.drawers) {
        boxes.push({
          id: `${sheet.name}-${sIdx}-${boxes.length}`,
          name: d.boxName,
          rack: rackNum,
          shelf: Math.min(20, Math.max(1, d.drawer)),
          depth: Math.min(12, Math.max(1, d.depth)),
        });
      }
    }
    const maxRack = Math.min(12, Math.max(sec.racks.length, ...sec.racks.map((r) => r.rawRack + offset)));
    const maxShelves = Math.min(20, Math.max(1, ...sec.racks.map((r) => r.drawerCount)));
    const maxDepth = Math.min(12, Math.max(1, ...sec.racks.map((r) => r.depthCount), ...boxes.map((b) => b.depth)));
    const baseName = sheet.name.trim() || 'Freezer';
    const sectionLabel = rawSections.length === 1 ? baseName : sec.banner ? `${baseName} (${sec.banner})` : `${baseName} (Shelf ${sIdx + 1})`;
    return {
      id: `${sheet.name}-sec-${sIdx}`,
      name: sectionLabel,
      temp,
      racks: maxRack,
      shelves: maxShelves,
      boxesPerDrawer: maxDepth,
      targetFreezerId: 'new',
      boxSize: { rows: 9, cols: 9 },
      boxes,
    };
  });
}

// ───────────────────────────── Mode 2: 2D Cryo-Box Well Grid ─────────────────────────────

interface ParsedBoxWellGrid {
  boxes: { name: string; dims: BoxDims; wells: { pos: string; cell: string }[] }[];
}

export function extractBoxWellGrids(sheet: WorkbookSheet): ParsedBoxWellGrid {
  const { grid } = sheet;
  const boxes: ParsedBoxWellGrid['boxes'] = [];
  const usedStarts = new Set<string>();

  for (let hr = 0; hr < grid.length - 4; hr++) {
    const row = grid[hr];
    for (let hc = 0; hc < row.length - 4; hc++) {
      // Look for horizontal 1, 2, 3, 4... starting at hc+1
      let cols = 0;
      while (hc + 1 + cols < row.length && (row[hc + 1 + cols] ?? '').trim() === String(cols + 1)) {
        cols++;
      }
      if (cols < 4 || cols > 24) continue;
      // Look for vertical A, B, C, D... starting at hr+1 in col hc
      let rows = 0;
      while (hr + 1 + rows < grid.length && (grid[hr + 1 + rows]?.[hc] ?? '').trim().toUpperCase() === String.fromCharCode(65 + rows)) {
        rows++;
      }
      if (rows < 4 || rows > 26) continue;
      const key = `${hr}:${hc}`;
      if (usedStarts.has(key)) continue;
      usedStarts.add(key);

      let name = '';
      const corner = (grid[hr]?.[hc] ?? '').trim();
      if (corner && !/^(?:row|col|well|#|\s)$/i.test(corner)) name = corner;
      if (!name && hr > 0) {
        const above = (grid[hr - 1]?.[hc] ?? '').trim() || (grid[hr - 1]?.[hc + 1] ?? '').trim();
        if (above) name = above;
      }
      if (!name) name = boxes.length === 0 ? sheet.name : `${sheet.name} (${boxes.length + 1})`;

      const wells: { pos: string; cell: string }[] = [];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const val = (grid[hr + 1 + r]?.[hc + 1 + c] ?? '').trim();
          if (val && !isPlaceholderValue(val)) {
            wells.push({ pos: posName(r, c), cell: val });
          }
        }
      }
      boxes.push({ name, dims: { rows, cols }, wells });
    }
  }
  return { boxes };
}

function boxGridToParsedStocks(
  sheet: WorkbookSheet,
  gridResult: ParsedBoxWellGrid,
  prefix: string,
  existingById: Map<string, { path: string; id: string; name: string }>,
): ParsedStockTableResult {
  const usedIds = new Set<string>(existingById.keys());
  const counters = new Map<string, number>();
  const rows: ParsedStockRow[] = [];
  const groups: ParsedBoxGroup[] = [];

  for (const box of gridResult.boxes) {
    const groupRows: ParsedStockRow[] = [];
    for (const w of box.wells) {
      const mId = /^([A-Za-z]{1,6})\s*[-_]?\s*(\d+)(?:\s+(.*))?$/.exec(w.cell);
      let id = '';
      let name = w.cell;
      let existingStockPath: string | undefined;
      if (mId) {
        const cand = `${mId[1].toUpperCase()}-${mId[2]}`;
        const existing = existingById.get(cand.toUpperCase());
        if (existing) {
          id = existing.id;
          name = existing.name || mId[3]?.trim() || existing.id;
          existingStockPath = existing.path;
        } else {
          id = cand;
          if (!usedIds.has(cand.toUpperCase())) usedIds.add(cand.toUpperCase());
          name = mId[3]?.trim() || cand;
        }
      } else {
        id = allocNextId(prefix, usedIds, counters);
      }
      const pRow: ParsedStockRow = {
        id,
        rawId: w.cell,
        name,
        values: [id, name, box.name, w.pos, ''],
        rawBox: box.name,
        groupKey: box.name,
        ...(existingStockPath ? { existingStockPath } : {}),
        posHint: w.pos,
      };
      rows.push(pRow);
      groupRows.push(pRow);
    }
    groups.push({
      key: box.name,
      label: box.name,
      rows: groupRows,
      recommendedSize: box.dims,
    });
  }

  return {
    columns: ['ID', 'Name', 'Location', 'Well', 'Notes'],
    rows,
    groups,
    prefix,
    stockTypeId: inferStockType(sheet.name, ['Name']),
    synthesizedName: false,
  };
}

// ───────────────────────────── Mode 4: Stock Table Detection ─────────────────────────────

const STOCK_HEADER_RE =
  /^(?:#|id|no\.?|num(?:ber)?|name|stock|collection|type|kind|promoter|gene|insert|vector|plasmid|backbone|tag|resistance|bact\s*r|plant\s*r|bacterial\s*resistance|plant\s*resistance|strain|species|effector|box|box\s*name|box\s*num(?:ber)?|caixa|caja|comment|comments?|notes?|procedence|source|well|pos(?:ition)?|location|sequence|oligo)$/i;

export function detectHeaderRow(grid: string[][]): number {
  let bestRow = 0;
  let bestScore = -1;
  for (let r = 0; r < Math.min(12, grid.length); r++) {
    const cells = grid[r].map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    let hits = 0;
    for (const c of cells) {
      if (
        STOCK_HEADER_RE.test(c) ||
        /\b(?:promoter|gene|vector|plasmid|insert|resistance|comment|sequence|strain|species|name|box|collection)\b/i.test(c)
      ) {
        hits++;
      }
    }
    const score = hits * 3 + Math.min(cells.length, 10) * 0.2;
    if (hits >= 2 && score > bestScore) {
      bestScore = score;
      bestRow = r;
    }
  }
  return bestRow;
}

export function detectStockMapping(sheet: WorkbookSheet, headerRowIdx?: number): StockColumnMapping {
  const hr = headerRowIdx ?? detectHeaderRow(sheet.grid);
  const header = sheet.grid[hr] ?? [];
  const norm = header.map((h) => h.trim().toLowerCase());

  let idCol = norm.findIndex((h) => /^(?:#|id|no\.?|num(?:ber)?|code|stock\s*id|strain\s*#?)$/i.test(h));
  if (idCol < 0) {
    // Fallback: look for a column whose values match stock codes (AB-12, Y1, etc.)
    const sampleRows = sheet.grid.slice(hr + 1, hr + 25);
    for (let c = 0; c < Math.min(3, norm.length); c++) {
      const vals = sampleRows.map((r) => (r[c] ?? '').trim()).filter(Boolean);
      if (vals.length >= 3 && vals.filter((v) => /^[A-Za-z]{1,6}-?\d+$/.test(v)).length / vals.length >= 0.7) {
        idCol = c;
        break;
      }
    }
  }

  const nameCol = norm.findIndex((h) => /^(?:name|stock\s*name|sample|construct|item)$/i.test(h));
  const boxCol = norm.findIndex((h) => /^(?:box|box\s*(?:no\.?|num(?:ber)?|name)|cryobox|caixa|caja)$/i.test(h));
  const posCol = norm.findIndex((h) => /^(?:pos(?:ition)?|well|slot|coord(?:inate)?|place|cell)(?:\s*\([^)]*\))?$/i.test(h));
  const rowCol = norm.findIndex((h) => /^row$/i.test(h));
  const colCol = norm.findIndex((h) => /^col(?:umn)?$/i.test(h));
  const freezerCol = norm.findIndex((h) => /^freezer$/i.test(h));
  const shelfCol = norm.findIndex((h) => /^(?:shelf|drawer|balda|calaix)$/i.test(h));
  const rackCol = norm.findIndex((h) => /^(?:rack|tower|torre)$/i.test(h));
  const depthCol = norm.findIndex((h) => /^(?:depth|drawer\s*slot)$/i.test(h));
  const notesCol = norm.findIndex((h) => /^(?:comments?|notes?|description)$/i.test(h));
  const collectionCol = norm.findIndex((h) => /^(?:collection|stock\s*collection|collection\s*name)$/i.test(h));
  const typeCol = norm.findIndex((h) => /^(?:type|kind|stock\s*type|category)$/i.test(h));

  return {
    headerRow: hr,
    idCol,
    nameCol,
    boxCol,
    posCol,
    rowCol: rowCol >= 0 && colCol >= 0 ? rowCol : -1,
    colCol: rowCol >= 0 && colCol >= 0 ? colCol : -1,
    freezerCol,
    shelfCol,
    rackCol,
    depthCol,
    notesCol,
    collectionCol,
    typeCol,
  };
}

function chooseFallbackNameCols(headers: string[], m: StockColumnMapping): number[] {
  const priority = [
    /^gene$/i,
    /^insert$/i,
    /^effector$/i,
    /^target$/i,
    /^genotype$/i,
    /^clone$/i,
    /^name\s*of\s*vector$/i,
    /^vector$/i,
    /^plasmid$/i,
    /^backbone$/i,
    /^strain$/i,
    /^species$/i,
    /^tag$/i,
    /^promoter$/i,
    /^description$/i,
  ];
  const picks: number[] = [];
  const skip = new Set(
    [m.idCol, m.boxCol, m.posCol, m.rowCol, m.colCol, m.freezerCol, m.shelfCol, m.rackCol, m.depthCol, m.collectionCol ?? -1, m.typeCol ?? -1].filter(
      (i) => i >= 0,
    ),
  );
  for (const re of priority) {
    const idx = headers.findIndex((h, i) => !skip.has(i) && re.test(h.trim()));
    if (idx >= 0 && !picks.includes(idx)) picks.push(idx);
  }
  // Include all remaining descriptive columns as fallback
  headers.forEach((h, i) => {
    if (!skip.has(i) && i !== m.notesCol && h.trim() && !picks.includes(i) && !/resistance|bact\s*r|plant\s*r|procedence|source|date/i.test(h)) {
      picks.push(i);
    }
  });
  return picks;
}

function synthesizeConstructName(headerCols: string[], row: string[]): string {
  const getVal = (re: RegExp) => {
    const idx = headerCols.findIndex((h) => re.test(h.trim()));
    if (idx < 0) return '';
    const v = (row[idx] ?? '').trim();
    return v && !isPlaceholderValue(v) ? v : '';
  };
  const promoter = getVal(/^promoter$/i);
  const gene = getVal(/^(?:gene|insert|effector|target)$/i);
  const tag = getVal(/^tag$/i);
  const vector = getVal(/^(?:vector|plasmid|backbone)$/i);
  const core = [promoter, gene, tag].filter(Boolean);
  if (core.length >= 2) return core.join(' · ');
  if (gene && vector) return `${gene} · ${vector}`;
  return '';
}

const GENERIC_STOCK_SHEET_RE = /^(?:\d+\.\s*)?(?:tubes?|stocks?|samples?|items?|inventory|sheet\s*\d+)$/i;

function cleanBoxGroupLabel(raw: string, collectionTitle: string): { label: string; boxNumber?: number } {
  const clean = raw
    .replace(/\b(?:comen[cç]a\s*aqu[ií]|inici|start)\b/gi, '')
    .replace(/^[-–—:\s]+|[-–—:\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const numMatch = /^(?:box|caixa|caja)\s*(\d+)\b(.*)$/i.exec(clean);
  if (numMatch) {
    const n = Number(numMatch[1]);
    const rest = numMatch[2].replace(/^[-–—:\s]+|[-–—:\s]+$/g, '').trim();
    const short = rest ? `Box ${n} · ${rest}` : `Box ${n}`;
    if (!collectionTitle || GENERIC_STOCK_SHEET_RE.test(collectionTitle.trim())) {
      return { label: short, boxNumber: n };
    }
    return { label: `${collectionTitle} · ${short}`, boxNumber: n };
  }
  if (/^\d+$/.test(clean)) {
    const n = Number(clean);
    if (!collectionTitle || GENERIC_STOCK_SHEET_RE.test(collectionTitle.trim())) {
      return { label: `Box ${n}`, boxNumber: n };
    }
    return { label: `${collectionTitle} · Box ${n}`, boxNumber: n };
  }
  return { label: clean || collectionTitle };
}

function parseExplicitPos(rawPos: string, rowHint?: string, colHint?: string): string | undefined {
  const rc = rowHint?.trim().toUpperCase();
  const cc = colHint?.trim();
  if (rc && cc && /^[A-Z]$/.test(rc) && /^\d{1,2}$/.test(cc)) {
    const parsed = parsePos(`${rc}${cc}`);
    if (parsed) return posName(parsed.row, parsed.col);
  }
  const s = rawPos.trim().toUpperCase();
  if (!s) return undefined;
  const compact = /^([A-Z])\s*[-:/]?\s*0?(\d{1,2})$/.exec(s);
  if (compact) {
    const parsed = parsePos(`${compact[1]}${compact[2]}`);
    if (parsed) return posName(parsed.row, parsed.col);
  }
  if (/^__SEQ:\d{1,4}$/.test(s)) {
    return s;
  }
  if (/^\d{1,3}$/.test(s)) {
    return `__LIN:${Number(s)}`;
  }
  return undefined;
}

function allocNextId(prefix: string, usedUpper: Set<string>, counters: Map<string, number>, digits = 4): string {
  let max = counters.get(prefix) ?? 0;
  if (max === 0) {
    const pUpper = prefix.toUpperCase();
    for (const id of usedUpper) {
      if (!id.startsWith(pUpper)) continue;
      const n = Number(id.slice(pUpper.length));
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  let cand: string;
  do {
    max++;
    cand = prefix + String(max).padStart(digits, '0');
  } while (usedUpper.has(cand.toUpperCase()));
  counters.set(prefix, max);
  usedUpper.add(cand.toUpperCase());
  return cand;
}

export function inferIdPrefixFromSheet(sheet: WorkbookSheet, mapping: StockColumnMapping, takenPrefixesUpper: Set<string>): string {
  if (mapping.idCol >= 0) {
    const counts = new Map<string, number>();
    for (let r = mapping.headerRow + 1; r < sheet.grid.length; r++) {
      const v = (sheet.grid[r]?.[mapping.idCol] ?? '').trim();
      const m = /^([A-Za-z]{1,6})-?\d+$/.exec(v);
      if (m) {
        const pre = `${m[1].toUpperCase()}-`;
        counts.set(pre, (counts.get(pre) ?? 0) + 1);
      }
    }
    if (counts.size) {
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      return top;
    }
  }
  return derivePrefixFromTitle(sheet.name, takenPrefixesUpper);
}

export function parseStockTableSheet(
  sheet: WorkbookSheet,
  mapping: StockColumnMapping,
  opts: {
    collectionTitle: string;
    idPrefix: string;
    stockTypeId?: string;
    existingIdsUpper?: Set<string>;
    boxSizeOption?: BoxSizeOption;
  },
): ParsedStockTableResult {
  const { grid, merges } = sheet;
  const byCell = buildMergeLookup(merges);
  const hr = mapping.headerRow;
  const rawHeaders = grid[hr] ?? [];
  const headerLen = (() => {
    let last = -1;
    rawHeaders.forEach((h, i) => {
      if (h.trim()) last = i;
    });
    return Math.max(0, last + 1);
  })();
  const headerCols = rawHeaders.slice(0, headerLen).map((h, i) => h.trim() || `Col ${i + 1}`);
  const sheetMaxCols = Math.max(headerLen, ...grid.slice(hr + 1).map((r) => r.length));
  const prefix = sanitizeStockPrefix(opts.idPrefix || 'ST-');
  const stockTypeId = opts.stockTypeId || inferStockType(sheet.name, headerCols);
  const hasExplicitName = mapping.nameCol >= 0;
  const fallbackNameCols = hasExplicitName ? [] : chooseFallbackNameCols(headerCols, mapping);
  const allFallbackNameCols = hasExplicitName ? chooseFallbackNameCols(headerCols, mapping) : fallbackNameCols;

  // Determine how `boxCol` behaves across rows:
  // If vertical merges exist, first data row names a box, >=2 distinct markers, or >=15% rows filled, forward-fill box labels.
  let shouldForwardFillBox = false;
  if (mapping.boxCol >= 0) {
    const boxMerges = merges.some((m) => m.c1 <= mapping.boxCol && m.c2 >= mapping.boxCol && m.r2 > hr);
    const nonEmptyBoxVals = new Set<string>();
    let boxPopulated = 0;
    const dataRows = Math.max(1, grid.length - hr - 1);
    for (let r = hr + 1; r < grid.length; r++) {
      const v = (grid[r]?.[mapping.boxCol] ?? '').trim();
      if (v) {
        boxPopulated++;
        nonEmptyBoxVals.add(v.toLowerCase());
      }
    }
    const firstRowBox = hr + 1 < grid.length ? mergedValueAt(grid, byCell, hr + 1, mapping.boxCol) : '';
    shouldForwardFillBox =
      boxMerges || Boolean(firstRowBox) || nonEmptyBoxVals.size >= 2 || (boxPopulated / dataRows >= 0.15 && nonEmptyBoxVals.size >= 1);
  }

  // Output column layout
  const outColumns: string[] = ['ID'];
  if (!hasExplicitName) outColumns.push('Name');
  const colToOutIdx = new Map<number, number>();
  headerCols.forEach((h, i) => {
    if (i === mapping.idCol) return;
    if (i === mapping.boxCol || i === mapping.freezerCol || i === mapping.shelfCol || i === mapping.rackCol || i === mapping.depthCol) return;
    if (i === mapping.posCol || i === mapping.rowCol || i === mapping.colCol) return;
    if (i === mapping.collectionCol || i === mapping.typeCol) return;
    const label = i === mapping.nameCol ? 'Name' : i === mapping.notesCol ? 'Notes' : h;
    // Avoid colliding column header names (append index suffix if duplicate)
    let uniqueLabel = label;
    if (outColumns.some((c) => c.toLowerCase() === uniqueLabel.toLowerCase())) {
      uniqueLabel = `${label} 2`;
    }
    colToOutIdx.set(i, outColumns.length);
    outColumns.push(uniqueLabel);
  });
  let locationCol = outColumns.findIndex((c) => /^location$/i.test(c.trim()));
  if (locationCol < 0) {
    locationCol = outColumns.length;
    outColumns.push('Location');
  }
  let notesOutCol = outColumns.findIndex((c) => /^(?:notes?|comments?|description)$/i.test(c.trim()));
  if (notesOutCol < 0) {
    notesOutCol = outColumns.length;
    outColumns.push('Notes');
  }

  const usedIdsUpper = new Set<string>(opts.existingIdsUpper ?? []);
  const counters = new Map<string, number>();
  const parsedRows: ParsedStockRow[] = [];
  let currentBoxRaw = '';

  // Detect first box value above first empty rows if a merged/forward-filled box starts at r = hr + 1
  if (shouldForwardFillBox) {
    currentBoxRaw = 'Box 1';
    const firstBox = mergedValueAt(grid, byCell, hr + 1, mapping.boxCol);
    if (firstBox) currentBoxRaw = firstBox;
  }

  for (let r = hr + 1; r < grid.length; r++) {
    const row = grid[r] ?? [];
    if (mapping.boxCol >= 0 && shouldForwardFillBox) {
      const boxCell = mergedValueAt(grid, byCell, r, mapping.boxCol);
      if (boxCell) currentBoxRaw = boxCell;
    }

    // Check if row is a repeated header row or pure empty row (ignoring carry-forward box column)
    const nonBoxNonEmpty = row.some((v, c) => c !== mapping.boxCol && c !== mapping.collectionCol && c !== mapping.typeCol && v.trim() !== '');
    if (!nonBoxNonEmpty) continue;

    const rawId = mapping.idCol >= 0 ? (row[mapping.idCol] ?? '').trim() : '';
    const isRepeatHeader =
      rawId &&
      mapping.idCol >= 0 &&
      rawId.toLowerCase() === (headerCols[mapping.idCol] ?? '').toLowerCase() &&
      headerCols.filter((h, i) => i !== mapping.boxCol && (row[i] ?? '').trim().toLowerCase() === h.trim().toLowerCase()).length >= 2;
    if (isRepeatHeader) continue;
    if (rawId.toLowerCase() === 'xxx') continue;

    // Normalize / allocate Stock ID
    let finalId = '';
    const noteExtras: string[] = [];
    if (STOCK_ID_RE.test(rawId) && !usedIdsUpper.has(rawId.toUpperCase())) {
      finalId = rawId;
      usedIdsUpper.add(finalId.toUpperCase());
    } else {
      const mAlnum = /^([A-Za-z]{1,6})\s*[-_ ]?\s*(\d+)$/.exec(rawId);
      if (mAlnum) {
        const normalized = `${mAlnum[1].toUpperCase()}-${mAlnum[2]}`;
        if (!usedIdsUpper.has(normalized.toUpperCase())) {
          finalId = normalized;
          usedIdsUpper.add(finalId.toUpperCase());
        } else {
          finalId = allocNextId(prefix, usedIdsUpper, counters);
          noteExtras.push(`Duplicate ID: ${rawId}`);
        }
      } else if (/^\d+$/.test(rawId)) {
        const padded = `${prefix}${rawId.padStart(4, '0')}`;
        if (!usedIdsUpper.has(padded.toUpperCase())) {
          finalId = padded;
          usedIdsUpper.add(finalId.toUpperCase());
        } else {
          finalId = allocNextId(prefix, usedIdsUpper, counters);
          noteExtras.push(`Duplicate ID: ${rawId}`);
        }
      } else {
        finalId = allocNextId(prefix, usedIdsUpper, counters);
        if (rawId && !isPlaceholderValue(rawId)) noteExtras.push(`Original ID: ${rawId}`);
      }
    }

    // Build Name
    let name = hasExplicitName ? (row[mapping.nameCol] ?? '').trim() : '';
    if (!name || isPlaceholderValue(name)) {
      name = synthesizeConstructName(headerCols, row);
    }
    if (!name || isPlaceholderValue(name)) {
      const parts: string[] = [];
      for (const c of allFallbackNameCols) {
        const val = (row[c] ?? '').trim();
        if (!val || isPlaceholderValue(val)) continue;
        parts.push(val);
        if (parts.length >= 2) break;
      }
      if (!parts.length) {
        for (let c = 0; c < headerLen; c++) {
          if (c === mapping.idCol || c === mapping.boxCol || c === mapping.posCol || c === mapping.collectionCol || c === mapping.typeCol) {
            continue;
          }
          const val = (row[c] ?? '').trim();
          if (val && !isPlaceholderValue(val)) {
            parts.push(val);
            break;
          }
        }
      }
      name = parts.join(' · ') || finalId;
    }

    // Collect trailing / extra unheadered cells (after headerLen) into Notes so nothing is dropped
    for (let c = headerLen; c < sheetMaxCols; c++) {
      const extraVal = (row[c] ?? '').trim();
      if (extraVal && !isPlaceholderValue(extraVal)) noteExtras.push(extraVal);
    }

    const outValues = outColumns.map(() => '');
    outValues[0] = finalId;
    if (!hasExplicitName) outValues[1] = name;
    for (const [srcCol, dstCol] of colToOutIdx.entries()) {
      outValues[dstCol] = (row[srcCol] ?? '').trim();
    }
    const nameOutIdx = hasExplicitName ? colToOutIdx.get(mapping.nameCol) : 1;
    if (nameOutIdx !== undefined) outValues[nameOutIdx] = name;
    if (!hasExplicitName && outValues[1] !== name) outValues[1] = name;
    if (noteExtras.length) {
      outValues[notesOutCol] = [outValues[notesOutCol], ...noteExtras].filter(Boolean).join(' · ');
    }

    const posHint = parseExplicitPos(
      mapping.posCol >= 0 ? (row[mapping.posCol] ?? '') : '',
      mapping.rowCol >= 0 ? (row[mapping.rowCol] ?? '') : undefined,
      mapping.colCol >= 0 ? (row[mapping.colCol] ?? '') : undefined,
    );
    const freezerHint = mapping.freezerCol >= 0 ? mergedValueAt(grid, byCell, r, mapping.freezerCol) : '';
    const shelfHint = mapping.shelfCol >= 0 ? parseInt(mergedValueAt(grid, byCell, r, mapping.shelfCol), 10) || undefined : undefined;
    const rackHint = mapping.rackCol >= 0 ? parseInt(mergedValueAt(grid, byCell, r, mapping.rackCol), 10) || undefined : undefined;
    const depthHint = mapping.depthCol >= 0 ? parseInt(mergedValueAt(grid, byCell, r, mapping.depthCol), 10) || undefined : undefined;

    const rawBox = shouldForwardFillBox ? currentBoxRaw : '';
    parsedRows.push({
      id: finalId,
      rawId,
      name,
      values: outValues,
      rawBox,
      groupKey: rawBox || '__SHEET__',
      ...(posHint ? { posHint } : {}),
      ...(freezerHint ? { freezerHint } : {}),
      ...(shelfHint ? { shelfHint } : {}),
      ...(rackHint ? { rackHint } : {}),
      ...(depthHint ? { depthHint } : {}),
    });
  }

  // Build initial groups by raw box label, splitting oversized sequential groups into box-sized chunks
  const sizeOpt = opts.boxSizeOption ?? 'auto';
  const maxBoxCap = sizeOpt === 'auto' ? 100 : dimsForOption(sizeOpt, 0).rows * dimsForOption(sizeOpt, 0).cols;
  const rawOrder: { baseKey: string; rawBox: string; rows: ParsedStockRow[] }[] = [];
  const rawMap = new Map<string, { baseKey: string; rawBox: string; rows: ParsedStockRow[] }>();
  for (const r of parsedRows) {
    let g = rawMap.get(r.groupKey);
    if (!g) {
      g = { baseKey: r.groupKey, rawBox: r.rawBox, rows: [] };
      rawMap.set(r.groupKey, g);
      rawOrder.push(g);
    }
    g.rows.push(r);
  }

  const groups: ParsedBoxGroup[] = [];
  rawOrder.forEach((rawG) => {
    const cleaned = rawG.rawBox ? cleanBoxGroupLabel(rawG.rawBox, opts.collectionTitle) : { label: opts.collectionTitle };
    // Split if explicit non-contiguous overflow happens beyond maxBoxCap (and explicit positions aren't colliding cleanly)
    const chunks: ParsedStockRow[][] = [];
    for (let i = 0; i < rawG.rows.length; i += maxBoxCap) {
      chunks.push(rawG.rows.slice(i, i + maxBoxCap));
    }
    chunks.forEach((chunk, cIdx) => {
      const key = cIdx === 0 ? `${sheet.name}::${rawG.baseKey}` : `${sheet.name}::${rawG.baseKey}::part${cIdx + 1}`;
      const label = cIdx === 0 ? cleaned.label : `${cleaned.label} (${cIdx + 1})`;
      for (const row of chunk) row.groupKey = key;
      const hintRow = chunk.find((x) => x.freezerHint || x.shelfHint || x.rackHint || x.depthHint);
      groups.push({
        key,
        label,
        ...(cIdx === 0 && rawG.rawBox ? { rawBoxName: rawG.rawBox } : {}),
        ...(cIdx === 0 && cleaned.boxNumber !== undefined ? { boxNumber: cleaned.boxNumber } : {}),
        rows: chunk,
        recommendedSize: dimsForOption(sizeOpt, chunk.length),
        targetFreezerName: hintRow?.freezerHint || undefined,
        targetShelf: hintRow?.shelfHint,
        targetRack: hintRow?.rackHint,
        targetDepth: hintRow?.depthHint,
      });
    });
  });

  return {
    columns: outColumns,
    rows: parsedRows,
    groups,
    prefix,
    stockTypeId,
    synthesizedName: !hasExplicitName,
  };
}

// ───────────────────────────── Auto-Detection Across Sheet Modes ─────────────────────────────

function hasClearStockTableHeader(sheet: WorkbookSheet): boolean {
  for (let r = 0; r < Math.min(12, sheet.grid.length); r++) {
    const norm = (sheet.grid[r] ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean);
    if (norm.length < 3) continue;
    const bioHits = norm.filter((h) =>
      /^(?:#|id|stock\s*id|collection|type|promoter|gene|insert|tag|vector|plasmid|backbone|strain|species|resistance|bact(?:erial)?\s*(?:r|resistance)|plant\s*(?:r|resistance)|sequence|oligo|antibody)$/i.test(
        h,
      ),
    ).length;
    if (bioHits >= 2) return true;
  }
  return false;
}

export function detectSheetMode(sheet: WorkbookSheet): SheetMode {
  if (shouldSkipNonDataSheet(sheet)) return 'skip';
  const boxTable = extractBoxTableSections(sheet);
  if (boxTable && boxTable.sections.length > 0) return 'box-table';
  const wellGrids = extractBoxWellGrids(sheet);
  if (wellGrids.boxes.length > 0) return 'box-grid';
  if (hasClearStockTableHeader(sheet)) return 'stock-table';
  const sideSections = extractSideViewFreezerSections(sheet);
  if (sideSections.length > 0) return 'freezer-map';
  const frontSections = extractFrontViewFreezerSections(sheet);
  if (frontSections.length > 0) return 'freezer-map';
  return 'stock-table';
}

// ───────────────────────────── Smart Fuzzy Box Matcher ─────────────────────────────

const ROMAN_MAP: Record<string, string> = {
  i: '1',
  ii: '2',
  iii: '3',
  iv: '4',
  v: '5',
  vi: '6',
  vii: '7',
  viii: '8',
  ix: '9',
  x: '10',
};

const SYNONYM_MAP: Record<string, string[]> = {
  pentr: ['pentr', 'penter', 'entry'],
  penter: ['pentr', 'penter', 'entry'],
  entry: ['pentr', 'penter', 'entry'],
  pdest: ['pdest', 'dest'],
  dest: ['pdest', 'dest'],
  agro: ['agro', 'agrobacterium', 'agrobact'],
  agrobact: ['agro', 'agrobacterium', 'agrobact'],
  agrobacterium: ['agro', 'agrobacterium', 'agrobact'],
  pto: ['pto', 'pseudomonas'],
  pseudomonas: ['pto', 'pseudomonas'],
  ecoli: ['ecoli', 'coli'],
  coli: ['ecoli', 'coli'],
  yeast: ['yeast'],
  greengate: ['greengate'],
};

function tokenizeMatchText(text: string): { tokens: string[]; numbers: number[] } {
  const norm = text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\be\.?\s*coli\b/g, 'ecoli')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const rawTokens = norm ? norm.split(/\s+/) : [];
  const tokens: string[] = [];
  const numbers: number[] = [];
  for (const tok of rawTokens) {
    if (tok in ROMAN_MAP) {
      const n = Number(ROMAN_MAP[tok]);
      numbers.push(n);
      tokens.push(ROMAN_MAP[tok]);
      continue;
    }
    if (/^\d+$/.test(tok)) {
      numbers.push(Number(tok));
      tokens.push(tok);
      continue;
    }
    if (
      tok === 'box' ||
      tok === 'caixa' ||
      tok === 'caja' ||
      tok === 'clones' ||
      tok === 'group' ||
      tok === 'stocks' ||
      tok === 'glycerol' ||
      tok === 'glyc'
    ) {
      continue;
    }
    tokens.push(tok);
  }
  return { tokens, numbers };
}

function tokenMatchWeight(a: string, b: string): number {
  if (a === b) return 1;
  const synsA = SYNONYM_MAP[a];
  if (synsA && synsA.includes(b)) return 0.9;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return 0.8;
  return 0;
}

export function buildCandidateBoxes(existing: Freezers | undefined, drafts: AnalyzedSheet[]): CandidateBox[] {
  const out: CandidateBox[] = [];
  if (existing) {
    for (const b of existing.boxes) {
      const f = existing.freezers.find((x) => x.id === b.freezer);
      const cap = capacity(b);
      const taken = Object.keys(b.slots).length;
      out.push({
        key: b.id,
        name: b.name,
        freezerKey: b.freezer,
        freezerName: f?.name ?? 'Freezer',
        rack: rackOf(b),
        shelf: b.shelf,
        depth: b.depth ?? 1,
        rows: b.rows,
        cols: b.cols,
        freeSlots: Math.max(0, cap - taken),
        totalSlots: cap,
        isPlanned: false,
      });
    }
  }
  for (const d of drafts) {
    if (!d.enabled || (d.mode !== 'freezer-map' && d.mode !== 'box-table')) continue;
    if (d.combineSections && d.sections.length > 1) {
      let shelfOffset = 0;
      const targetFreezerName =
        d.combinedTargetFreezerId !== 'new' && existing
          ? (existing.freezers.find((x) => x.id === d.combinedTargetFreezerId)?.name ?? d.combinedFreezerName)
          : d.combinedFreezerName;
      for (const sec of d.sections) {
        for (const b of sec.boxes) {
          const rows = b.rows ?? sec.boxSize.rows;
          const cols = b.cols ?? sec.boxSize.cols;
          const cap = rows * cols;
          out.push({
            key: `planned:${b.id}`,
            name: b.name,
            freezerKey: d.combinedTargetFreezerId !== 'new' ? d.combinedTargetFreezerId : `planned-sec:${d.key}:combined`,
            freezerName: targetFreezerName,
            rack: b.rack,
            shelf: shelfOffset + b.shelf,
            depth: b.depth,
            rows,
            cols,
            freeSlots: cap,
            totalSlots: cap,
            isPlanned: true,
          });
        }
        shelfOffset += sec.shelves;
      }
    } else {
      for (const sec of d.sections) {
        const targetFreezerName =
          sec.targetFreezerId !== 'new' && existing ? (existing.freezers.find((x) => x.id === sec.targetFreezerId)?.name ?? sec.name) : sec.name;
        for (const b of sec.boxes) {
          const rows = b.rows ?? sec.boxSize.rows;
          const cols = b.cols ?? sec.boxSize.cols;
          const cap = rows * cols;
          out.push({
            key: `planned:${b.id}`,
            name: b.name,
            freezerKey: sec.targetFreezerId !== 'new' ? sec.targetFreezerId : `planned-sec:${sec.id}`,
            freezerName: targetFreezerName,
            rack: b.rack,
            shelf: b.shelf,
            depth: b.depth,
            rows,
            cols,
            freeSlots: cap,
            totalSlots: cap,
            isPlanned: true,
          });
        }
      }
    }
  }
  return out;
}

function requiredDimsForGroup(rows: ParsedStockRow[]): { rows: number; cols: number; maxLinear: number } {
  let maxRow = 0;
  let maxCol = 0;
  let maxLinear = 0;
  for (const row of rows) {
    if (!row.posHint) continue;
    if (row.posHint.startsWith('__LIN:') || row.posHint.startsWith('__SEQ:')) {
      const n = Number(row.posHint.slice(6));
      if (Number.isFinite(n) && n > maxLinear) maxLinear = n;
      continue;
    }
    const p = parsePos(row.posHint);
    if (p) {
      if (p.row + 1 > maxRow) maxRow = p.row + 1;
      if (p.col + 1 > maxCol) maxCol = p.col + 1;
    }
  }
  return { rows: maxRow, cols: maxCol, maxLinear };
}

function candFitsGroup(cand: CandidateBox, groupSize: number, req: { rows: number; cols: number; maxLinear: number }): boolean {
  const alreadyClaimed = Math.max(0, cand.totalSlots - cand.freeSlots);
  const neededCap = Math.max(groupSize, req.maxLinear);
  const canAutoExpand = cand.freeSlots === cand.totalSlots || cand.isPlanned;
  if (!canAutoExpand) {
    return cand.freeSlots >= groupSize && req.rows <= cand.rows && req.cols <= cand.cols && req.maxLinear <= cand.totalSlots;
  }
  const combinedCap = Math.max(alreadyClaimed + groupSize, neededCap);
  const fitRows = Math.max(cand.rows, req.rows);
  const fitCols = Math.max(cand.cols, req.cols);
  if (fitRows <= 26 && fitCols <= 24 && fitRows * fitCols >= combinedCap) return true;
  if (combinedCap <= 100) {
    const expRows = Math.max(fitRows, 10);
    const expCols = Math.max(fitCols, 10);
    return expRows <= 26 && expCols <= 24 && expRows * expCols >= combinedCap;
  }
  return false;
}

export function suggestBoxTargets(
  sheet: AnalyzedSheet,
  candidates: CandidateBox[],
  reservedTargets = new Set<string>(),
): Record<string, BoxTargetAssignment> {
  const assignments: Record<string, BoxTargetAssignment> = {};
  const usedInSheet = new Set<string>();
  const groupCount = sheet.parsedStocks.groups.length;
  const sheetInfo = tokenizeMatchText(`${sheet.collectionTitle} ${sheet.sheetName}`);

  for (const g of sheet.parsedStocks.groups) {
    const grpInfo = tokenizeMatchText(`${sheet.collectionTitle} ${g.label}`);
    const grpNumber = g.boxNumber;
    const isUnnumberedMultiGroup = grpNumber === undefined && groupCount > 1;
    const explicitDims = requiredDimsForGroup(g.rows);
    const rawGroupNorm = normBoxKey(g.rawBoxName ?? '');
    const labelNorm = normBoxKey(g.label);

    let best: { cand: CandidateBox; score: number } | null = null;
    for (const cand of candidates) {
      if (usedInSheet.has(cand.key)) continue;
      // Exact coordinate hints win immediately if free capacity & explicit wells fit
      if (
        g.targetRack &&
        g.targetShelf &&
        cand.rack === g.targetRack &&
        cand.shelf === g.targetShelf &&
        (!g.targetDepth || cand.depth === g.targetDepth) &&
        (!g.targetFreezerName || cand.freezerName.toLowerCase().includes(g.targetFreezerName.toLowerCase())) &&
        candFitsGroup(cand, g.rows.length, explicitDims)
      ) {
        best = { cand, score: 100 };
        break;
      }

      // Exact normalized box-name match (handles generic "Box 1" / "Box 2" and exact template names cleanly)
      const candNorm = normBoxKey(cand.name);
      if (candNorm && ((rawGroupNorm && candNorm === rawGroupNorm) || (labelNorm && candNorm === labelNorm))) {
        if (candFitsGroup(cand, g.rows.length, explicitDims)) {
          const freezerMatch = !g.targetFreezerName || cand.freezerName.toLowerCase().includes(g.targetFreezerName.toLowerCase());
          const exactScore = freezerMatch ? 95 : 85;
          if (!best || exactScore > best.score) {
            best = { cand, score: exactScore };
          }
        }
        continue;
      }

      if (reservedTargets.has(cand.key)) continue;

      const candInfo = tokenizeMatchText(cand.name);
      // Number matching rule: if group specifies a box number (e.g. Box 3) and candidate also has numbers, require overlap.
      if (grpNumber !== undefined && candInfo.numbers.length > 0 && !candInfo.numbers.includes(grpNumber)) {
        continue;
      }
      // If group has a number >= 2 and candidate has NO numbers at all, penalize unless exact biological name match
      let score = 0;
      const nonNumGroup = grpInfo.tokens.filter((t) => !/^\d+$/.test(t));
      const nonNumCand = candInfo.tokens.filter((t) => !/^\d+$/.test(t));
      if (!nonNumGroup.length || !nonNumCand.length) continue;

      let matchedWeight = 0;
      for (const gt of nonNumGroup) {
        let maxW = 0;
        for (const ct of nonNumCand) {
          maxW = Math.max(maxW, tokenMatchWeight(gt, ct));
        }
        matchedWeight += maxW;
      }
      if (matchedWeight === 0) continue;

      score += matchedWeight * 3;
      // Bonus if the sheet stem tokens specifically match candidate tokens, or if the explicit box label matches the candidate directly.
      const sheetHits = sheetInfo.tokens.filter((t) => nonNumCand.some((ct) => tokenMatchWeight(t, ct) > 0)).length;
      const labelNonNum = tokenizeMatchText(g.label).tokens.filter((t) => !/^\d+$/.test(t));
      const exactLabelMatch = g.label.trim().toLowerCase() === cand.name.trim().toLowerCase();
      const labelHitsOnCand = nonNumCand.filter((ct) => labelNonNum.some((lt) => tokenMatchWeight(lt, ct) > 0)).length;
      const strongLabelMatch = exactLabelMatch || (labelHitsOnCand >= 2 && labelHitsOnCand === nonNumCand.length);
      if (sheetHits === 0 && !strongLabelMatch) continue;
      score += sheetHits * 2 + (strongLabelMatch ? labelHitsOnCand * 2 + 2 : 0);

      if (grpNumber !== undefined && candInfo.numbers.includes(grpNumber)) {
        score += 5;
      } else if (grpNumber === undefined && isUnnumberedMultiGroup) {
        // Tie-break by small positive capacity fit
        score += 0.5;
      } else if (grpNumber !== undefined && candInfo.numbers.length === 0) {
        // Group asks for e.g. Box 1 and candidate is unnumbered ('Entry clone' vs 'pENTR clones EE III')
        score += grpNumber === 1 ? 1.5 : -2;
      }

      if (!candFitsGroup(cand, g.rows.length, explicitDims)) continue;

      if (score >= 4.5 && (!best || score > best.score)) {
        best = { cand, score };
      }
    }

    if (best) {
      usedInSheet.add(best.cand.key);
      assignments[g.key] = { groupKey: g.key, target: best.cand.key, newBoxName: g.label };
    } else {
      assignments[g.key] = { groupKey: g.key, target: 'new', newBoxName: g.label };
    }
  }

  return assignments;
}

function pickDominantType(counts: Map<string, number>): string | undefined {
  let bestType: string | undefined;
  let bestCount = 0;
  for (const [tid, cnt] of counts.entries()) {
    if (cnt > bestCount) {
      bestCount = cnt;
      bestType = tid;
    }
  }
  return bestType;
}

export function analyzeWorkbookSheets(
  sheets: WorkbookSheet[],
  existingFreezers?: Freezers,
  docs: Record<string, DocMeta> = getState().docs,
): AnalyzedSheet[] {
  const existingCollections = Object.values(docs).filter((d) => d.kind === 'stocks');
  const takenPrefixes = new Set<string>(existingCollections.map((d) => String(d.extra.prefix ?? '').toUpperCase()).filter(Boolean));
  const existingById = new Map<string, { path: string; id: string; name: string }>();
  for (const d of existingCollections) {
    for (const s of d.stockItems ?? []) existingById.set(s.id.toUpperCase(), { path: d.path, id: s.id, name: s.name });
  }

  const initialMeta = sheets.map((sheet) => {
    const mode = detectSheetMode(sheet);
    const sections = mode === 'freezer-map' || mode === 'box-table' ? extractFreezerSections(sheet) : [];
    return { sheet, mode, sections };
  });
  const primaryFreezerName = initialMeta.find((m) => m.sections.length > 0 && m.sections[0].name.trim())?.sections[0].name.trim() || '';

  const drafts: AnalyzedSheet[] = [];

  initialMeta.forEach(({ sheet, mode, sections }, idx) => {
    const enabled = mode !== 'skip';

    if (mode !== 'stock-table') {
      const mapping = detectStockMapping(sheet);
      const stockTypeId = inferStockType(sheet.name, sheet.grid[mapping.headerRow] ?? []);
      const idPrefix = inferIdPrefixFromSheet(sheet, mapping, takenPrefixes);
      takenPrefixes.add(idPrefix.toUpperCase());
      const parsedStocks: ParsedStockTableResult =
        mode === 'box-grid'
          ? boxGridToParsedStocks(sheet, extractBoxWellGrids(sheet), idPrefix, existingById)
          : {
              columns: ['ID', 'Name', 'Location', 'Notes'],
              rows: [],
              groups: [],
              prefix: idPrefix,
              stockTypeId,
              synthesizedName: false,
            };
      const totalBoxes = sections.reduce((sum, s) => sum + s.boxes.length, 0);
      drafts.push({
        key: `${sheet.fileName}::${sheet.name}::${idx}`,
        fileName: sheet.fileName,
        sheetName: sheet.name,
        sheet,
        enabled,
        detectedMode: mode,
        mode,
        rowCount: mode === 'freezer-map' || mode === 'box-table' ? totalBoxes : parsedStocks.rows.length,
        sections,
        combineSections: false,
        combinedFreezerName: sheet.name,
        combinedFreezerTemp: sections[0]?.temp ?? inferTemperature([sheet.name, sheet.fileName]),
        combinedTargetFreezerId: 'new',
        collectionTitle: sheet.name,
        targetCollectionPath: 'new',
        stockTypeId: parsedStocks.stockTypeId,
        idPrefix: parsedStocks.prefix,
        mapping,
        parsedStocks,
        placeInFreezers: parsedStocks.rows.length > 0,
        targetFreezerKey: 'auto-new',
        boxSizeOption: 'auto',
        boxAssignments: {},
      });
      return;
    }

    // Stock-table: inspect Collection & Type columns to split multi-collection sheets cleanly
    const mapping = detectStockMapping(sheet);
    const byCell = buildMergeLookup(sheet.merges);
    const hr = mapping.headerRow;
    const rawHeaders = sheet.grid[hr] ?? [];
    const headerLen = (() => {
      let last = -1;
      rawHeaders.forEach((h, i) => {
        if (h.trim()) last = i;
      });
      return Math.max(0, last + 1);
    })();
    const headerCols = rawHeaders.slice(0, headerLen).map((h, i) => h.trim() || `Col ${i + 1}`);
    const colCol = mapping.collectionCol ?? -1;
    const typeCol = mapping.typeCol ?? -1;
    const hasBoxCol = mapping.boxCol >= 0;

    let shouldForwardFillBox = false;
    if (hasBoxCol) {
      const boxMerges = sheet.merges.some((m) => m.c1 <= mapping.boxCol && m.c2 >= mapping.boxCol && m.r2 > hr);
      const nonEmptyBoxVals = new Set<string>();
      let boxPopulated = 0;
      const dataRows = Math.max(1, sheet.grid.length - hr - 1);
      for (let r = hr + 1; r < sheet.grid.length; r++) {
        const v = (sheet.grid[r]?.[mapping.boxCol] ?? '').trim();
        if (v) {
          boxPopulated++;
          nonEmptyBoxVals.add(v.toLowerCase());
        }
      }
      const firstRowBox = hr + 1 < sheet.grid.length ? mergedValueAt(sheet.grid, byCell, hr + 1, mapping.boxCol) : '';
      shouldForwardFillBox =
        boxMerges || Boolean(firstRowBox) || nonEmptyBoxVals.size >= 2 || (boxPopulated / dataRows >= 0.15 && nonEmptyBoxVals.size >= 1);
    }

    interface Bucket {
      normKey: string;
      title: string;
      hasExplicitName: boolean;
      rows: string[][];
      rowSeqMeta: { seqInBox: number; boxNorm: string }[];
      typeCounts: Map<string, number>;
    }
    const buckets: Bucket[] = [];
    const bucketByKey = new Map<string, Bucket>();
    const boxSeqCounter = new Map<string, number>();
    const bucketsPerBox = new Map<string, Set<string>>();
    const boxesWithExplicitWells = new Set<string>();
    let curBox = shouldForwardFillBox ? mergedValueAt(sheet.grid, byCell, hr + 1, mapping.boxCol) || 'Box 1' : '';
    let curCol = '';

    for (let r = hr + 1; r < sheet.grid.length; r++) {
      const row = sheet.grid[r] ?? [];
      if (hasBoxCol && shouldForwardFillBox) {
        const bVal = mergedValueAt(sheet.grid, byCell, r, mapping.boxCol);
        if (bVal) curBox = bVal;
      }
      if (colCol >= 0) {
        const cVal = mergedValueAt(sheet.grid, byCell, r, colCol);
        if (cVal) curCol = cVal;
      }
      const hasData = row.some((v, c) => c !== mapping.boxCol && c !== colCol && c !== typeCol && v.trim() !== '');
      if (!hasData) continue;

      const rawId = mapping.idCol >= 0 ? (row[mapping.idCol] ?? '').trim() : '';
      const isRepeatHeader =
        rawId &&
        mapping.idCol >= 0 &&
        rawId.toLowerCase() === (headerCols[mapping.idCol] ?? '').toLowerCase() &&
        headerCols.filter((h, i) => i !== mapping.boxCol && (row[i] ?? '').trim().toLowerCase() === h.trim().toLowerCase()).length >= 2;
      if (isRepeatHeader || rawId.toLowerCase() === 'xxx') continue;

      const colTitle = curCol.trim();
      const normKey = colTitle ? colTitle.toLowerCase() : '__DEFAULT__';
      let bucket = bucketByKey.get(normKey);
      if (!bucket) {
        bucket = {
          normKey,
          title: colTitle,
          hasExplicitName: Boolean(colTitle),
          rows: [],
          rowSeqMeta: [],
          typeCounts: new Map(),
        };
        bucketByKey.set(normKey, bucket);
        buckets.push(bucket);
      }
      const rowCopy = [...row];
      if (hasBoxCol && shouldForwardFillBox && curBox) rowCopy[mapping.boxCol] = curBox;
      for (const hc of [mapping.freezerCol, mapping.shelfCol, mapping.rackCol, mapping.depthCol]) {
        if (hc >= 0) {
          const mv = mergedValueAt(sheet.grid, byCell, r, hc);
          if (mv) rowCopy[hc] = mv;
        }
      }
      const rowBoxLabel = hasBoxCol && shouldForwardFillBox ? (rowCopy[mapping.boxCol] ?? '').trim() || curBox : '';
      const boxNorm = rowBoxLabel ? normBoxKey(rowBoxLabel) : '__SHEET__';
      const seqInBox = (boxSeqCounter.get(boxNorm) ?? 0) + 1;
      boxSeqCounter.set(boxNorm, seqInBox);
      let boxBucketSet = bucketsPerBox.get(boxNorm);
      if (!boxBucketSet) {
        boxBucketSet = new Set<string>();
        bucketsPerBox.set(boxNorm, boxBucketSet);
      }
      boxBucketSet.add(normKey);
      if (
        (mapping.posCol >= 0 && (rowCopy[mapping.posCol] ?? '').trim() !== '') ||
        (mapping.rowCol >= 0 && (rowCopy[mapping.rowCol] ?? '').trim() !== '') ||
        (mapping.colCol >= 0 && (rowCopy[mapping.colCol] ?? '').trim() !== '')
      ) {
        boxesWithExplicitWells.add(boxNorm);
      }

      bucket.rows.push(rowCopy);
      bucket.rowSeqMeta.push({ seqInBox, boxNorm });

      if (typeCol >= 0) {
        const explicitT = parseExplicitStockType(mergedValueAt(sheet.grid, byCell, r, typeCol));
        if (explicitT) bucket.typeCounts.set(explicitT, (bucket.typeCounts.get(explicitT) ?? 0) + 1);
      }
    }

    const defaultTitle = GENERIC_STOCK_SHEET_RE.test(sheet.name.trim()) && primaryFreezerName ? `${primaryFreezerName} Stocks` : sheet.name;

    if (buckets.length >= 2) {
      const headerWidth = Math.max(headerLen, sheet.grid[hr]?.length ?? 0);
      const headerSlice = (sheet.grid[hr] ?? []).slice(0, headerWidth);
      buckets.forEach((b, bi) => {
        const colTitle = b.hasExplicitName ? b.title : defaultTitle;
        const hasSharedBoxSeq = b.rowSeqMeta.some((m) => (bucketsPerBox.get(m.boxNorm)?.size ?? 0) >= 2 && !boxesWithExplicitWells.has(m.boxNorm));
        let virtualHeader = headerSlice;
        let virtualRows = b.rows;
        if (hasSharedBoxSeq) {
          if (mapping.posCol >= 0) {
            virtualRows = b.rows.map((rCopy, ri) => {
              const meta = b.rowSeqMeta[ri];
              if ((bucketsPerBox.get(meta.boxNorm)?.size ?? 0) < 2 || boxesWithExplicitWells.has(meta.boxNorm)) return rCopy;
              const padded = [...rCopy];
              while (padded.length <= mapping.posCol) padded.push('');
              padded[mapping.posCol] = `__SEQ:${meta.seqInBox}`;
              return padded;
            });
          } else {
            virtualHeader = [...headerSlice];
            while (virtualHeader.length < headerWidth) virtualHeader.push('');
            virtualHeader.push('Position (optional)');
            virtualRows = b.rows.map((rCopy, ri) => {
              const meta = b.rowSeqMeta[ri];
              const token =
                (bucketsPerBox.get(meta.boxNorm)?.size ?? 0) >= 2 && !boxesWithExplicitWells.has(meta.boxNorm) ? `__SEQ:${meta.seqInBox}` : '';
              const head = rCopy.slice(0, headerWidth);
              while (head.length < headerWidth) head.push('');
              const tail = rCopy.slice(headerWidth);
              return [...head, token, ...tail];
            });
          }
        }
        const virtualSheet: WorkbookSheet = {
          fileName: sheet.fileName,
          name: colTitle,
          grid: [virtualHeader, ...virtualRows],
          merges: [],
        };
        const virtualMapping = detectStockMapping(virtualSheet, 0);
        const explicitTypeId = pickDominantType(b.typeCounts);
        const stockTypeId = explicitTypeId || inferStockType(colTitle, headerSlice);
        const idPrefix = inferIdPrefixFromSheet(virtualSheet, virtualMapping, takenPrefixes);
        takenPrefixes.add(idPrefix.toUpperCase());
        const parsedStocks = parseStockTableSheet(virtualSheet, virtualMapping, {
          collectionTitle: colTitle,
          idPrefix,
          stockTypeId,
          boxSizeOption: 'auto',
        });
        drafts.push({
          key: `${sheet.fileName}::${sheet.name}::${idx}::${bi}`,
          fileName: sheet.fileName,
          sheetName: `${sheet.name} · ${colTitle}`,
          sheet: virtualSheet,
          enabled,
          detectedMode: mode,
          mode,
          rowCount: parsedStocks.rows.length,
          sections: [],
          combineSections: false,
          combinedFreezerName: colTitle,
          combinedFreezerTemp: inferTemperature([sheet.name, sheet.fileName]),
          combinedTargetFreezerId: 'new',
          collectionTitle: colTitle,
          targetCollectionPath: 'new',
          stockTypeId: parsedStocks.stockTypeId,
          idPrefix: parsedStocks.prefix,
          mapping: virtualMapping,
          parsedStocks,
          placeInFreezers: parsedStocks.rows.length > 0,
          targetFreezerKey: 'auto-new',
          boxSizeOption: 'auto',
          boxAssignments: {},
        });
      });
      return;
    }

    const singleBucket = buckets[0];
    const singleTitle = singleBucket?.hasExplicitName ? singleBucket.title : defaultTitle;
    const explicitTypeId = singleBucket ? pickDominantType(singleBucket.typeCounts) : undefined;
    const stockTypeId = explicitTypeId || inferStockType(singleTitle, sheet.grid[hr] ?? []);
    const idPrefix = inferIdPrefixFromSheet(sheet, mapping, takenPrefixes);
    takenPrefixes.add(idPrefix.toUpperCase());
    const parsedStocks = parseStockTableSheet(sheet, mapping, {
      collectionTitle: singleTitle,
      idPrefix,
      stockTypeId,
      boxSizeOption: 'auto',
    });
    drafts.push({
      key: `${sheet.fileName}::${sheet.name}::${idx}`,
      fileName: sheet.fileName,
      sheetName: sheet.name,
      sheet,
      enabled,
      detectedMode: mode,
      mode,
      rowCount: parsedStocks.rows.length,
      sections: [],
      combineSections: false,
      combinedFreezerName: sheet.name,
      combinedFreezerTemp: inferTemperature([sheet.name, sheet.fileName]),
      combinedTargetFreezerId: 'new',
      collectionTitle: singleTitle,
      targetCollectionPath: 'new',
      stockTypeId: parsedStocks.stockTypeId,
      idPrefix: parsedStocks.prefix,
      mapping,
      parsedStocks,
      placeInFreezers: parsedStocks.rows.length > 0,
      targetFreezerKey: 'auto-new',
      boxSizeOption: 'auto',
      boxAssignments: {},
    });
  });

  // Run fuzzy box matching across all active stock sheets against existing + planned boxes
  const candidates = buildCandidateBoxes(existingFreezers, drafts);
  const reservedTargets = new Set<string>();
  for (const d of drafts) {
    if (d.mode === 'stock-table' || d.mode === 'box-grid') {
      d.boxAssignments = suggestBoxTargets(d, candidates, reservedTargets);
      for (const a of Object.values(d.boxAssignments)) {
        if (a.target !== 'new' && a.target !== 'skip') {
          reservedTargets.add(a.target);
          const g = d.parsedStocks.groups.find((x) => x.key === a.groupKey);
          const cand = candidates.find((c) => c.key === a.target);
          if (cand && g) {
            cand.freeSlots = Math.max(0, cand.freeSlots - g.rows.length);
          }
        }
      }
      // If a matched candidate lives inside a specific freezer, point targetFreezerKey there for any unmatched boxes
      const firstMatched = Object.values(d.boxAssignments).find((a) => a.target !== 'new' && a.target !== 'skip');
      if (firstMatched) {
        const cand = candidates.find((c) => c.key === firstMatched.target);
        if (cand) d.targetFreezerKey = cand.freezerKey;
      }
    }
  }

  return drafts;
}

export function rebuildAnalyzedSheetStocks(
  draft: AnalyzedSheet,
  patch: Partial<Pick<AnalyzedSheet, 'mode' | 'collectionTitle' | 'idPrefix' | 'stockTypeId' | 'mapping' | 'boxSizeOption' | 'targetCollectionPath'>>,
  docs: Record<string, DocMeta> = getState().docs,
): AnalyzedSheet {
  const next = { ...draft, ...patch };
  if (patch.mode && patch.mode !== draft.mode) {
    if (patch.mode === 'freezer-map' || patch.mode === 'box-table') {
      const secs = extractFreezerSections(next.sheet);
      next.sections = secs;
      next.rowCount = secs.reduce((sum, s) => sum + s.boxes.length, 0);
      next.combinedFreezerTemp = secs[0]?.temp ?? next.combinedFreezerTemp;
      return next;
    }
  }
  if (next.mode === 'box-grid') {
    const existingById = new Map<string, { path: string; id: string; name: string }>();
    for (const d of Object.values(docs)) {
      if (d.kind !== 'stocks') continue;
      for (const item of d.stockItems ?? []) existingById.set(item.id.toUpperCase(), { path: d.path, id: item.id, name: item.name });
    }
    const wellGrid = extractBoxWellGrids(next.sheet);
    const parsedStocks = boxGridToParsedStocks(next.sheet, wellGrid, sanitizeStockPrefix(next.idPrefix), existingById);
    next.parsedStocks = parsedStocks;
    next.rowCount = parsedStocks.rows.length;
    return next;
  }
  if (next.mode === 'stock-table') {
    const existingIdsUpper = new Set<string>();
    if (next.targetCollectionPath !== 'new') {
      const targetDoc = docs[next.targetCollectionPath];
      for (const item of targetDoc?.stockItems ?? []) existingIdsUpper.add(item.id.toUpperCase());
    }
    const parsedStocks = parseStockTableSheet(next.sheet, next.mapping, {
      collectionTitle: next.collectionTitle,
      idPrefix: next.idPrefix,
      stockTypeId: next.stockTypeId,
      existingIdsUpper,
      boxSizeOption: next.boxSizeOption,
    });
    next.parsedStocks = parsedStocks;
    next.rowCount = parsedStocks.rows.length;
    // Re-preserve existing assignment choices by matching keys where possible
    const preserved: Record<string, BoxTargetAssignment> = {};
    for (const g of parsedStocks.groups) {
      preserved[g.key] = next.boxAssignments[g.key] ?? { groupKey: g.key, target: 'new', newBoxName: g.label };
    }
    next.boxAssignments = preserved;
  }
  return next;
}

// ───────────────────────────── Batch Execution ─────────────────────────────

export interface ExecuteImportOptions {
  drafts: AnalyzedSheet[];
  freezerSpace?: string;
}

export async function executeFreezerImport(opts: ExecuteImportOptions): Promise<ImportSummary> {
  const space = opts.freezerSpace ?? '';
  const active = opts.drafts.filter((d) => d.enabled && d.mode !== 'skip');
  const summary: ImportSummary = {
    freezersCreated: 0,
    freezersUpdated: 0,
    boxesCreated: 0,
    collectionsCreated: 0,
    collectionsUpdated: 0,
    stocksImported: 0,
    tubesPlaced: 0,
    tubesSkipped: 0,
    collectionPaths: [],
  };

  // Phase 1: Collect freezer & box structure changes + map planned box keys to real IDs
  const plannedFreezerMap = new Map<string, string>(); // 'planned-sec:...' -> real freezer id
  const plannedBoxMap = new Map<string, { boxId: string; boxName: string; freezerKey: string }>(); // 'planned:<spec.id>' -> real box
  const stockBoxSpecsToCreate: {
    groupKey: string;
    name: string;
    freezerKey: string;
    dims: BoxDims;
    boxId: string;
    rack?: number;
    shelf?: number;
    depth?: number;
  }[] = [];

  const currentFreezers: Freezers = useFreezers.getState()[space] ?? { version: 1, freezers: [], boxes: [] };
  const resolvedBoxObjByKey = new Map<string, { id: string; name: string; rows: number; cols: number }>();

  for (const b of currentFreezers.boxes) {
    resolvedBoxObjByKey.set(b.id, { id: b.id, name: b.name, rows: b.rows, cols: b.cols });
  }

  // Assign deterministic new IDs to all planned freezers/boxes from freezer-map / box-table sheets
  for (const d of active) {
    if (d.mode !== 'freezer-map' && d.mode !== 'box-table') continue;
    if (d.combineSections && d.sections.length > 1) {
      const fId = d.combinedTargetFreezerId !== 'new' ? d.combinedTargetFreezerId : newFreezerId('f');
      plannedFreezerMap.set(`planned-sec:${d.key}:combined`, fId);
      for (const sec of d.sections) {
        for (const spec of sec.boxes) {
          const bId = newFreezerId('b');
          const rows = spec.rows ?? sec.boxSize.rows;
          const cols = spec.cols ?? sec.boxSize.cols;
          plannedBoxMap.set(`planned:${spec.id}`, { boxId: bId, boxName: spec.name, freezerKey: fId });
          resolvedBoxObjByKey.set(`planned:${spec.id}`, { id: bId, name: spec.name, rows, cols });
        }
      }
    } else {
      for (const sec of d.sections) {
        const fId = sec.targetFreezerId !== 'new' ? sec.targetFreezerId : newFreezerId('f');
        plannedFreezerMap.set(`planned-sec:${sec.id}`, fId);
        for (const spec of sec.boxes) {
          const bId = newFreezerId('b');
          const rows = spec.rows ?? sec.boxSize.rows;
          const cols = spec.cols ?? sec.boxSize.cols;
          plannedBoxMap.set(`planned:${spec.id}`, { boxId: bId, boxName: spec.name, freezerKey: fId });
          resolvedBoxObjByKey.set(`planned:${spec.id}`, { id: bId, name: spec.name, rows, cols });
        }
      }
    }
  }

  // Prepare extra boxes needed when stock groups create new boxes
  let fallbackNewFreezerId = '';
  const needsFallbackFreezer = () => {
    if (!fallbackNewFreezerId) fallbackNewFreezerId = newFreezerId('f');
    return fallbackNewFreezerId;
  };

  for (const d of active) {
    if ((d.mode !== 'stock-table' && d.mode !== 'box-grid') || !d.placeInFreezers) continue;
    for (const g of d.parsedStocks.groups) {
      if (!g.rows.length) continue;
      const assign = d.boxAssignments[g.key] ?? { groupKey: g.key, target: 'new', newBoxName: g.label };
      if (assign.target === 'skip') continue;
      if (assign.target === 'new' || !resolvedBoxObjByKey.has(assign.target)) {
        const bId = newFreezerId('b');
        let fKey = d.targetFreezerKey;
        if (fKey === 'auto-new') {
          fKey = currentFreezers.freezers[0]?.id ?? plannedFreezerMap.values().next().value ?? needsFallbackFreezer();
        } else if (fKey.startsWith('planned-sec:')) {
          fKey = plannedFreezerMap.get(fKey) ?? needsFallbackFreezer();
        }
        const name = assign.newBoxName.trim() || g.label;
        const baseDims = dimsForOption(d.boxSizeOption, g.rows.length);
        const reqDims = requiredDimsForGroup(g.rows);
        const dims =
          d.boxSizeOption === 'auto'
            ? {
                rows: Math.max(baseDims.rows, reqDims.rows, reqDims.maxLinear > 81 && reqDims.maxLinear <= 100 ? 10 : baseDims.rows),
                cols: Math.max(baseDims.cols, reqDims.cols, reqDims.maxLinear > 81 && reqDims.maxLinear <= 100 ? 10 : baseDims.cols),
              }
            : baseDims;
        stockBoxSpecsToCreate.push({
          groupKey: g.key,
          name,
          freezerKey: fKey,
          dims,
          boxId: bId,
          rack: g.targetRack,
          shelf: g.targetShelf,
          depth: g.targetDepth,
        });
        resolvedBoxObjByKey.set(`new:${g.key}`, { id: bId, name, rows: dims.rows, cols: dims.cols });
        assign.target = `new:${g.key}`;
        d.boxAssignments[g.key] = assign;
      }
    }
  }

  // Phase 2: Pre-compute exact tube placements for each group so Location column is written in 1 pass
  interface PendingPlacement {
    boxId: string;
    boxName: string;
    pos: string;
    colKey: string; // index into placementsByCol, or '' if direct existingStockPath
    directColPath?: string;
    stockId: string;
  }
  const placementsByCol: {
    draft: AnalyzedSheet;
    table: StockTable;
    existingPath: string | null;
    newRowsCount: number;
    pending: PendingPlacement[];
  }[] = [];
  const directPlacements: PendingPlacement[] = [];

  // Track occupied wells virtually across existing + newly created placements
  const occupiedByBoxId = new Map<string, Set<string>>();
  const initialOccupiedByBoxId = new Map<string, Set<string>>();
  const initialFreeOrderByBoxId = new Map<string, string[]>();
  const nextSeqByBoxId = new Map<string, number>();
  for (const b of currentFreezers.boxes) {
    const initSet = new Set(Object.keys(b.slots));
    occupiedByBoxId.set(b.id, new Set(initSet));
    initialOccupiedByBoxId.set(b.id, initSet);
  }

  // Pre-expand empty / planned boxes using combined rows across all active drafts targeting each box
  const combinedRowsByBoxTarget = new Map<string, ParsedStockRow[]>();
  for (const d of active) {
    if ((d.mode !== 'stock-table' && d.mode !== 'box-grid') || !d.placeInFreezers) continue;
    for (const g of d.parsedStocks.groups) {
      if (!g.rows.length) continue;
      const assign = d.boxAssignments[g.key];
      if (!assign || assign.target === 'skip') continue;
      const list = combinedRowsByBoxTarget.get(assign.target) ?? [];
      list.push(...g.rows);
      combinedRowsByBoxTarget.set(assign.target, list);
    }
  }
  for (const [targetKey, allRows] of combinedRowsByBoxTarget.entries()) {
    const boxMeta = resolvedBoxObjByKey.get(targetKey);
    if (!boxMeta) continue;
    const initialOccupied = initialOccupiedByBoxId.get(boxMeta.id)?.size ?? 0;
    if (initialOccupied > 0) continue;
    const reqDims = requiredDimsForGroup(allRows);
    if (reqDims.rows > boxMeta.rows || reqDims.cols > boxMeta.cols) {
      boxMeta.rows = Math.max(boxMeta.rows, reqDims.rows);
      boxMeta.cols = Math.max(boxMeta.cols, reqDims.cols);
    }
    const neededCap = Math.max(allRows.length, reqDims.maxLinear);
    if (boxMeta.rows * boxMeta.cols < neededCap && neededCap <= 100) {
      boxMeta.rows = Math.max(boxMeta.rows, 10);
      boxMeta.cols = Math.max(boxMeta.cols, 10);
    }
  }

  const getInitialFreeOrder = (boxMeta: { id: string; rows: number; cols: number }): string[] => {
    let cached = initialFreeOrderByBoxId.get(boxMeta.id);
    if (cached) return cached;
    const initTaken = initialOccupiedByBoxId.get(boxMeta.id);
    cached = [];
    for (let rr = 0; rr < boxMeta.rows; rr++) {
      for (let cc = 0; cc < boxMeta.cols; cc++) {
        const p = posName(rr, cc);
        if (!initTaken?.has(p)) cached.push(p);
      }
    }
    initialFreeOrderByBoxId.set(boxMeta.id, cached);
    return cached;
  };

  for (const d of active) {
    if (d.mode !== 'stock-table' && d.mode !== 'box-grid') continue;
    const { parsedStocks } = d;
    if (!parsedStocks.rows.length) continue;

    const existingDoc = d.targetCollectionPath !== 'new' ? getState().docs[d.targetCollectionPath] : undefined;
    let baseTable: StockTable;
    let mergeCols = [...parsedStocks.columns];
    let locationColIdx = mergeCols.findIndex((c) => /^location$/i.test(c.trim()));

    if (existingDoc) {
      const body = await getState().vault!.readText(existingDoc.path);
      baseTable = parseStockTable(body, stockType(String(existingDoc.extra.stock ?? '')).columns);
      mergeCols = [...baseTable.columns];
      for (const col of parsedStocks.columns) {
        if (!mergeCols.some((c) => c.trim().toLowerCase() === col.trim().toLowerCase())) mergeCols.push(col);
      }
      locationColIdx = mergeCols.findIndex((c) => /^location$/i.test(c.trim()));
      if (locationColIdx < 0) {
        locationColIdx = mergeCols.length;
        mergeCols.push('Location');
      }
    } else {
      baseTable = { columns: mergeCols, rows: [], before: '', after: '' };
    }

    const colPlanIndex = String(placementsByCol.length);
    const pending: PendingPlacement[] = [];
    const newRows: string[][] = [];

    for (const r of parsedStocks.rows) {
      const outRow = mergeCols.map((colName) => {
        const srcIdx = parsedStocks.columns.findIndex((c) => c.trim().toLowerCase() === colName.trim().toLowerCase());
        return srcIdx >= 0 ? (r.values[srcIdx] ?? '') : '';
      });

      if (d.placeInFreezers) {
        const assign = d.boxAssignments[r.groupKey];
        if (assign && assign.target !== 'skip') {
          const boxMeta = resolvedBoxObjByKey.get(assign.target);
          if (boxMeta) {
            let taken = occupiedByBoxId.get(boxMeta.id);
            if (!taken) {
              taken = new Set<string>();
              occupiedByBoxId.set(boxMeta.id, taken);
            }
            let chosenPos: string | null = null;
            if (r.posHint) {
              if (r.posHint.startsWith('__SEQ:')) {
                const seqIdx = Number(r.posHint.slice(6)) - 1;
                const freeOrder = getInitialFreeOrder(boxMeta);
                const candidatePos = seqIdx >= 0 && seqIdx < freeOrder.length ? freeOrder[seqIdx] : undefined;
                if (candidatePos && !taken.has(candidatePos)) {
                  chosenPos = candidatePos;
                  const parsed = parsePos(candidatePos);
                  if (parsed) {
                    const linIdx = parsed.row * boxMeta.cols + parsed.col;
                    nextSeqByBoxId.set(boxMeta.id, Math.max(nextSeqByBoxId.get(boxMeta.id) ?? 0, linIdx + 1));
                  }
                }
              } else if (r.posHint.startsWith('__LIN:')) {
                const idx = Number(r.posHint.slice(6)) - 1;
                if (idx >= 0 && idx < boxMeta.rows * boxMeta.cols) {
                  const candidatePos = posName(Math.floor(idx / boxMeta.cols), idx % boxMeta.cols);
                  if (!taken.has(candidatePos)) {
                    chosenPos = candidatePos;
                    nextSeqByBoxId.set(boxMeta.id, Math.max(nextSeqByBoxId.get(boxMeta.id) ?? 0, idx + 1));
                  }
                }
              } else {
                const parsed = parsePos(r.posHint);
                if (parsed && parsed.row < boxMeta.rows && parsed.col < boxMeta.cols) {
                  const candidatePos = posName(parsed.row, parsed.col);
                  if (!taken.has(candidatePos)) {
                    chosenPos = candidatePos;
                    const linIdx = parsed.row * boxMeta.cols + parsed.col;
                    nextSeqByBoxId.set(boxMeta.id, Math.max(nextSeqByBoxId.get(boxMeta.id) ?? 0, linIdx + 1));
                  }
                }
              }
            }
            if (!chosenPos) {
              const totalCells = boxMeta.rows * boxMeta.cols;
              const startIdx = Math.min(totalCells, Math.max(0, nextSeqByBoxId.get(boxMeta.id) ?? 0));
              for (let idx = startIdx; idx < totalCells; idx++) {
                const candidatePos = posName(Math.floor(idx / boxMeta.cols), idx % boxMeta.cols);
                if (!taken.has(candidatePos)) {
                  chosenPos = candidatePos;
                  nextSeqByBoxId.set(boxMeta.id, idx + 1);
                  break;
                }
              }
              if (!chosenPos) {
                for (let idx = 0; idx < startIdx; idx++) {
                  const candidatePos = posName(Math.floor(idx / boxMeta.cols), idx % boxMeta.cols);
                  if (!taken.has(candidatePos)) {
                    chosenPos = candidatePos;
                    nextSeqByBoxId.set(boxMeta.id, idx + 1);
                    break;
                  }
                }
              }
            }
            if (chosenPos) {
              taken.add(chosenPos);
              if (r.existingStockPath) {
                directPlacements.push({
                  boxId: boxMeta.id,
                  boxName: boxMeta.name,
                  pos: chosenPos,
                  colKey: '',
                  directColPath: r.existingStockPath,
                  stockId: r.id,
                });
              } else {
                if (locationColIdx >= 0) outRow[locationColIdx] = locationText(boxMeta, chosenPos);
                pending.push({
                  boxId: boxMeta.id,
                  boxName: boxMeta.name,
                  pos: chosenPos,
                  colKey: colPlanIndex,
                  stockId: r.id,
                });
              }
            } else {
              summary.tubesSkipped++;
            }
          }
        }
      }
      if (!r.existingStockPath) newRows.push(outRow);
    }

    const paddedExisting = baseTable.rows.map((er) => mergeCols.map((_, ci) => er[ci] ?? ''));
    const finalTable: StockTable = {
      ...baseTable,
      columns: mergeCols,
      rows: [...paddedExisting, ...newRows],
    };

    placementsByCol.push({
      draft: d,
      table: finalTable,
      existingPath: existingDoc?.path ?? null,
      newRowsCount: newRows.length,
      pending,
    });
  }

  // Phase 3: Create / update stock collection Markdown files
  const colPathByKey = new Map<string, string>();
  for (let i = 0; i < placementsByCol.length; i++) {
    const plan = placementsByCol[i];
    if (plan.existingPath) {
      if (plan.newRowsCount > 0) {
        await saveStockTable(plan.existingPath, plan.table);
        await flushWrite(plan.existingPath);
        summary.collectionsUpdated++;
      }
      colPathByKey.set(String(i), plan.existingPath);
    } else if (plan.newRowsCount > 0) {
      const createdPath = await createStockCollection({
        type: plan.draft.stockTypeId,
        title: plan.draft.collectionTitle.trim() || plan.draft.sheetName,
        prefix: plan.draft.idPrefix,
        table: plan.table,
        open: false,
      });
      await flushWrite(createdPath);
      colPathByKey.set(String(i), createdPath);
      summary.collectionsCreated++;
    }
    summary.stocksImported += plan.newRowsCount;
  }
  summary.collectionPaths = [...colPathByKey.values()];

  // Phase 4: Atomically update freezers.json with all new freezers, boxes, and slots
  const needsFreezerMutation =
    active.some((d) => (d.mode === 'freezer-map' || d.mode === 'box-table') && d.sections.length > 0) ||
    stockBoxSpecsToCreate.length > 0 ||
    placementsByCol.some((p) => p.pending.length > 0) ||
    directPlacements.length > 0;

  const placedDirectLocations: { path: string; id: string; boxName: string; pos: string }[] = [];

  if (needsFreezerMutation) {
    const updated = await changeFreezers(space, (prev) => {
      let f: Freezers = { ...prev, freezers: [...prev.freezers], boxes: [...prev.boxes] };

      const ensureFreezer = (id: string, spec: Omit<Freezer, 'id'>) => {
        if (!summary.firstFreezerId) summary.firstFreezerId = id;
        const existing = f.freezers.find((x) => x.id === id);
        if (existing) {
          // Expand dimensions non-destructively if imported layout requires more racks/shelves/depth
          if (
            existing.shelves < spec.shelves ||
            racksOfFreezer(existing) < (spec.racks ?? 4) ||
            boxesPerDrawerOf(existing) < (spec.boxesPerDrawer ?? 4)
          ) {
            f = {
              ...f,
              freezers: f.freezers.map((x) =>
                x.id === id
                  ? {
                      ...x,
                      shelves: Math.max(x.shelves, spec.shelves),
                      racks: Math.max(racksOfFreezer(x), spec.racks ?? 4),
                      boxesPerDrawer: Math.max(boxesPerDrawerOf(x), spec.boxesPerDrawer ?? 4),
                    }
                  : x,
              ),
            };
            summary.freezersUpdated++;
          }
          return id;
        }
        f = addFreezer(f, { id, ...spec });
        summary.freezersCreated++;
        return id;
      };

      const findFreeDrawerSlot = (freezerId: string, prefRack?: number, prefShelf?: number, prefDepth?: number) => {
        const fz = f.freezers.find((x) => x.id === freezerId) ?? f.freezers[0];
        if (!fz) return { rack: 1, shelf: 1, depth: 1 };
        const racks = racksOfFreezer(fz);
        const shelves = fz.shelves;
        const bpd = boxesPerDrawerOf(fz);
        const taken = new Set(f.boxes.filter((b) => b.freezer === fz.id).map((b) => `${rackOf(b)}:${b.shelf}:${b.depth ?? 1}`));
        if (prefRack && prefShelf && prefDepth && !taken.has(`${prefRack}:${prefShelf}:${prefDepth}`)) {
          return { rack: prefRack, shelf: prefShelf, depth: prefDepth };
        }
        if (prefRack && prefShelf) {
          for (let d = 1; d <= bpd; d++) {
            if (!taken.has(`${prefRack}:${prefShelf}:${d}`)) return { rack: prefRack, shelf: prefShelf, depth: d };
          }
        }
        for (let r = 1; r <= racks; r++) {
          for (let s = 1; s <= shelves; s++) {
            for (let d = 1; d <= bpd; d++) {
              if (!taken.has(`${r}:${s}:${d}`)) return { rack: r, shelf: s, depth: d };
            }
          }
        }
        // Drawer capacity full: append into extra shelf or rack 1 drawer 1 next depth
        return { rack: 1, shelf: 1, depth: f.boxes.filter((b) => b.freezer === fz.id && rackOf(b) === 1 && b.shelf === 1).length + 1 };
      };

      if (fallbackNewFreezerId) {
        ensureFreezer(fallbackNewFreezerId, {
          name: '−80 °C Freezer',
          temp: '−80 °C',
          racks: 6,
          shelves: 5,
          boxesPerDrawer: 4,
        });
      }

      // Add freezers + boxes from freezer-map / box-table sheets
      for (const d of active) {
        if (d.mode !== 'freezer-map' && d.mode !== 'box-table') continue;
        if (d.combineSections && d.sections.length > 1) {
          const fId = plannedFreezerMap.get(`planned-sec:${d.key}:combined`)!;
          const maxR = Math.max(...d.sections.map((s) => s.racks));
          const totalS = Math.min(
            20,
            d.sections.reduce((acc, s) => acc + s.shelves, 0),
          );
          const maxBpd = Math.max(...d.sections.map((s) => s.boxesPerDrawer));
          ensureFreezer(fId, {
            name: d.combinedFreezerName.trim() || d.sheetName,
            temp: d.combinedFreezerTemp,
            racks: maxR,
            shelves: totalS,
            boxesPerDrawer: maxBpd,
          });
          let shelfOffset = 0;
          for (const sec of d.sections) {
            for (const spec of sec.boxes) {
              const mapped = plannedBoxMap.get(`planned:${spec.id}`)!;
              const sizeMeta = resolvedBoxObjByKey.get(`planned:${spec.id}`);
              f = addBox(f, {
                id: mapped.boxId,
                name: spec.name,
                freezer: fId,
                shelf: Math.min(20, shelfOffset + spec.shelf),
                rack: spec.rack,
                depth: spec.depth,
                rows: sizeMeta?.rows ?? spec.rows ?? sec.boxSize.rows,
                cols: sizeMeta?.cols ?? spec.cols ?? sec.boxSize.cols,
                slots: {},
              });
              summary.boxesCreated++;
              if (!summary.firstBoxId) summary.firstBoxId = mapped.boxId;
            }
            shelfOffset += sec.shelves;
          }
        } else {
          for (const sec of d.sections) {
            const fId = plannedFreezerMap.get(`planned-sec:${sec.id}`)!;
            ensureFreezer(fId, {
              name: sec.name.trim() || d.sheetName,
              temp: sec.temp,
              racks: sec.racks,
              shelves: sec.shelves,
              boxesPerDrawer: sec.boxesPerDrawer,
            });
            for (const spec of sec.boxes) {
              const mapped = plannedBoxMap.get(`planned:${spec.id}`)!;
              const sizeMeta = resolvedBoxObjByKey.get(`planned:${spec.id}`);
              f = addBox(f, {
                id: mapped.boxId,
                name: spec.name,
                freezer: fId,
                shelf: spec.shelf,
                rack: spec.rack,
                depth: spec.depth,
                rows: sizeMeta?.rows ?? spec.rows ?? sec.boxSize.rows,
                cols: sizeMeta?.cols ?? spec.cols ?? sec.boxSize.cols,
                slots: {},
              });
              summary.boxesCreated++;
              if (!summary.firstBoxId) summary.firstBoxId = mapped.boxId;
            }
          }
        }
      }

      // Add extra boxes requested by stock sheets
      for (const spec of stockBoxSpecsToCreate) {
        const sizeMeta = resolvedBoxObjByKey.get(`new:${spec.groupKey}`);
        const rows = sizeMeta?.rows ?? spec.dims.rows;
        const cols = sizeMeta?.cols ?? spec.dims.cols;
        const slot = findFreeDrawerSlot(spec.freezerKey, spec.rack, spec.shelf, spec.depth);
        f = addBox(f, {
          id: spec.boxId,
          name: spec.name,
          freezer: spec.freezerKey,
          shelf: slot.shelf,
          rack: slot.rack,
          depth: slot.depth,
          rows,
          cols,
          slots: {},
        });
        summary.boxesCreated++;
        if (!summary.firstFreezerId && spec.freezerKey) summary.firstFreezerId = spec.freezerKey;
        if (!summary.firstBoxId) summary.firstBoxId = spec.boxId;
      }

      // Place tubes into boxes, safely checking emptiness/expansion against live state
      const boxIndexById = new Map<string, number>();
      f.boxes.forEach((b, i) => boxIndexById.set(b.id, i));

      const applyPlacement = (p: PendingPlacement, colPath: string | undefined) => {
        const bIdx = boxIndexById.get(p.boxId);
        if (bIdx === undefined || !colPath) {
          summary.tubesSkipped++;
          return;
        }
        let box = f.boxes[bIdx];
        const sizeMeta = resolvedBoxObjByKey.get(p.boxId) ?? [...resolvedBoxObjByKey.values()].find((x) => x.id === p.boxId);
        if (sizeMeta && Object.keys(box.slots).length === 0 && (box.rows < sizeMeta.rows || box.cols < sizeMeta.cols)) {
          box = { ...box, rows: Math.max(box.rows, sizeMeta.rows), cols: Math.max(box.cols, sizeMeta.cols) };
          f.boxes[bIdx] = box;
        }
        const at = parsePos(p.pos);
        if (!at || at.row >= box.rows || at.col >= box.cols || box.slots[p.pos]) {
          summary.tubesSkipped++;
          return;
        }
        const slot: Slot = { path: colPath, id: p.stockId };
        f.boxes[bIdx] = { ...box, slots: { ...box.slots, [p.pos]: slot } };
        summary.tubesPlaced++;
        if (!summary.firstFreezerId && box.freezer) summary.firstFreezerId = box.freezer;
        if (!summary.firstBoxId) summary.firstBoxId = box.id;
        if (p.directColPath) placedDirectLocations.push({ path: colPath, id: p.stockId, boxName: box.name, pos: p.pos });
      };

      for (const colPlan of placementsByCol) {
        for (const p of colPlan.pending) applyPlacement(p, colPathByKey.get(p.colKey));
      }
      for (const p of directPlacements) applyPlacement(p, p.directColPath);

      return f;
    });
    if (!summary.firstFreezerId && updated.freezers[0]) summary.firstFreezerId = updated.freezers[0].id;
    if (!summary.firstBoxId && updated.boxes[0]) summary.firstBoxId = updated.boxes[0].id;
    for (const loc of placedDirectLocations) {
      await writeLocation(loc.path, loc.id, { name: loc.boxName }, loc.pos);
    }
  }

  return summary;
}
