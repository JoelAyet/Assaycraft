import { NodeViewWrapper, useEditorState, type NodeViewProps } from '@tiptap/react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  BarChart3,
  Check,
  Contrast,
  Copy,
  Crop,
  Download,
  ImagePlus,
  Link2Off,
  MoreHorizontal,
  Plus,
  Ruler,
  SlidersHorizontal,
  Sparkles,
  TestTubes,
  Trash2,
  X,
} from 'lucide-react';
import { useDocContext } from '../editor/context';
import { rememberInsertionPoint } from '../editor/insertion';
import { NodeInput } from '../editor/NodeInput';
import { useVaultBlob } from '../editor/useVaultBlob';
import { releasePath, uniquePath } from '../fs/ops';
import { writeClipboard } from '../lib/clipboard';
import { downloadBlob, pickFiles } from '../lib/download';
import { convertForNotebook, heicToJpeg, isHeicName } from '../lib/heic';
import { basename, isRelativeFileLink, join, relative, resolveLink, sanitizeFileName, stem } from '../lib/path';
import { decodeTiff, isTiffName } from '../lib/tiff';
import { LAYOUT, type DocMeta } from '../notebook/model';
import { navigate, toast } from '../notebook/store';
import { useDocsBesidesSaves } from '../notebook/useDocs';
import { toDelimited } from '../sheet/tsv';
import { StockPicker } from '../stocks/StockPicker';
import { Dialog, MenuButton, Popover, openDialog, promptDialog, usePopover, type MenuItemSpec } from '../ui/overlay';
import {
  LADDER_PRESETS,
  buildLadderMarks,
  estimateBandSize,
  formatSize,
  laneX,
  nearestLaneIndex,
  newResultId,
  normalizeResult,
  resultTable,
  type BandMark,
  type LadderMark,
  type ResultData,
  type ResultLane,
  type ResultStrip,
  type ResultUnit,
} from './model';

import { ResultGelIcon } from '../ui/scienceIcons';
export { ResultGelIcon };

let focusNextResult = false;
export function focusNextInsertedResult() {
  focusNextResult = true;
}

/** Decode vault image blob (including 8/12/16-bit scientific TIFF and HEIC) into an object URL + natural size. */
function useResolvedStripImage(vault: ReturnType<typeof useDocContext>['vault'], folder: string, src: string) {
  const vaultPath = src && isRelativeFileLink(src) ? resolveLink(folder, src) : null;
  const { blob, error: vaultError } = useVaultBlob(vault, vaultPath);
  const [state, setState] = useState<{ url: string | null; width: number; height: number; error: string | null }>({
    url: null,
    width: 0,
    height: 0,
    error: null,
  });

  useEffect(() => {
    if (!src) {
      setState({ url: null, width: 0, height: 0, error: null });
      return;
    }
    if (!vaultPath) {
      if (/^(https?:|data:image\/)/i.test(src)) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => setState({ url: src, width: img.naturalWidth || 800, height: img.naturalHeight || 400, error: null });
        img.onerror = () => setState({ url: null, width: 0, height: 0, error: 'Could not load image' });
        img.src = src;
      }
      return;
    }
    if (!blob) {
      if (vaultError) setState({ url: null, width: 0, height: 0, error: `Missing file: ${basename(src)}` });
      return;
    }

    let revokeUrl: string | null = null;
    let cancelled = false;

    void (async () => {
      try {
        let displayBlob: Blob = blob;
        if (isTiffName(src)) {
          const decoded = await decodeTiff(await blob.arrayBuffer(), 0);
          const c = document.createElement('canvas');
          c.width = decoded.width;
          c.height = decoded.height;
          c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(decoded.rgba), decoded.width, decoded.height), 0, 0);
          const png = await new Promise<Blob | null>((done) => c.toBlob(done, 'image/png'));
          if (!png) throw new Error('Could not decode TIFF');
          displayBlob = png;
        } else if (isHeicName(src)) {
          displayBlob = await heicToJpeg(blob, 0.9);
        }
        if (cancelled) return;
        revokeUrl = URL.createObjectURL(displayBlob);
        const img = new Image();
        img.onload = () => {
          if (!cancelled) {
            setState({ url: revokeUrl, width: img.naturalWidth || 800, height: img.naturalHeight || 400, error: null });
          }
        };
        img.onerror = () => {
          if (!cancelled) setState({ url: null, width: 0, height: 0, error: 'Unsupported image format' });
        };
        img.src = revokeUrl;
      } catch (err) {
        if (!cancelled) setState({ url: null, width: 0, height: 0, error: (err as Error).message });
      }
    })();

    return () => {
      cancelled = true;
      if (revokeUrl) URL.revokeObjectURL(revokeUrl);
    };
  }, [blob, vaultError, src, vaultPath]);

  return state;
}

/** Save a chosen gel/blot file into the entry's attachments folder and return its relative path. */
async function saveStripFile(
  file: File,
  ctx: { vault: ReturnType<typeof useDocContext>['vault']; folder: string; docId: string; path: string },
): Promise<string> {
  const dir = join(ctx.folder, LAYOUT.attachments, ctx.docId || stem(ctx.path));
  const { file: converted } = await convertForNotebook(file);
  const name = sanitizeFileName(converted.name || 'gel.png');
  const target = await uniquePath(ctx.vault, dir, name);
  try {
    await ctx.vault.write(target, converted);
  } finally {
    releasePath(ctx.vault, target);
  }
  return relative(ctx.folder, target);
}

/** Look up a linked stock or entry by ID. */
function useLinkLookup(page: string) {
  const docs = useDocsBesidesSaves(page);
  return useCallback(
    (ref: string): { label: string; open: () => void } | null => {
      for (const d of Object.values(docs)) {
        if (d.kind !== 'stocks') continue;
        const item = d.stockItems?.find((s) => s.id === ref);
        if (item) {
          return {
            label: item.name ? `${item.id} · ${item.name}` : item.id,
            open: () => navigate({ name: 'stocks', path: d.path, id: item.id }),
          };
        }
      }
      const doc = Object.values(docs).find((d: DocMeta) => d.id === ref && d.kind !== 'board');
      return doc ? { label: `${doc.id} · ${doc.title}`, open: () => navigate({ name: 'doc', path: doc.path }) } : null;
    },
    [docs],
  );
}

/** Compute background-subtracted relative lane densitometry (normalized to the first non-ladder sample lane = 1.00). */
function computeLaneDensitometry(imgEl: HTMLImageElement | null, strip: ResultStrip, data: ResultData): (number | null)[] | null {
  if (!imgEl || !imgEl.naturalWidth || !imgEl.naturalHeight) return null;
  const W = Math.min(600, imgEl.naturalWidth);
  const H = Math.min(360, imgEl.naturalHeight);
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');
  if (!ctx) return null;

  const [cx0, cy0, cx1, cy1] = strip.crop ?? [0, 0, 1, 1];
  const sx = cx0 * imgEl.naturalWidth;
  const sy = cy0 * imgEl.naturalHeight;
  const sw = Math.max(1, (cx1 - cx0) * imgEl.naturalWidth);
  const sh = Math.max(1, (cy1 - cy0) * imgEl.naturalHeight);
  ctx.drawImage(imgEl, sx, sy, sw, sh, 0, 0, W, H);

  const pixels = ctx.getImageData(0, 0, W, H).data;
  let edgeSum = 0;
  let edgeCount = 0;
  for (let y = 0; y < H; y++) {
    if (y > H * 0.08 && y < H * 0.92) continue;
    for (let x = 0; x < W; x += 4) {
      const idx = (y * W + x) * 4;
      const lum = 0.299 * pixels[idx] + 0.587 * pixels[idx + 1] + 0.114 * pixels[idx + 2];
      edgeSum += strip.invert ? 255 - lum : lum;
      edgeCount++;
    }
  }
  const bgMean = edgeCount ? edgeSum / edgeCount : 240;
  const darkBandsOnLight = bgMean >= 127;

  let yMin = 0.2;
  let yMax = 0.8;
  if (strip.bands.length > 0) {
    const ys = strip.bands.map((b) => b.y);
    yMin = Math.max(0.04, Math.min(...ys) - 0.12);
    yMax = Math.min(0.96, Math.max(...ys) + 0.12);
  }
  const py0 = Math.floor(yMin * H);
  const py1 = Math.max(py0 + 2, Math.ceil(yMax * H));

  const nLanes = Math.max(1, data.lanes.length);
  const halfWidth = Math.max(2, Math.floor((W / nLanes) * 0.28));

  const rawSignals = data.lanes.map((lane, i) => {
    if (lane.isLadder) return null;
    const cx = Math.round(laneX(data.lanes, i) * W);
    const x0 = Math.max(0, cx - halfWidth);
    const x1 = Math.min(W - 1, cx + halfWidth);

    let localBg = 0;
    let localBgN = 0;
    for (const by of [Math.max(1, py0 - 6), Math.min(H - 2, py1 + 6)]) {
      for (let x = x0; x <= x1; x++) {
        const idx = (by * W + x) * 4;
        const lum = 0.299 * pixels[idx] + 0.587 * pixels[idx + 1] + 0.114 * pixels[idx + 2];
        localBg += strip.invert ? 255 - lum : lum;
        localBgN++;
      }
    }
    const bg = localBgN ? localBg / localBgN : bgMean;

    let signal = 0;
    for (let y = py0; y < py1; y++) {
      for (let x = x0; x <= x1; x++) {
        const idx = (y * W + x) * 4;
        const lum = 0.299 * pixels[idx] + 0.587 * pixels[idx + 1] + 0.114 * pixels[idx + 2];
        const val = strip.invert ? 255 - lum : lum;
        const diff = darkBandsOnLight ? bg - val : val - bg;
        if (diff > 4) signal += diff;
      }
    }
    return signal;
  });

  const baseline = rawSignals.find((v) => v !== null && v > 0) ?? null;
  if (!baseline) return rawSignals.map((v) => (v === null ? null : 0));
  return rawSignals.map((v) => (v === null ? null : Math.round((v / baseline) * 100) / 100));
}

