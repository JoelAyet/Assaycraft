/**
 * Gel & Western-blot result figures (/result):
 *   <!-- gc:result {"title":"α-GFP Western blot","kind":"blot","unit":"kDa",...} -->
 *   ![α-GFP Western blot](attachments/SL-001/blot.png)
 *   | Lane | Sample | Bands / MW |
 *   | --- | --- | --- |
 *
 * The raw gel or blot image file on disk is never altered: crop, invert, contrast, lane headers,
 * ladder ruler ticks (kDa / bp / kb), band annotations and densitometry live in the Markdown block.
 */

export type ResultKind = 'blot' | 'gel';
export type ResultUnit = 'kDa' | 'bp' | 'kb';

export interface ResultLane {
  id: string;
  name: string;
  /** Optional custom horizontal center (0…1 across the gel/blot); evenly spaced when omitted. */
  x?: number;
  isLadder?: boolean;
  /** Linked stock ID (e.g. "GS-0001") or entry ID. */
  ref?: string;
  /** Condition matrix values by row name (e.g. { "IPTG": "+", "MG132": "−" }). */
  conditions?: Record<string, string>;
}

export interface LadderMark {
  id: string;
  /** Molecular weight or fragment length in `ResultData.unit` (e.g. 250, 55, 15). */
  size: number;
  /** Vertical position (0 = top of cropped strip … 1 = bottom). */
  y: number;
}

export interface BandMark {
  id: string;
  /** Horizontal position (0…1 across cropped strip). */
  x: number;
  /** Vertical position (0…1 top-to-bottom within cropped strip). */
  y: number;
  /** Band target or note (e.g. "GFP-Cas9", "GAPDH", "*"). */
  label: string;
  /** Annotated or interpolated molecular weight / length (e.g. "54 kDa", "1.4 kb"). */
  mw?: string;
  /** 'margin' draws a publication callout in the right margin; 'inline' places a compact tag at (x, y). */
  style?: 'margin' | 'inline';
}

export interface ResultStrip {
  id: string;
  /** Relative vault path (e.g. "attachments/SL-001/blot.png"). */
  src: string;
  /** Strip antibody / probe label (e.g. "IB: α-GFP", "IB: GAPDH", or "" for a single gel). */
  label: string;
  invert?: boolean;
  /** −50 … +100 (0 = unchanged). */
  contrast?: number;
  /** −50 … +50 (0 = unchanged). */
  brightness?: number;
  /** Non-destructive crop [x0, y0, x1, y1] in 0…1 of the source image. */
  crop?: [number, number, number, number];
  /** Show background-subtracted relative lane densitometry under this strip. */
  quantify?: boolean;
  ladder: LadderMark[];
  bands: BandMark[];
}

export interface ResultData {
  title: string;
  kind: ResultKind;
  unit: ResultUnit;
  laneAngle?: 0 | 45;
  conditionRows?: string[];
  lanes: ResultLane[];
  strips: ResultStrip[];
  caption?: string;
}

export interface LadderPreset {
  id: string;
  label: string;
  kind: ResultKind;
  unit: ResultUnit;
  sizes: number[];
}

export const LADDER_PRESETS: LadderPreset[] = [
  {
    id: 'pageruler-plus',
    label: 'PageRuler Plus (10–250 kDa)',
    kind: 'blot',
    unit: 'kDa',
    sizes: [250, 130, 100, 70, 55, 35, 25, 15, 10],
  },
  {
    id: 'precision-plus',
    label: 'Precision Plus (10–250 kDa)',
    kind: 'blot',
    unit: 'kDa',
    sizes: [250, 150, 100, 75, 50, 37, 25, 20, 15, 10],
  },
  {
    id: 'seeblue-plus2',
    label: 'SeeBlue Plus2 (6–198 kDa)',
    kind: 'blot',
    unit: 'kDa',
    sizes: [198, 98, 62, 49, 38, 28, 17, 14, 6],
  },
  {
    id: 'neb-1kb',
    label: 'NEB 1 kb DNA Ladder (0.5–10 kb)',
    kind: 'gel',
    unit: 'kb',
    sizes: [10, 8, 6, 5, 4, 3, 2, 1.5, 1, 0.5],
  },
  {
    id: 'neb-100bp',
    label: 'NEB 100 bp DNA Ladder (100–1500 bp)',
    kind: 'gel',
    unit: 'bp',
    sizes: [1500, 1200, 1000, 800, 600, 500, 400, 300, 200, 100],
  },
  {
    id: 'generuler-1kb-plus',
    label: '1 kb Plus DNA Ladder (100–10000 bp)',
    kind: 'gel',
    unit: 'bp',
    sizes: [10000, 5000, 3000, 2000, 1500, 1000, 700, 500, 300, 100],
  },
];