/** Spread right-margin callouts vertically so nearby bands (and an optional top probe label) never overlap. */
function layoutMarginCallouts(bands: BandMark[], stripHeightPx: number, reserveTop = false): { band: BandMark; yPx: number; targetYPx: number }[] {
  const minGap = 22;
  const topFloor = reserveTop ? 30 : 12;
  const items = bands
    .filter((b) => (b.style ?? 'margin') === 'margin')
    .map((b) => ({
      band: b,
      yPx: Math.max(topFloor, b.y * stripHeightPx),
      targetYPx: b.y * stripHeightPx,
    }))
    .sort((a, b) => a.targetYPx - b.targetYPx);

  for (let i = 1; i < items.length; i++) {
    if (items[i].yPx - items[i - 1].yPx < minGap) {
      items[i].yPx = items[i - 1].yPx + minGap;
    }
  }
  if (items.length && items[items.length - 1].yPx > stripHeightPx - 10) {
    items[items.length - 1].yPx = Math.max(topFloor, stripHeightPx - 10);
    for (let i = items.length - 2; i >= 0; i--) {
      if (items[i + 1].yPx - items[i].yPx < minGap) {
        items[i].yPx = Math.max(topFloor, items[i + 1].yPx - minGap);
      }
    }
  }
  return items;
}

function cssFilterFor(strip: ResultStrip): string {
  const parts: string[] = [];
  if (strip.invert) parts.push('invert(1)');
  if (strip.contrast) parts.push(`contrast(${(100 + strip.contrast) / 100})`);
  if (strip.brightness) parts.push(`brightness(${(100 + strip.brightness) / 100})`);
  return parts.length ? parts.join(' ') : 'none';
}

function condValue(lane: ResultLane, cond: string): string {
  return lane.conditions && Object.hasOwn(lane.conditions, cond) ? lane.conditions[cond] : lane.isLadder ? '' : '−';
}

function remapStripForCrop(
  s: ResultStrip,
  fromCrop: [number, number, number, number],
  toCrop: [number, number, number, number] | undefined,
  baseBands = s.bands,
  baseLadder = s.ladder,
): ResultStrip {
  const [ox0, oy0, ox1, oy1] = fromCrop;
  const [nx0, ny0, nx1, ny1] = toCrop ?? [0, 0, 1, 1];
  const ocw = Math.max(0.05, ox1 - ox0);
  const och = Math.max(0.05, oy1 - oy0);
  const ncw = Math.max(0.05, nx1 - nx0);
  const nch = Math.max(0.05, ny1 - ny0);
  const mapX = (x: number) => Math.round(Math.min(1, Math.max(0, (ox0 + x * ocw - nx0) / ncw)) * 10000) / 10000;
  const mapY = (y: number) => Math.round(Math.min(1, Math.max(0, (oy0 + y * och - ny0) / nch)) * 10000) / 10000;
  return {
    ...s,
    crop: toCrop,
    bands: baseBands.map((b) => ({ ...b, x: mapX(b.x), y: mapY(b.y) })),
    ladder: baseLadder.map((m) => ({ ...m, y: mapY(m.y) })).sort((a, b) => a.y - b.y),
  };
}

interface StripPanelProps {
  strip: ResultStrip;
  stripIndex: number;
  stripCount: number;
  data: ResultData;
  editable: boolean;
  vault: ReturnType<typeof useDocContext>['vault'];
  folder: string;
  onChangeStrip: (patch: Partial<ResultStrip> | ((s: ResultStrip) => ResultStrip)) => void;
  onChooseFile: () => void;
  onRemoveStrip: () => void;
  registerImageEl: (stripId: string, img: HTMLImageElement | null) => void;
}