export const newResultId = (prefix: string) => `${prefix}${Math.random().toString(36).slice(2, 8)}`;

const clamp01 = (n: unknown, fallback = 0.5) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000 : fallback;
};

const clampRange = (n: unknown, min: number, max: number, fallback = 0) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : fallback;
};

/** Space ladder sizes from y = 0.10 (largest) to y = 0.88 (smallest) proportionally to log10(size). */
export function buildLadderMarks(sizes: number[]): LadderMark[] {
  const clean = sizes.filter((s) => Number.isFinite(s) && s > 0).sort((a, b) => b - a);
  if (!clean.length) return [];
  if (clean.length === 1) return [{ id: newResultId('m'), size: clean[0], y: 0.5 }];
  const logs = clean.map((s) => Math.log10(s));
  const hi = logs[0];
  const lo = logs[logs.length - 1];
  const span = hi - lo || 1;
  return clean.map((size, i) => ({
    id: newResultId('m'),
    size,
    y: clamp01(0.10 + ((hi - logs[i]) / span) * 0.78),
  }));
}

export function newResult(kind: ResultKind = 'blot'): ResultData {
  const unit: ResultUnit = kind === 'gel' ? 'kb' : 'kDa';
  return {
    title: '',
    kind,
    unit,
    laneAngle: 0,
    lanes: [
      { id: newResultId('l'), name: 'Ladder', isLadder: true },
      { id: newResultId('l'), name: 'Sample 1' },
      { id: newResultId('l'), name: 'Sample 2' },
      { id: newResultId('l'), name: 'Sample 3' },
    ],
    strips: [
      {
        id: newResultId('s'),
        src: '',
        label: '',
        ladder: [],
        bands: [],
      },
    ],
  };
}

/** Horizontal center (0…1) of lane `index` among `lanes`. */
export function laneX(lanes: ResultLane[], index: number): number {
  const lane = lanes[index];
  if (lane?.x !== undefined && Number.isFinite(lane.x)) return Math.min(0.98, Math.max(0.02, lane.x));
  const n = Math.max(1, lanes.length);
  return (index + 0.5) / n;
}

/** Nearest lane index for a normalized horizontal position `x` (0…1). */
export function nearestLaneIndex(lanes: ResultLane[], x: number): number {
  if (!lanes.length) return 0;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < lanes.length; i++) {
    const d = Math.abs(laneX(lanes, i) - x);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

/** Format a numeric molecular weight / fragment size neatly with its unit. */
export function formatSize(size: number, unit: ResultUnit): string {
  if (!Number.isFinite(size) || size <= 0) return '';
  let num: string;
  if (unit === 'bp') num = String(Math.round(size / 10) * 10 || Math.round(size));
  else if (size >= 30) num = String(Math.round(size));
  else if (size >= 10) num = String(Math.round(size * 2) / 2);
  else num = String(Math.round(size * 10) / 10);
  return `${num} ${unit}`;
}

/**
 * Estimate a band's molecular weight or fragment length at vertical position `y` (0…1)
 * using piecewise log10(size) vs. migration distance across the strip's ladder ticks.
 */
export function estimateBandSize(ladder: LadderMark[], y: number): number | null {
  const pts = ladder
    .filter((m) => Number.isFinite(m.size) && m.size > 0 && Number.isFinite(m.y))
    .slice()
    .sort((a, b) => a.y - b.y);
  if (pts.length < 2) return null;

  let a = pts[0];
  let b = pts[1];
  if (y <= pts[0].y) {
    a = pts[0];
    b = pts[1];
  } else if (y >= pts[pts.length - 1].y) {
    a = pts[pts.length - 2];
    b = pts[pts.length - 1];
  } else {
    for (let i = 0; i < pts.length - 1; i++) {
      if (y >= pts[i].y && y <= pts[i + 1].y) {
        a = pts[i];
        b = pts[i + 1];
        break;
      }
    }
  }
  const dy = b.y - a.y;
  if (Math.abs(dy) < 1e-4) return a.size;
  const t = (y - a.y) / dy;
  const logEst = Math.log10(a.size) + t * (Math.log10(b.size) - Math.log10(a.size));
  const est = 10 ** logEst;
  return Number.isFinite(est) && est > 0 ? est : null;
}

export function normalizeResult(raw: unknown): ResultData {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const kind: ResultKind = src.kind === 'gel' ? 'gel' : 'blot';
  const unit: ResultUnit = src.unit === 'bp' || src.unit === 'kb' || src.unit === 'kDa' ? src.unit : kind === 'gel' ? 'kb' : 'kDa';
  const laneAngle: 0 | 45 = src.laneAngle === 45 ? 45 : 0;
  const conditionRows = Array.isArray(src.conditionRows)
    ? src.conditionRows.map((c) => String(c ?? '').trim()).filter(Boolean).slice(0, 8)
    : undefined;

  const rawLanes = Array.isArray(src.lanes) ? src.lanes : null;
  const lanes: ResultLane[] =
    rawLanes && rawLanes.length > 0
      ? rawLanes.slice(0, 30).map((item, idx) => {
          const l = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          const condSrc = l.conditions && typeof l.conditions === 'object' ? (l.conditions as Record<string, unknown>) : null;
          const conditions: Record<string, string> = {};
          if (condSrc) {
            for (const [k, v] of Object.entries(condSrc)) {
              const ks = k.trim();
              const vs = String(v ?? '').trim();
              if (ks && vs) conditions[ks] = vs;
            }
          }
          return {
            id: typeof l.id === 'string' && l.id ? l.id : `l${idx + 1}`,
            name: typeof l.name === 'string' ? l.name : `Lane ${idx + 1}`,
            ...(typeof l.x === 'number' && Number.isFinite(l.x) ? { x: clamp01(l.x) } : {}),
            ...(l.isLadder === true ? { isLadder: true } : {}),
            ...(typeof l.ref === 'string' && l.ref.trim() ? { ref: l.ref.trim() } : {}),
            ...(Object.keys(conditions).length ? { conditions } : {}),
          };
        })
      : newResult(kind).lanes;

  const rawStrips = Array.isArray(src.strips) ? src.strips : null;
  const strips: ResultStrip[] =
    rawStrips && rawStrips.length > 0
      ? rawStrips.slice(0, 8).map((item, idx) => {
          const s = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
          let crop: [number, number, number, number] | undefined;
          if (Array.isArray(s.crop) && s.crop.length === 4) {
            const x0 = clamp01(s.crop[0], 0);
            const y0 = clamp01(s.crop[1], 0);
            const x1 = clamp01(s.crop[2], 1);
            const y1 = clamp01(s.crop[3], 1);
            if (x1 - x0 > 0.04 && y1 - y0 > 0.04 && (x0 > 0 || y0 > 0 || x1 < 1 || y1 < 1)) crop = [x0, y0, x1, y1];
          }
          const ladder: LadderMark[] = Array.isArray(s.ladder)
            ? s.ladder
                .map((m, mi) => {
                  const mr = m && typeof m === 'object' ? (m as Record<string, unknown>) : {};
                  const size = Number(mr.size);
                  if (!Number.isFinite(size) || size <= 0) return null;
                  return {
                    id: typeof mr.id === 'string' && mr.id ? mr.id : `m${mi + 1}`,
                    size: Math.round(size * 100) / 100,
                    y: clamp01(mr.y, 0.5),
                  };
                })
                .filter((m): m is LadderMark => m !== null)
                .sort((a, b) => a.y - b.y)
            : [];
          const bands: BandMark[] = Array.isArray(s.bands)
            ? s.bands
                .map((b, bi) => {
                  const br = b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
                  const style: 'margin' | 'inline' = br.style === 'inline' ? 'inline' : 'margin';
                  const mw = typeof br.mw === 'string' && br.mw.trim() ? br.mw.trim() : undefined;
                  return {
                    id: typeof br.id === 'string' && br.id ? br.id : `b${bi + 1}`,
                    x: clamp01(br.x, 0.5),
                    y: clamp01(br.y, 0.5),
                    label: typeof br.label === 'string' ? br.label : '',
                    ...(mw ? { mw } : {}),
                    ...(style !== 'margin' ? { style } : {}),
                  };
                })
            : [];
          const contrast = clampRange(s.contrast, -50, 100, 0);
          const brightness = clampRange(s.brightness, -50, 50, 0);
          return {
            id: typeof s.id === 'string' && s.id ? s.id : `s${idx + 1}`,
            src: typeof s.src === 'string' ? s.src : '',
            label: typeof s.label === 'string' ? s.label : '',
            ...(s.invert === true ? { invert: true } : {}),
            ...(contrast !== 0 ? { contrast } : {}),
            ...(brightness !== 0 ? { brightness } : {}),
            ...(crop ? { crop } : {}),
            ...(s.quantify === true ? { quantify: true } : {}),
            ladder,
            bands,
          };
        })
      : newResult(kind).strips;

  const caption = typeof src.caption === 'string' && src.caption.trim() ? src.caption.trim() : undefined;
  return {
    title: typeof src.title === 'string' ? src.title : '',
    kind,
    unit,
    ...(laneAngle === 45 ? { laneAngle } : {}),
    ...(conditionRows && conditionRows.length ? { conditionRows } : {}),
    lanes,
    strips,
    ...(caption ? { caption } : {}),
  };
}

/** Plain GFM summary table of lanes, conditions, and annotated bands (for Markdown viewers & clipboard). */
export function resultTable(input: ResultData): string[][] {
  const d = normalizeResult(input);
  const conds = d.conditionRows ?? [];
  const head = ['Lane', 'Sample', ...conds, 'Annotated bands'];
  const rows: string[][] = [head];

  d.lanes.forEach((lane, idx) => {
    const sampleText = lane.ref ? `${lane.name} (${lane.ref})` : lane.name;
    const condVals = conds.map((c) => lane.conditions?.[c] ?? '');
    const notes: string[] = [];
    if (lane.isLadder) {
      const sizes = d.strips[0]?.ladder.map((m) => m.size) ?? [];
      if (sizes.length) notes.push(`Ladder: ${sizes.join(', ')} ${d.unit}`);
    }
    for (const s of d.strips) {
      for (const b of s.bands) {
        if (nearestLaneIndex(d.lanes, b.x) === idx) {
          const desc = [s.label ? `${s.label}:` : '', b.label, b.mw ? `(${b.mw})` : ''].filter(Boolean).join(' ');
          if (desc) notes.push(desc);
        }
      }
    }
    rows.push([String(idx + 1), sampleText, ...condVals, notes.join('; ')]);
  });
  return rows;
}

/** Merge lane names edited directly in the Markdown summary table back into the ResultData metadata. */
export function resultFromTable(rows: string[][], meta: Record<string, unknown> | null): ResultData {
  const d = normalizeResult(meta);
  if (rows.length <= 1) return d;
  const body = rows.slice(1);
  const lanes = d.lanes.map((lane, i) => {
    const row = body[i];
    if (!row || row.length < 2) return lane;
    let rawSample = row[1].trim();
    if (lane.ref && rawSample.endsWith(`(${lane.ref})`)) {
      rawSample = rawSample.slice(0, -`(${lane.ref})`.length).trim();
    }
    return rawSample ? { ...lane, name: rawSample } : lane;
  });
  return { ...d, lanes };
}

/** Stock / entry IDs linked to lanes across every /result block in a Markdown body. */
const RESULT_RE = /<!--\s*gc:result\s+(\{[\s\S]*?\})\s*-->/g;
export function resultRefs(markdown: string): string[] {
  const out = new Set<string>();
  for (const m of markdown.matchAll(RESULT_RE)) {
    try {
      const d = normalizeResult(JSON.parse(m[1]));
      for (const l of d.lanes) if (l.ref) out.add(l.ref);
    } catch {
      /* ignore */
    }
  }
  return [...out];
}