function StripPanel({
  strip,
  stripIndex,
  stripCount,
  data,
  editable,
  vault,
  folder,
  onChangeStrip,
  onChooseFile,
  onRemoveStrip,
  registerImageEl,
}: StripPanelProps) {
  const resolved = useResolvedStripImage(vault, folder, strip.src);
  const stageRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const adjustPop = usePopover();

  const [cropping, setCropping] = useState(false);
  const [stageH, setStageH] = useState(240);
  const [hoverBandInfo, setHoverBandInfo] = useState<{ x: number; y: number; est: string } | null>(null);
  const [activeBandId, setActiveBandId] = useState<string | null>(null);
  const [editingLadderId, setEditingLadderId] = useState<string | null>(null);
  const [ladderInput, setLadderInput] = useState('');
  const [densitometry, setDensitometry] = useState<(number | null)[] | null>(null);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateSize = () => setStageH(Math.max(100, el.getBoundingClientRect().height));
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [resolved.url, strip.crop]);

  useEffect(() => {
    if (!strip.quantify || !resolved.url || !imgRef.current) {
      setDensitometry(null);
      return;
    }
    const timer = setTimeout(() => {
      setDensitometry(computeLaneDensitometry(imgRef.current, strip, data));
    }, 60);
    return () => clearTimeout(timer);
  }, [strip.quantify, strip.invert, strip.crop, strip.bands, data.lanes, resolved.url, data]);

  const crop = strip.crop ?? [0, 0, 1, 1];
  const cw = Math.max(0.05, crop[2] - crop[0]);
  const ch = Math.max(0.05, crop[3] - crop[1]);
  const aspect = resolved.width && resolved.height ? (resolved.width * cw) / (resolved.height * ch) : 2.2;

  const addBandAt = (nx: number, ny: number) => {
    const est = estimateBandSize(strip.ladder, ny);
    const mw = est ? formatSize(est, data.unit) : '';
    const laneIdx = nearestLaneIndex(data.lanes, nx);
    const lane = data.lanes[laneIdx];
    const defaultLabel = strip.label ? strip.label.replace(/^IB:\s*/i, '') : lane && !lane.isLadder ? lane.name : 'Band';
    const id = newResultId('b');
    const nextBand: BandMark = { id, x: nx, y: ny, label: defaultLabel, ...(mw ? { mw } : {}), style: 'margin' };
    onChangeStrip((s) => ({ ...s, bands: [...s.bands, nextBand] }));
    setActiveBandId(id);
  };

  const startLadderDrag = (e: ReactPointerEvent, mark: LadderMark) => {
    if (!editable) return;
    e.preventDefault();
    e.stopPropagation();
    const ruler = rulerRef.current;
    if (!ruler) return;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const rect = ruler.getBoundingClientRect();
    const onMove = (ev: globalThis.PointerEvent) => {
      const ny = Math.min(0.98, Math.max(0.02, (ev.clientY - rect.top) / rect.height));
      onChangeStrip((s) => ({
        ...s,
        ladder: s.ladder.map((m) => (m.id === mark.id ? { ...m, y: Math.round(ny * 10000) / 10000 } : m)).sort((a, b) => a.y - b.y),
      }));
    };
    const onUp = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  const startBandDrag = (e: ReactPointerEvent, band: BandMark) => {
    if (!editable) return;
    e.preventDefault();
    e.stopPropagation();
    const stage = stageRef.current;
    if (!stage) return;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const rect = stage.getBoundingClientRect();
    const prevEst = estimateBandSize(strip.ladder, band.y);
    const prevAutoMw = prevEst ? formatSize(prevEst, data.unit) : '';
    const autoFollowMw = !band.mw || band.mw === prevAutoMw;
    let moved = false;
    const downX = e.clientX;
    const downY = e.clientY;

    const onMove = (ev: globalThis.PointerEvent) => {
      if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 3) moved = true;
      if (!moved) return;
      const nx = Math.min(0.98, Math.max(0.02, (ev.clientX - rect.left) / rect.width));
      const ny = Math.min(0.98, Math.max(0.02, (ev.clientY - rect.top) / rect.height));
      const nextEst = autoFollowMw ? estimateBandSize(strip.ladder, ny) : null;
      const nextMw = autoFollowMw ? (nextEst ? formatSize(nextEst, data.unit) : band.mw) : band.mw;
      onChangeStrip((s) => ({
        ...s,
        bands: s.bands.map((b) =>
          b.id === band.id
            ? {
                ...b,
                x: Math.round(nx * 10000) / 10000,
                y: Math.round(ny * 10000) / 10000,
                ...(nextMw ? { mw: nextMw } : {}),
              }
            : b,
        ),
      }));
    };
    const onUp = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
      if (!moved) setActiveBandId((cur) => (cur === band.id ? null : band.id));
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  const startCropDrag = (e: ReactPointerEvent, corner: 'nw' | 'ne' | 'sw' | 'se') => {
    e.preventDefault();
    e.stopPropagation();
    const stage = stageRef.current;
    if (!stage) return;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const rect = stage.getBoundingClientRect();
    const startCrop: [number, number, number, number] = [...(strip.crop ?? [0, 0, 1, 1])];
    const startBands = strip.bands;
    const startLadder = strip.ladder;

    const onMove = (ev: globalThis.PointerEvent) => {
      const nx = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      const ny = Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height));
      let [x0, y0, x1, y1] = startCrop;
      if (corner.includes('w')) x0 = Math.min(x1 - 0.08, nx);
      if (corner.includes('e')) x1 = Math.max(x0 + 0.08, nx);
      if (corner.includes('n')) y0 = Math.min(y1 - 0.08, ny);
      if (corner.includes('s')) y1 = Math.max(y0 + 0.08, ny);
      onChangeStrip((s) => remapStripForCrop(s, startCrop, [x0, y0, x1, y1], startBands, startLadder));
    };
    const onUp = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  const hasAdjustments = Boolean(strip.invert || (strip.contrast ?? 0) !== 0 || (strip.brightness ?? 0) !== 0);
  const reserveProbeTop = Boolean(strip.label.trim() || editable);
  const marginCallouts = useMemo(
    () => layoutMarginCallouts(strip.bands, stageH, reserveProbeTop && strip.bands.some((b) => (b.style ?? 'margin') === 'margin')),
    [strip.bands, stageH, reserveProbeTop],
  );
  const activeBand = strip.bands.find((b) => b.id === activeBandId) ?? null;
  const bandAnchorRect = useMemo(() => {
    if (!activeBand || !stageRef.current) return null;
    const sr = stageRef.current.getBoundingClientRect();
    return new DOMRect(sr.left + activeBand.x * sr.width, sr.top + activeBand.y * sr.height - 6, 16, 12);
  }, [activeBand?.id, activeBand?.x, activeBand?.y]);

  if (!strip.src) {
    return (
      <div className="gc-res-empty-strip">
        <ResultGelIcon className="gc-res-empty-icon" />
        <div className="gc-res-empty-copy">
          <strong>{stripIndex === 0 ? 'Drop a gel or Western-blot image' : `Choose image for strip ${stripIndex + 1}`}</strong>
          <span>PNG, JPEG, WebP or 16-bit scientific TIFF — your original file is never altered.</span>
        </div>
        {editable && (
          <div className="gc-res-empty-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onChooseFile}>
              <ImagePlus /> Choose image…
            </button>
            {stripCount > 1 && (
              <button type="button" className="btn btn-sm" onClick={onRemoveStrip}>
                <Trash2 /> Remove
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const toolsPinned = adjustPop.open || cropping;

  return (
    <div className="gc-res-strip-block">
      <div className="gc-res-grid-row">
        {/* LEFT COLUMN: Molecular Weight / Ladder Ruler */}
        <div
          ref={rulerRef}
          className={`gc-res-ruler ${editable ? 'is-editable' : ''}`}
          title={editable ? `Click empty space to add a ${data.unit} marker, or drag markers vertically` : undefined}
          onClick={(e) => {
            if (!editable || e.target !== e.currentTarget) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ny = Math.min(0.96, Math.max(0.04, (e.clientY - rect.top) / rect.height));
            const est = estimateBandSize(strip.ladder, ny);
            const suggested = est ? String(Math.round(est)) : data.unit === 'kDa' ? '50' : data.unit === 'kb' ? '1' : '500';
            void promptDialog({
              title: `Add ladder marker (${data.unit})`,
              label: `Size (${data.unit})`,
              defaultValue: suggested,
              confirmLabel: 'Add marker',
            }).then((val) => {
              const num = Number(val);
              if (!Number.isFinite(num) || num <= 0) return;
              onChangeStrip((s) => ({
                ...s,
                ladder: [...s.ladder, { id: newResultId('m'), size: num, y: ny }].sort((a, b) => a.y - b.y),
              }));
            });
          }}
        >
          {strip.ladder.length > 0 && <span className="gc-res-unit-tag">{data.unit}</span>}
          {strip.ladder.map((m) => (
            <div key={m.id} className="gc-res-tick" style={{ top: `${m.y * 100}%` }} onPointerDown={(e) => startLadderDrag(e, m)}>
              {editingLadderId === m.id && editable ? (
                <form
                  className="gc-res-tick-edit"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const num = Number(ladderInput);
                    if (Number.isFinite(num) && num > 0) {
                      onChangeStrip((s) => ({
                        ...s,
                        ladder: s.ladder.map((x) => (x.id === m.id ? { ...x, size: num } : x)),
                      }));
                    }
                    setEditingLadderId(null);
                  }}
                >
                  <input
                    aria-label={`Ladder marker size in ${data.unit}`}
                    value={ladderInput}
                    autoFocus
                    onChange={(e) => setLadderInput(e.target.value)}
                    onBlur={() => setEditingLadderId(null)}
                  />
                </form>
              ) : (
                <button
                  type="button"
                  className="gc-res-tick-btn"
                  aria-label={`${m.size} ${data.unit} ladder marker`}
                  title={editable ? 'Drag to align · Double-click to edit' : `${m.size} ${data.unit}`}
                  onDoubleClick={(e) => {
                    if (!editable) return;
                    e.stopPropagation();
                    setLadderInput(String(m.size));
                    setEditingLadderId(m.id);
                  }}
                >
                  <span>{m.size}</span>
                  <i aria-hidden="true" />
                </button>
              )}
              {editable && (
                <button
                  type="button"
                  className="gc-res-tick-del"
                  aria-label={`Remove ${m.size} ${data.unit} marker`}
                  title="Remove marker"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onChangeStrip((s) => ({ ...s, ladder: s.ladder.filter((x) => x.id !== m.id) }));
                  }}
                >
                  ×
                </button>
              )}
            </div>
          ))}
        </div>

        {/* CENTER COLUMN: Gel / Blot Image Stage (click any band to label) */}
        <div
          ref={stageRef}
          className={`gc-res-stage ${editable && !cropping ? 'is-annotating' : ''}`}
          style={{ aspectRatio: cropping && resolved.width && resolved.height ? `${resolved.width} / ${resolved.height}` : `${aspect}` }}
          onPointerMove={(e) => {
            if (!editable || cropping) {
              if (hoverBandInfo) setHoverBandInfo(null);
              return;
            }
            if ((e.target as HTMLElement).closest('.gc-res-float-tools, .gc-res-band-pin')) {
              if (hoverBandInfo) setHoverBandInfo(null);
              return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            const nx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
            const ny = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
            const est = estimateBandSize(strip.ladder, ny);
            setHoverBandInfo({ x: nx, y: ny, est: est ? `≈ ${formatSize(est, data.unit)}` : '+ Label band' });
          }}
          onPointerLeave={() => setHoverBandInfo(null)}
          onClick={(e) => {
            if (!editable || cropping) return;
            if ((e.target as HTMLElement).closest('.gc-res-band-pin, .gc-res-band-pop, .gc-res-float-tools')) return;
            const rect = e.currentTarget.getBoundingClientRect();
            addBandAt(
              Math.min(0.98, Math.max(0.02, (e.clientX - rect.left) / rect.width)),
              Math.min(0.98, Math.max(0.02, (e.clientY - rect.top) / rect.height)),
            );
          }}
        >
          {/* Quiet Contextual Floating Strip Pill (appears on hover/focus) */}
          {editable && (
            <div className={`gc-res-float-tools ${toolsPinned ? 'is-pinned' : ''}`} onClick={(e) => e.stopPropagation()}>
              <button
                ref={adjustPop.ref}
                type="button"
                className={`gc-res-float-btn ${hasAdjustments || adjustPop.open ? 'is-active' : ''}`}
                aria-label="Image adjustments and strip options"
                title="Invert, contrast, exposure & replace image"
                onClick={adjustPop.toggle}
              >
                <SlidersHorizontal />
              </button>
              {adjustPop.open && (
                <Popover anchor={adjustPop.ref.current} onClose={adjustPop.close} placement="bottom-end">
                  <div className="gc-res-adjust-pop">
                    <button
                      type="button"
                      className={`menu-item ${strip.invert ? 'is-checked' : ''}`}
                      onClick={() => onChangeStrip({ invert: !strip.invert })}
                    >
                      <Contrast /> Invert light / dark
                      {strip.invert && <Check className="gc-res-menu-check" />}
                    </button>
                    <div className="gc-res-sliders">
                      <label className="gc-res-slider-row">
                        <span>Contrast ({strip.contrast ?? 0})</span>
                        <input
                          type="range"
                          min={-50}
                          max={100}
                          value={strip.contrast ?? 0}
                          onChange={(e) => onChangeStrip({ contrast: Number(e.target.value) })}
                        />
                      </label>
                      <label className="gc-res-slider-row">
                        <span>Exposure ({strip.brightness ?? 0})</span>
                        <input
                          type="range"
                          min={-50}
                          max={50}
                          value={strip.brightness ?? 0}
                          onChange={(e) => onChangeStrip({ brightness: Number(e.target.value) })}
                        />
                      </label>
                      {hasAdjustments && (
                        <button type="button" className="btn btn-sm" onClick={() => onChangeStrip({ contrast: 0, brightness: 0, invert: false })}>
                          Reset image look
                        </button>
                      )}
                    </div>
                    <div className="menu-sep" />
                    <button
                      type="button"
                      className="menu-item"
                      onClick={() => {
                        adjustPop.close();
                        onChooseFile();
                      }}
                    >
                      <ImagePlus /> Replace image…
                    </button>
                    {stripCount > 1 && (
                      <button
                        type="button"
                        className="menu-item is-danger"
                        onClick={() => {
                          adjustPop.close();
                          onRemoveStrip();
                        }}
                      >
                        <Trash2 /> Remove strip
                      </button>
                    )}
                  </div>
                </Popover>
              )}

              <button
                type="button"
                className={`gc-res-float-btn ${cropping || strip.crop ? 'is-active' : ''}`}
                aria-pressed={cropping}
                aria-label={cropping ? 'Finish cropping' : 'Crop image'}
                title={cropping ? 'Finish cropping' : 'Crop gel or membrane'}
                onClick={() => setCropping((v) => !v)}
              >
                <Crop />
                {cropping && <span>Done</span>}
              </button>
              {cropping && strip.crop && (
                <button
                  type="button"
                  className="gc-res-float-btn"
                  aria-label="Reset crop"
                  title="Reset crop"
                  onClick={() => onChangeStrip((s) => remapStripForCrop(s, s.crop ?? [0, 0, 1, 1], undefined))}
                >
                  <span>Reset</span>
                </button>
              )}

              <button
                type="button"
                className={`gc-res-float-btn ${strip.quantify ? 'is-active' : ''}`}
                aria-pressed={!!strip.quantify}
                aria-label="Quantify relative lane intensity"
                title="Quantify relative lane intensity"
                onClick={() => onChangeStrip({ quantify: !strip.quantify })}
              >
                <BarChart3 />
              </button>
            </div>
          )}

          {resolved.error ? (
            <div className="gc-res-img-error">{resolved.error}</div>
          ) : !resolved.url ? (
            <div className="gc-res-img-loading">Loading image…</div>
          ) : cropping ? (
            <>
              <img
                ref={(el) => {
                  imgRef.current = el;
                  registerImageEl(strip.id, el);
                }}
                src={resolved.url}
                crossOrigin={/^https?:/i.test(resolved.url) ? 'anonymous' : undefined}
                alt={strip.label || data.title || 'Gel or blot'}
                className="gc-res-img-raw"
                style={{ filter: cssFilterFor(strip) }}
                draggable={false}
              />
              <div
                className="gc-res-crop-box"
                style={{
                  left: `${crop[0] * 100}%`,
                  top: `${crop[1] * 100}%`,
                  width: `${(crop[2] - crop[0]) * 100}%`,
                  height: `${(crop[3] - crop[1]) * 100}%`,
                }}
              >
                {(['nw', 'ne', 'sw', 'se'] as const).map((c) => (
                  <span key={c} className={`gc-res-crop-handle is-${c}`} onPointerDown={(e) => startCropDrag(e, c)} />
                ))}
              </div>
            </>
          ) : (
            <div className="gc-res-crop-viewport">
              <img
                ref={(el) => {
                  imgRef.current = el;
                  registerImageEl(strip.id, el);
                }}
                src={resolved.url}
                crossOrigin={/^https?:/i.test(resolved.url) ? 'anonymous' : undefined}
                alt={strip.label || data.title || 'Gel or blot'}
                className="gc-res-img-cropped"
                style={{
                  width: `${100 / cw}%`,
                  height: `${100 / ch}%`,
                  left: `${(-crop[0] / cw) * 100}%`,
                  top: `${(-crop[1] / ch) * 100}%`,
                  filter: cssFilterFor(strip),
                }}
                draggable={false}
              />

              {/* Subtle top lane alignment tick marks */}
              {data.lanes.map((l, idx) => (
                <span key={l.id} className="gc-res-lane-tick" style={{ left: `${laneX(data.lanes, idx) * 100}%` }} aria-hidden="true" />
              ))}

              {/* Annotated band markers */}
              {strip.bands.map((b) => {
                const isSelected = activeBandId === b.id;
                const isInline = b.style === 'inline';
                return (
                  <button
                    key={b.id}
                    type="button"
                    className={`gc-res-band-pin ${isInline ? 'is-inline' : 'is-margin'} ${isSelected ? 'is-selected' : ''}`}
                    style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%` }}
                    aria-label={`Band ${b.label}${b.mw ? ` (${b.mw})` : ''}`}
                    title={editable ? 'Click to edit · Drag to move' : `${b.label}${b.mw ? ` (${b.mw})` : ''}`}
                    onPointerDown={(e) => startBandDrag(e, b)}
                  >
                    <span className="gc-res-band-arrow" aria-hidden="true">
                      ◄
                    </span>
                    {isInline && (
                      <span className="gc-res-band-inline-tag">
                        {b.label}
                        {b.mw ? ` · ${b.mw}` : ''}
                      </span>
                    )}
                  </button>
                );
              })}

              {/* Gentle hover guide showing estimated MW or click prompt */}
              {hoverBandInfo && !activeBand && (
                <div className="gc-res-hover-guide" style={{ top: `${hoverBandInfo.y * 100}%` }} aria-hidden="true">
                  <span style={{ left: `${hoverBandInfo.x * 100}%` }}>{hoverBandInfo.est}</span>
                </div>
              )}

              {/* Band Editor Popover (portaled so narrow strips never clip or scroll) */}
              {activeBand && editable && (
                <Popover anchor={bandAnchorRect} onClose={() => setActiveBandId(null)}>
                  <div className="gc-res-band-pop" onClick={(e) => e.stopPropagation()}>
                    <div className="gc-res-band-pop-head">
                      <strong>Band label</strong>
                      <button type="button" className="icon-btn icon-btn-sm" aria-label="Close band editor" onClick={() => setActiveBandId(null)}>
                        <X />
                      </button>
                    </div>
                    <div className="gc-res-band-pop-fields">
                      <NodeInput
                        className="input"
                        aria-label="Band name or protein"
                        placeholder="Protein / band (e.g. GFP)"
                        value={activeBand.label}
                        autoFocus
                        onChange={(e) =>
                          onChangeStrip((s) => ({
                            ...s,
                            bands: s.bands.map((b) => (b.id === activeBand.id ? { ...b, label: e.target.value } : b)),
                          }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === 'Escape') {
                            e.stopPropagation();
                            setActiveBandId(null);
                          }
                        }}
                      />
                      <div className="gc-res-band-mw-row">
                        <NodeInput
                          className="input"
                          aria-label="Band molecular weight or size"
                          placeholder={`Size (e.g. 54 ${data.unit})`}
                          value={activeBand.mw ?? ''}
                          onChange={(e) =>
                            onChangeStrip((s) => ({
                              ...s,
                              bands: s.bands.map((b) => (b.id === activeBand.id ? { ...b, mw: e.target.value || undefined } : b)),
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === 'Escape') {
                              e.stopPropagation();
                              setActiveBandId(null);
                            }
                          }}
                        />
                        {strip.ladder.length >= 2 && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            title="Estimate size from ladder ticks"
                            onClick={() => {
                              const est = estimateBandSize(strip.ladder, activeBand.y);
                              if (est) {
                                onChangeStrip((s) => ({
                                  ...s,
                                  bands: s.bands.map((b) => (b.id === activeBand.id ? { ...b, mw: formatSize(est, data.unit) } : b)),
                                }));
                              }
                            }}
                          >
                            Auto
                          </button>
                        )}
                      </div>
                      <div className="gc-res-band-pop-foot">
                        <div className="gc-segmented" role="group" aria-label="Band label placement">
                          <button
                            type="button"
                            className={(activeBand.style ?? 'margin') === 'margin' ? 'active' : ''}
                            onClick={() =>
                              onChangeStrip((s) => ({
                                ...s,
                                bands: s.bands.map((b) => (b.id === activeBand.id ? { ...b, style: 'margin' } : b)),
                              }))
                            }
                          >
                            Margin
                          </button>
                          <button
                            type="button"
                            className={activeBand.style === 'inline' ? 'active' : ''}
                            onClick={() =>
                              onChangeStrip((s) => ({
                                ...s,
                                bands: s.bands.map((b) => (b.id === activeBand.id ? { ...b, style: 'inline' } : b)),
                              }))
                            }
                          >
                            On gel
                          </button>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          aria-label="Delete band annotation"
                          onClick={() => {
                            onChangeStrip((s) => ({ ...s, bands: s.bands.filter((b) => b.id !== activeBand.id) }));
                            setActiveBandId(null);
                          }}
                        >
                          <Trash2 />
                        </button>
                      </div>
                    </div>
                  </div>
                </Popover>
              )}
            </div>
          )}
        </div>

        {/* RIGHT COLUMN: Inline Probe Label & Publication Band Callouts */}
        <div className="gc-res-callouts">
          {(editable || strip.label.trim()) && (
            <NodeInput
              className={`gc-res-probe-input ${marginCallouts.length > 0 ? 'is-top' : 'is-centered'} ${!strip.label.trim() ? 'is-empty' : ''}`}
              aria-label={`Strip ${stripIndex + 1} probe or antibody label`}
              placeholder={editable ? (data.kind === 'blot' ? 'Probe (e.g. IB: α-GFP)' : 'Gel label…') : ''}
              value={strip.label}
              readOnly={!editable}
              onChange={(e) => onChangeStrip({ label: e.target.value })}
            />
          )}
          {marginCallouts.length > 0 && (
            <>
              <svg className="gc-res-callout-lines" viewBox={`0 0 26 ${stageH}`} preserveAspectRatio="none" aria-hidden="true">
                {marginCallouts.map(({ band, yPx, targetYPx }) => (
                  <path
                    key={band.id}
                    d={`M 1 ${targetYPx} L 11 ${targetYPx} L 18 ${yPx} L 25 ${yPx}`}
                    fill="none"
                    stroke="#334155"
                    strokeWidth="1.35"
                    strokeLinecap="round"
                  />
                ))}
              </svg>
              {marginCallouts.map(({ band, yPx }) => (
                <button
                  key={band.id}
                  type="button"
                  className={`gc-res-callout-item ${activeBandId === band.id ? 'is-selected' : ''}`}
                  style={{ top: `${yPx}px` }}
                  onClick={() => editable && setActiveBandId((cur) => (cur === band.id ? null : band.id))}
                >
                  <strong>{band.label || 'Band'}</strong>
                  {band.mw && <span>({band.mw})</span>}
                </button>
              ))}
            </>
          )}
        </div>
      </div>

      {/* Optional Densitometry Row */}
      {strip.quantify && densitometry && (
        <div className="gc-res-grid-row is-densitometry">
          <div className="gc-res-dens-head">Rel. int.</div>
          <div className="gc-res-dens-track">
            {data.lanes.map((lane, i) => (
              <span key={lane.id} className="gc-res-dens-val" style={{ left: `${laneX(data.lanes, i) * 100}%` }}>
                {densitometry[i] === null ? '—' : densitometry[i]!.toFixed(2)}
              </span>
            ))}
          </div>
          <div />
        </div>
      )}
    </div>
  );
}

/** Export the complete annotated publication figure (headers, conditions, ladder, strips, callouts) as a 2× crisp PNG. */
async function exportResultPng(data: ResultData, imgMap: Map<string, HTMLImageElement>): Promise<Blob | null> {
  const loadedStrips = data.strips.filter((s) => s.src && imgMap.get(s.id)?.naturalWidth);
  if (!loadedStrips.length) return null;

  const scale = 2;
  const stageW = 640;
  const leftW = 86;
  const rightW = 210;
  const condRows = data.conditionRows ?? [];
  const laneHeaderH = data.laneAngle === 45 ? 88 : 44;
  const titleH = data.title.trim() ? 38 : 12;
  const topH = titleH + laneHeaderH + condRows.length * 24 + 10;

  const stripHeights = loadedStrips.map((s) => {
    const img = imgMap.get(s.id)!;
    const [x0, y0, x1, y1] = s.crop ?? [0, 0, 1, 1];
    const ar = ((img.naturalWidth || 800) * Math.max(0.05, x1 - x0)) / ((img.naturalHeight || 400) * Math.max(0.05, y1 - y0));
    return Math.round(Math.min(480, Math.max(110, stageW / ar)));
  });

  const gapH = 14;
  const densH = (s: ResultStrip) => (s.quantify ? 26 : 0);
  const totalStripsH = stripHeights.reduce((acc, h, idx) => acc + h + densH(loadedStrips[idx]) + (idx > 0 ? gapH : 0), 0);
  const captionH = data.caption ? 34 : 14;
  const W = leftW + stageW + rightW;
  const H = topH + totalStripsH + captionH;

  const c = document.createElement('canvas');
  c.width = W * scale;
  c.height = H * scale;
  const ctx = c.getContext('2d')!;
  ctx.scale(scale, scale);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  if (data.title.trim()) {
    ctx.fillStyle = '#0f172a';
    ctx.font = '700 17px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(data.title.trim(), leftW, 12);
  }

  // Lane headers
  const laneBaseY = titleH + laneHeaderH - 8;
  data.lanes.forEach((lane, i) => {
    const lx = leftW + laneX(data.lanes, i) * stageW;
    ctx.save();
    ctx.translate(lx, laneBaseY);
    ctx.fillStyle = '#0f172a';
    ctx.font = `${lane.isLadder ? 'italic 600' : '650'} 13px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    if (data.laneAngle === 45) {
      ctx.rotate(-Math.PI / 4);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(lane.name, 0, 0);
    } else {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(lane.name, 0, 0);
    }
    ctx.restore();
  });

  // Condition matrix rows
  condRows.forEach((cond, rIdx) => {
    const ry = titleH + laneHeaderH + rIdx * 24 + 12;
    ctx.fillStyle = '#334155';
    ctx.font = '600 12px ui-sans-serif, -apple-system, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(cond, leftW - 10, ry);
    data.lanes.forEach((lane, i) => {
      const val = condValue(lane, cond);
      if (!val) return;
      const lx = leftW + laneX(data.lanes, i) * stageW;
      ctx.textAlign = 'center';
      ctx.fillStyle = '#0f172a';
      ctx.fillText(val, lx, ry);
    });
  });

  // Strips
  let curY = topH;
  loadedStrips.forEach((s, idx) => {
    const img = imgMap.get(s.id)!;
    const sh = stripHeights[idx];
    const [cx0, cy0, cx1, cy1] = s.crop ?? [0, 0, 1, 1];

    ctx.save();
    ctx.filter = cssFilterFor(s);
    ctx.drawImage(
      img,
      cx0 * img.naturalWidth,
      cy0 * img.naturalHeight,
      Math.max(1, (cx1 - cx0) * img.naturalWidth),
      Math.max(1, (cy1 - cy0) * img.naturalHeight),
      leftW,
      curY,
      stageW,
      sh,
    );
    ctx.restore();

    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(leftW, curY, stageW, sh);

    if (s.ladder.length > 0) {
      ctx.fillStyle = '#475569';
      ctx.font = '700 11px ui-sans-serif, -apple-system, sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText(data.unit, leftW - 10, curY - 2);
    }

    for (const m of s.ladder) {
      const my = curY + m.y * sh;
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(leftW - 6, my);
      ctx.lineTo(leftW, my);
      ctx.stroke();
      ctx.fillStyle = '#0f172a';
      ctx.font = '600 12px ui-sans-serif, -apple-system, sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(m.size), leftW - 9, my);
    }

    for (const b of s.bands) {
      const bx = leftW + b.x * stageW;
      const by = curY + b.y * sh;
      ctx.font = '700 12px ui-sans-serif, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const txt = b.style === 'inline' ? `◄ ${b.label}${b.mw ? ` (${b.mw})` : ''}` : '◄';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 3;
      ctx.strokeText(txt, bx + 3, by);
      ctx.fillStyle = '#dc2626';
      ctx.fillText(txt, bx + 3, by);
    }

    const hasProbe = Boolean(s.label.trim());
    const callouts = layoutMarginCallouts(s.bands, sh, hasProbe);
    if (hasProbe) {
      ctx.fillStyle = '#0f172a';
      ctx.font = '700 12.5px ui-sans-serif, -apple-system, sans-serif';
      ctx.textAlign = 'left';
      if (callouts.length > 0) {
        ctx.textBaseline = 'top';
        ctx.fillText(s.label.trim(), leftW + stageW + 10, curY + 2);
      } else {
        ctx.textBaseline = 'middle';
        ctx.fillText(s.label.trim(), leftW + stageW + 12, curY + sh / 2);
      }
    }
    for (const { band, yPx, targetYPx } of callouts) {
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(leftW + stageW + 2, curY + targetYPx);
      ctx.lineTo(leftW + stageW + 12, curY + targetYPx);
      ctx.lineTo(leftW + stageW + 20, curY + yPx);
      ctx.lineTo(leftW + stageW + 26, curY + yPx);
      ctx.stroke();

      ctx.fillStyle = '#0f172a';
      ctx.font = '650 12.5px ui-sans-serif, -apple-system, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const label = [band.label || 'Band', band.mw ? `(${band.mw})` : ''].filter(Boolean).join(' ');
      ctx.fillText(label, leftW + stageW + 30, curY + yPx);
    }

    if (s.quantify) {
      const dens = computeLaneDensitometry(img, s, data);
      if (dens) {
        const dy = curY + sh + 14;
        ctx.fillStyle = '#475569';
        ctx.font = '600 11px ui-sans-serif, sans-serif';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText('Rel. int.', leftW - 10, dy);
        data.lanes.forEach((_, i) => {
          ctx.textAlign = 'center';
          ctx.fillStyle = '#0f172a';
          ctx.fillText(dens[i] === null ? '—' : dens[i]!.toFixed(2), leftW + laneX(data.lanes, i) * stageW, dy);
        });
      }
    }

    curY += sh + densH(s) + gapH;
  });

  if (data.caption) {
    ctx.fillStyle = '#475569';
    ctx.font = '400 12px ui-sans-serif, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(data.caption, leftW, H - 22);
  }

  return new Promise<Blob | null>((done) => c.toBlob(done, 'image/png'));
}

/** Dialog to bulk-edit lanes and link stocks when desired (opened from the ⋯ menu). */
function LanesDialog({
  getData,
  update,
  linkLookup,
  close,
}: {
  getData: () => ResultData;
  update: (fn: (d: ResultData) => ResultData) => void;
  linkLookup: (ref: string) => { label: string; open: () => void } | null;
  close: () => void;
}) {
  const [, bump] = useState(0);
  const mutate = (fn: (d: ResultData) => ResultData) => {
    update(fn);
    bump((n) => n + 1);
  };
  const d = getData();
  return (
    <Dialog
      title="Lanes & linked stocks"
      icon={<ResultGelIcon className="gc-dialog-icon" />}
      onClose={close}
      footer={
        <>
          <button
            type="button"
            className="btn"
            onClick={() =>
              mutate((x) => ({
                ...x,
                lanes: [...x.lanes, { id: newResultId('l'), name: `Sample ${x.lanes.length}` }],
              }))
            }
          >
            <Plus /> Add lane
          </button>
          <button type="button" className="btn btn-primary" onClick={close}>
            Done
          </button>
        </>
      }
    >
      <ol className="gc-res-lanes-editor">
        {d.lanes.map((lane, i) => {
          const linked = lane.ref ? linkLookup(lane.ref) : null;
          return (
            <li key={lane.id}>
              <span className="gc-res-lane-num">{i + 1}</span>
              <input
                className="input"
                aria-label={`Lane ${i + 1} name`}
                value={lane.name}
                onChange={(e) =>
                  mutate((x) => ({
                    ...x,
                    lanes: x.lanes.map((l) => (l.id === lane.id ? { ...l, name: e.target.value } : l)),
                  }))
                }
              />
              <button
                type="button"
                className={`gc-res-chipbtn ${lane.isLadder ? 'is-active' : ''}`}
                onClick={() =>
                  mutate((x) => ({
                    ...x,
                    lanes: x.lanes.map((l) => (l.id === lane.id ? { ...l, isLadder: !l.isLadder || undefined } : l)),
                  }))
                }
              >
                Ladder
              </button>
              {lane.ref ? (
                <button
                  type="button"
                  className="gc-res-chipbtn is-active"
                  title={`Unlink ${linked?.label ?? lane.ref}`}
                  onClick={() =>
                    mutate((x) => ({
                      ...x,
                      lanes: x.lanes.map((l) => (l.id === lane.id ? { ...l, ref: undefined } : l)),
                    }))
                  }
                >
                  <Link2Off /> {lane.ref}
                </button>
              ) : (
                <button
                  type="button"
                  className="gc-res-chipbtn"
                  onClick={() =>
                    openDialog((closePicker) => (
                      <StockPicker
                        close={closePicker}
                        title={`Link Lane ${i + 1} (${lane.name}) to a stock`}
                        onPick={({ item }) =>
                          mutate((x) => ({
                            ...x,
                            lanes: x.lanes.map((l) =>
                              l.id === lane.id ? { ...l, ref: item.id, name: /^Sample \d+$/.test(l.name) && item.name ? item.name : l.name } : l,
                            ),
                          }))
                        }
                      />
                    ))
                  }
                >
                  <TestTubes /> Stock
                </button>
              )}
              {d.lanes.length > 1 && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  aria-label={`Remove lane ${i + 1}`}
                  onClick={() => mutate((x) => ({ ...x, lanes: x.lanes.filter((l) => l.id !== lane.id) }))}
                >
                  <X />
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </Dialog>
  );
}

export function ResultView({ node, updateAttributes, editor, getPos, deleteNode }: NodeViewProps) {
  const editable = useEditorState({ editor, selector: (s) => s.editor.isEditable });
  const ctx = useDocContext();
  const linkLookup = useLinkLookup(ctx.path);
  const data = useMemo(() => normalizeResult(node.attrs.data), [node.attrs.data]);

  const rootRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const lanesTrackRef = useRef<HTMLDivElement>(null);
  const imgMapRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const ladderPop = usePopover();

  const [draggingOver, setDraggingOver] = useState(false);

  const current = useCallback((): ResultData => {
    const pos = getPos();
    const n = typeof pos === 'number' ? editor.state.doc.nodeAt(pos) : null;
    return normalizeResult(n && n.type.name === 'result' ? n.attrs.data : node.attrs.data);
  }, [editor, getPos, node.attrs.data]);

  const update = useCallback((fn: (d: ResultData) => ResultData) => updateAttributes({ data: fn(current()) }), [current, updateAttributes]);

  useEffect(() => {
    if (focusNextResult && editable) {
      focusNextResult = false;
      requestAnimationFrame(() => titleRef.current?.focus());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const focusLane = (index: number) => {
    requestAnimationFrame(() => {
      const el = rootRef.current?.querySelector<HTMLInputElement>(`[data-lane-idx="${index}"]`);
      el?.focus();
      el?.select();
    });
  };

  const chooseFileForStrip = async (stripId: string) => {
    const files = await pickFiles({ accept: 'image/*,.tif,.tiff,.heic,.heif', multiple: false });
    if (!files[0]) return;
    try {
      const rel = await saveStripFile(files[0], ctx);
      update((d) => ({
        ...d,
        title: d.title || stem(files[0].name),
        strips: d.strips.map((s) => (s.id === stripId ? { ...s, src: rel } : s)),
      }));
    } catch (err) {
      toast(`Could not attach image: ${(err as Error).message}`, 'error');
    }
  };

  const addStrip = () => {
    const id = newResultId('s');
    update((d) => ({
      ...d,
      strips: [...d.strips, { id, src: '', label: d.kind === 'blot' ? 'IB: loading control' : '', ladder: [], bands: [] }],
    }));
    void chooseFileForStrip(id);
  };

  const onDropFile = async (e: DragEvent<HTMLDivElement>) => {
    if (!editable || !e.dataTransfer.files.length) return;
    const file = Array.from(e.dataTransfer.files).find(
      (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|tif|tiff|heic|heif)$/i.test(f.name),
    );
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    setDraggingOver(false);
    try {
      const rel = await saveStripFile(file, ctx);
      update((d) => {
        const emptyIdx = d.strips.findIndex((s) => !s.src);
        if (emptyIdx >= 0) {
          return {
            ...d,
            title: d.title || stem(file.name),
            strips: d.strips.map((s, idx) => (idx === emptyIdx ? { ...s, src: rel } : s)),
          };
        }
        return {
          ...d,
          strips: [...d.strips, { id: newResultId('s'), src: rel, label: '', ladder: [], bands: [] }],
        };
      });
    } catch (err) {
      toast(`Could not attach image: ${(err as Error).message}`, 'error');
    }
  };

  const startLaneDrag = (e: ReactPointerEvent, laneId: string) => {
    if (!editable) return;
    e.preventDefault();
    e.stopPropagation();
    const track = lanesTrackRef.current;
    if (!track) return;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const rect = track.getBoundingClientRect();
    const onMove = (ev: globalThis.PointerEvent) => {
      const nx = Math.round(Math.min(0.97, Math.max(0.03, (ev.clientX - rect.left) / rect.width)) * 10000) / 10000;
      update((d) => ({
        ...d,
        lanes: d.lanes.map((l) => (l.id === laneId ? { ...l, x: nx } : l)),
      }));
    };
    const onUp = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  const linkLaneToStock = (lane: ResultLane, index: number) =>
    openDialog((close) => (
      <StockPicker
        close={close}
        title={`Link Lane ${index + 1} (${lane.name}) to a stock`}
        onPick={({ item }) =>
          update((d) => ({
            ...d,
            lanes: d.lanes.map((l) =>
              l.id === lane.id ? { ...l, ref: item.id, name: /^Sample \d+$/.test(l.name) && item.name ? item.name : l.name } : l,
            ),
          }))
        }
      />
    ));

  const laneMenu = (lane: ResultLane, index: number): MenuItemSpec[] => [
    {
      label: lane.ref ? 'Link to another stock…' : 'Link to a stock…',
      icon: <TestTubes />,
      onSelect: () => linkLaneToStock(lane, index),
    },
    ...(lane.ref
      ? ([
          {
            label: 'Unlink stock',
            icon: <Link2Off />,
            onSelect: () => update((d) => ({ ...d, lanes: d.lanes.map((l) => (l.id === lane.id ? { ...l, ref: undefined } : l)) })),
          },
        ] as MenuItemSpec[])
      : []),
    {
      label: lane.isLadder ? 'Unmark ladder lane' : 'Mark as ladder lane',
      icon: <Ruler />,
      onSelect: () => update((d) => ({ ...d, lanes: d.lanes.map((l) => (l.id === lane.id ? { ...l, isLadder: !l.isLadder || undefined } : l)) })),
    },
    {
      label: 'Insert lane to the right',
      icon: <Plus />,
      onSelect: () => {
        update((d) => {
          const next = [...d.lanes];
          next.splice(index + 1, 0, { id: newResultId('l'), name: `Sample ${d.lanes.length}` });
          return { ...d, lanes: next };
        });
        focusLane(index + 1);
      },
    },
    ...(data.lanes.length > 1
      ? ([
          'sep',
          {
            label: 'Remove lane',
            icon: <Trash2 />,
            danger: true,
            onSelect: () => update((d) => ({ ...d, lanes: d.lanes.filter((l) => l.id !== lane.id) })),
          },
        ] as MenuItemSpec[])
      : []),
  ];

  const hasAnyImage = data.strips.some((s) => !!s.src);
  const hasLadder = (data.strips[0]?.ladder.length ?? 0) > 0;
  const hasCustomLaneX = data.lanes.some((l) => l.x !== undefined);

  const exportPng = () => {
    void exportResultPng(current(), imgMapRef.current).then((blob) => {
      if (!blob) return toast('Load an image first to export.', 'error');
      downloadBlob(blob, `${sanitizeFileName(current().title.trim() || 'result-figure')}.png`);
    });
  };

  const moreMenu = (): MenuItemSpec[] => [
    ...(editable
      ? ([
          {
            label: 'Edit lanes & link stocks…',
            icon: <TestTubes />,
            onSelect: () => openDialog((close) => <LanesDialog getData={current} update={update} linkLookup={linkLookup} close={close} />),
          },
          {
            label: 'Add condition row (+ / −)…',
            icon: <Plus />,
            onSelect: () =>
              void promptDialog({
                title: 'Add condition row',
                label: 'Treatment or condition (e.g. IPTG, Dox, MG132)',
                defaultValue: 'IPTG',
                confirmLabel: 'Add row',
              }).then((cond) => {
                const c = cond?.trim();
                if (!c) return;
                update((d) => ({
                  ...d,
                  conditionRows: [...new Set([...(d.conditionRows ?? []), c])],
                }));
              }),
          },
          {
            label: 'Add blot strip below…',
            icon: <ImagePlus />,
            onSelect: addStrip,
          },
          {
            label: data.laneAngle === 45 ? 'Horizontal lane labels' : '45° angled lane labels',
            icon: <SlidersHorizontal />,
            onSelect: () => update((d) => ({ ...d, laneAngle: d.laneAngle === 45 ? 0 : 45 })),
          },
          ...(hasCustomLaneX
            ? ([
                {
                  label: 'Reset lane spacing',
                  icon: <Ruler />,
                  onSelect: () => update((d) => ({ ...d, lanes: d.lanes.map(({ x: _x, ...rest }) => rest) })),
                },
              ] as MenuItemSpec[])
            : []),
          'sep',
        ] as MenuItemSpec[])
      : []),
    {
      label: 'Export annotated PNG',
      icon: <Download />,
      disabled: !hasAnyImage,
      onSelect: exportPng,
    },
    {
      label: 'Copy lane & band summary',
      icon: <Copy />,
      onSelect: () => {
        void writeClipboard(toDelimited(resultTable(current()))).then(() => toast('Copied result table to clipboard.', 'success'));
      },
    },
    ...(editable
      ? ([
          'sep',
          {
            label: 'Delete result',
            icon: <Trash2 />,
            danger: true,
            onSelect: () => deleteNode(),
          },
        ] as MenuItemSpec[])
      : []),
  ];

  const onLaneKey = (e: ReactKeyboardEvent<HTMLInputElement>, i: number) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (i + 1 < data.lanes.length) focusLane(i + 1);
      else e.currentTarget.blur();
    }
  };

  return (
    <NodeViewWrapper
      className={`gc-res ${draggingOver ? 'is-drop-target' : ''}`}
      data-drag-handle=""
      onFocus={() => {
        const pos = getPos();
        if (typeof pos === 'number') rememberInsertionPoint(editor, pos + node.nodeSize);
      }}
      onDragOver={(e: DragEvent<HTMLDivElement>) => {
        if (!editable) return;
        if (Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          setDraggingOver(true);
        }
      }}
      onDragLeave={() => setDraggingOver(false)}
      onDrop={(e: DragEvent<HTMLDivElement>) => void onDropFile(e)}
    >
      <div ref={rootRef} contentEditable={false}>
        {/* ── Calm Single-Row Header Bar (matches /buffer & /plate) ── */}
        <div className="gc-buffer-bar gc-res-bar">
          <ResultGelIcon className="gc-res-icon" />
          <NodeInput
            ref={titleRef}
            className="gc-buffer-name"
            aria-label="Result figure title"
            placeholder={!editable ? 'Result' : 'Result title, e.g. α-GFP Western blot'}
            value={data.title}
            readOnly={!editable}
            onChange={(e) => update((d) => ({ ...d, title: e.target.value }))}
          />

          {editable && hasAnyImage && (
            <>
              <button
                ref={ladderPop.ref}
                type="button"
                className="btn btn-sm gc-res-ladder-btn"
                aria-label="Ladder"
                title="Set molecular-weight or DNA ladder"
                onClick={ladderPop.toggle}
              >
                <Ruler /> {hasLadder ? `Ladder · ${data.unit}` : 'Ladder'}
              </button>
              {ladderPop.open && (
                <Popover anchor={ladderPop.ref.current} onClose={ladderPop.close} placement="bottom-end">
                  <div className="gc-res-ladder-pop">
                    <div className="gc-res-pop-unit-row">
                      <span>Unit</span>
                      <div className="gc-segmented" role="group" aria-label="Molecular weight or length unit">
                        {(['kDa', 'kb', 'bp'] as ResultUnit[]).map((u) => (
                          <button
                            key={u}
                            type="button"
                            className={data.unit === u ? 'active' : ''}
                            onClick={() => update((d) => ({ ...d, unit: u }))}
                          >
                            {u}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="menu-sep" />
                    {LADDER_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className="menu-item"
                        onClick={() => {
                          update((d) => ({
                            ...d,
                            kind: p.kind,
                            unit: p.unit,
                            strips: d.strips.map((s, idx) => (idx === 0 ? { ...s, ladder: buildLadderMarks(p.sizes) } : s)),
                          }));
                          ladderPop.close();
                        }}
                      >
                        <Sparkles /> {p.label}
                      </button>
                    ))}
                    <div className="menu-sep" />
                    <button
                      type="button"
                      className="menu-item"
                      onClick={() => {
                        ladderPop.close();
                        void promptDialog({
                          title: `Custom ladder sizes (${data.unit})`,
                          label: 'Comma-separated sizes from top to bottom',
                          defaultValue: data.unit === 'kDa' ? '250, 130, 100, 70, 55, 35, 25, 15' : '10, 6, 3, 2, 1.5, 1, 0.5',
                          confirmLabel: 'Set ladder',
                        }).then((txt) => {
                          if (!txt) return;
                          const nums = txt
                            .split(/[\s,;]+/)
                            .map(Number)
                            .filter((n) => Number.isFinite(n) && n > 0);
                          if (!nums.length) return;
                          update((d) => ({
                            ...d,
                            strips: d.strips.map((s, idx) => (idx === 0 ? { ...s, ladder: buildLadderMarks(nums) } : s)),
                          }));
                        });
                      }}
                    >
                      <Plus /> Custom sizes…
                    </button>
                    {hasLadder && (
                      <button
                        type="button"
                        className="menu-item is-danger"
                        onClick={() => {
                          update((d) => ({
                            ...d,
                            strips: d.strips.map((s, idx) => (idx === 0 ? { ...s, ladder: [] } : s)),
                          }));
                          ladderPop.close();
                        }}
                      >
                        <Trash2 /> Clear ladder
                      </button>
                    )}
                  </div>
                </Popover>
              )}
            </>
          )}

          {hasAnyImage && (
            <button type="button" className="icon-btn icon-btn-sm" aria-label="Export PNG" title="Export annotated PNG figure" onClick={exportPng}>
              <Download />
            </button>
          )}

          <MenuButton items={moreMenu} className="icon-btn icon-btn-sm" title="Result figure options">
            <MoreHorizontal />
          </MenuButton>
        </div>

        {/* ── Clean Publication Figure Mat ── */}
        <div className="gc-res-figure-scroll">
          <div className="gc-res-figure">
            {hasAnyImage && (
              <>
                {/* Top Lane Headers directly over wells */}
                <div className={`gc-res-grid-row is-lanes ${data.laneAngle === 45 ? 'is-angled' : ''}`}>
                  <div className="gc-res-lanes-left" />
                  <div ref={lanesTrackRef} className="gc-res-lanes-track">
                    {data.lanes.map((lane, i) => {
                      const xPct = laneX(data.lanes, i) * 100;
                      const linked = lane.ref ? linkLookup(lane.ref) : null;
                      return (
                        <div key={lane.id} className="gc-res-lane-col" style={{ left: `${xPct}%` } as CSSProperties}>
                          <div className="gc-res-lane-head">
                            <NodeInput
                              data-lane-idx={i}
                              className={`gc-res-lane-input ${lane.isLadder ? 'is-ladder' : ''}`}
                              aria-label={`Lane ${i + 1} label`}
                              value={lane.name}
                              readOnly={!editable}
                              size={Math.max(3, Math.min(16, lane.name.length + 1))}
                              onChange={(e) =>
                                update((d) => ({
                                  ...d,
                                  lanes: d.lanes.map((l) => (l.id === lane.id ? { ...l, name: e.target.value } : l)),
                                }))
                              }
                              onKeyDown={(e) => onLaneKey(e, i)}
                            />
                            {editable && (
                              <MenuButton items={() => laneMenu(lane, i)} className="gc-res-lane-more" title={`Lane ${i + 1} options`}>
                                <MoreHorizontal />
                              </MenuButton>
                            )}
                          </div>
                          {linked && (
                            <button type="button" className="gc-res-lane-ref" title={`Open ${linked.label}`} onClick={() => linked.open()}>
                              {lane.ref}
                            </button>
                          )}
                          {editable && (
                            <span
                              className="gc-res-lane-grip"
                              title={`Drag sideways to align Lane ${i + 1} with well`}
                              onPointerDown={(e) => startLaneDrag(e, lane.id)}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <div className="gc-res-lanes-right">
                    {editable && (
                      <button
                        type="button"
                        className="gc-res-add-lane"
                        aria-label="Add lane"
                        title="Add a lane"
                        onClick={() => {
                          const nextIdx = data.lanes.length;
                          update((d) => ({
                            ...d,
                            lanes: [...d.lanes, { id: newResultId('l'), name: `Sample ${d.lanes.length}` }],
                          }));
                          focusLane(nextIdx);
                        }}
                      >
                        <Plus />
                      </button>
                    )}
                  </div>
                </div>

                {/* Optional Condition Matrix (+ / −) */}
                {(data.conditionRows ?? []).map((cond) => (
                  <div key={cond} className="gc-res-grid-row is-cond">
                    <div className="gc-res-cond-name">
                      <span>{cond}</span>
                      {editable && (
                        <button
                          type="button"
                          className="gc-res-cond-del"
                          aria-label={`Remove ${cond} condition row`}
                          onClick={() =>
                            update((d) => ({
                              ...d,
                              conditionRows: (d.conditionRows ?? []).filter((c) => c !== cond),
                            }))
                          }
                        >
                          ×
                        </button>
                      )}
                    </div>
                    <div className="gc-res-cond-track">
                      {data.lanes.map((lane, i) => {
                        const val = condValue(lane, cond);
                        return (
                          <button
                            key={lane.id}
                            type="button"
                            className={`gc-res-cond-cell ${val === '+' ? 'is-plus' : ''}`}
                            style={{ left: `${laneX(data.lanes, i) * 100}%` }}
                            aria-label={`${cond} in ${lane.name}: ${val || 'empty'}`}
                            disabled={!editable}
                            onClick={() => {
                              if (!editable) return;
                              const next = val === '−' ? '+' : val === '+' ? '' : '−';
                              update((d) => ({
                                ...d,
                                lanes: d.lanes.map((l) => (l.id === lane.id ? { ...l, conditions: { ...(l.conditions ?? {}), [cond]: next } } : l)),
                              }));
                            }}
                          >
                            {val || '·'}
                          </button>
                        );
                      })}
                    </div>
                    <div />
                  </div>
                ))}
              </>
            )}

            {/* Gel / Blot Strips (stacked cleanly without chrome bars in between) */}
            {data.strips.map((strip, idx) => (
              <StripPanel
                key={strip.id}
                strip={strip}
                stripIndex={idx}
                stripCount={data.strips.length}
                data={data}
                editable={editable}
                vault={ctx.vault}
                folder={ctx.folder}
                onChangeStrip={(patch) =>
                  update((d) => ({
                    ...d,
                    strips: d.strips.map((s) => (s.id === strip.id ? (typeof patch === 'function' ? patch(s) : { ...s, ...patch }) : s)),
                  }))
                }
                onChooseFile={() => void chooseFileForStrip(strip.id)}
                onRemoveStrip={() => update((d) => ({ ...d, strips: d.strips.filter((s) => s.id !== strip.id) }))}
                registerImageEl={(sid, el) => {
                  if (el) imgMapRef.current.set(sid, el);
                  else imgMapRef.current.delete(sid);
                }}
              />
            ))}

            {/* Quiet Figure Legend & Contextual "+ Strip" Action */}
            {hasAnyImage && (editable || data.caption) && (
              <div className={`gc-res-grid-row is-caption ${!data.caption ? 'is-empty-caption' : ''}`}>
                <div />
                <NodeInput
                  className="gc-res-caption"
                  aria-label="Figure legend or loading notes"
                  placeholder={editable ? 'Add figure notes…' : ''}
                  value={data.caption ?? ''}
                  readOnly={!editable}
                  onChange={(e) => update((d) => ({ ...d, caption: e.target.value || undefined }))}
                />
                <div className="gc-res-caption-actions">
                  {editable && (
                    <button type="button" className="gc-res-quiet-action" onClick={addStrip}>
                      <Plus /> Add strip
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </NodeViewWrapper>
  );
}
