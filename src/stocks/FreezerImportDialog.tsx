import { useMemo, useState } from 'react';
import { Box as BoxIcon, Download, FileSpreadsheet, Grid3x3, Plus, Snowflake, Table2, TestTubes, Wand2 } from 'lucide-react';
import { pickFiles } from '../lib/download';
import { readSpreadsheetFiles } from '../lib/xlsx';
import { getState, navigate, toast, useNotebook } from '../notebook/store';
import { Dialog, openDialog } from '../ui/overlay';
import { BOX_SIZES, parsePos, posName, TEMPERATURES } from './freezers';
import { freezerPath, loadFreezers, useFreezers } from './freezerActions';
import { downloadFreezerTemplate } from './openFreezerImport';
import { STOCK_TYPES } from './model';
import {
  analyzeWorkbookSheets,
  buildCandidateBoxes,
  dimsForOption,
  executeFreezerImport,
  rebuildAnalyzedSheetStocks,
  sanitizeStockPrefix,
  suggestBoxTargets,
  type AnalyzedSheet,
  type BoxSizeOption,
  type SheetMode,
} from './freezerImport';

const MODE_LABELS: Record<SheetMode, string> = {
  'freezer-map': '2D Freezer rack map',
  'box-grid': '2D Cryo-box well grid (A1…)',
  'box-table': 'Freezer box list (table)',
  'stock-table': 'Stock & tube table',
  skip: 'Skip sheet',
};

function modeIcon(mode: SheetMode) {
  if (mode === 'freezer-map') return <Snowflake />;
  if (mode === 'box-grid') return <Grid3x3 />;
  if (mode === 'box-table') return <BoxIcon />;
  if (mode === 'stock-table') return <TestTubes />;
  return <Table2 />;
}

function sizeKey(rows: number, cols: number): number {
  const i = BOX_SIZES.findIndex((s) => s.rows === rows && s.cols === cols);
  return i >= 0 ? i : 0;
}

export async function showFreezerImportDialog(opts: { space?: string; collectionPath?: string; files: File[] }): Promise<void> {
  const space = opts.space ?? '';
  const sheets = await readSpreadsheetFiles(opts.files);
  if (!sheets.length) throw new Error('No worksheets or rows found in the selected file.');
  const existingFreezers = useFreezers.getState()[space] ?? (await loadFreezers(space));
  let drafts = analyzeWorkbookSheets(sheets, existingFreezers, getState().docs);

  if (opts.collectionPath) {
    const enabledStockSheets = drafts.filter((d) => d.enabled && (d.mode === 'stock-table' || d.mode === 'box-grid'));
    if (enabledStockSheets.length === 1) {
      const targetDoc = getState().docs[opts.collectionPath];
      drafts = drafts.map((d) =>
        d.key === enabledStockSheets[0].key
          ? rebuildAnalyzedSheetStocks(
              d,
              {
                targetCollectionPath: opts.collectionPath!,
                ...(targetDoc ? { collectionTitle: targetDoc.title } : {}),
              },
              getState().docs,
            )
          : d,
      );
    }
  }

  openDialog((close) => <FreezerImportWizard initialDrafts={drafts} initialSpace={space} close={close} />);
}

function FreezerImportWizard({ initialDrafts, initialSpace, close }: { initialDrafts: AnalyzedSheet[]; initialSpace: string; close: () => void }) {
  const [drafts, setDrafts] = useState<AnalyzedSheet[]>(initialDrafts);
  const firstActive = initialDrafts.findIndex((d) => d.enabled);
  const [selectedIdx, setSelectedIdx] = useState<number>(firstActive >= 0 ? firstActive : 0);
  const [showAdvancedCols, setShowAdvancedCols] = useState(false);
  const [busy, setBusy] = useState(false);

  const docs = useNotebook((s) => s.docs);
  const existingFreezers = useFreezers((s) => s[initialSpace]);
  const existingCollections = useMemo(
    () =>
      Object.values(docs)
        .filter((d) => d.kind === 'stocks')
        .sort((a, b) => a.title.localeCompare(b.title)),
    [docs],
  );

  const candidates = useMemo(() => buildCandidateBoxes(existingFreezers, drafts), [existingFreezers, drafts]);
  const plannedFreezerOptions = useMemo(() => {
    const opts: { key: string; name: string }[] = [];
    for (const d of drafts) {
      if (!d.enabled || (d.mode !== 'freezer-map' && d.mode !== 'box-table')) continue;
      if (d.combineSections && d.sections.length > 1) {
        if (d.combinedTargetFreezerId === 'new') opts.push({ key: `planned-sec:${d.key}:combined`, name: d.combinedFreezerName || d.sheetName });
      } else {
        for (const sec of d.sections) {
          if (sec.targetFreezerId === 'new') opts.push({ key: `planned-sec:${sec.id}`, name: sec.name });
        }
      }
    }
    return opts;
  }, [drafts]);

  const sheet = drafts[Math.min(selectedIdx, drafts.length - 1)] ?? drafts[0];

  const updateSheet = (idx: number, fn: (d: AnalyzedSheet) => AnalyzedSheet) => {
    setDrafts((prev) => prev.map((d, i) => (i === idx ? fn(d) : d)));
  };

  const rematchAllUnassigned = (nextDrafts: AnalyzedSheet[]): AnalyzedSheet[] => {
    const cands = buildCandidateBoxes(existingFreezers, nextDrafts).map((c) => ({ ...c }));
    const reserved = new Set<string>();
    for (const d of nextDrafts) {
      if (!d.enabled || (d.mode !== 'stock-table' && d.mode !== 'box-grid')) continue;
      for (const a of Object.values(d.boxAssignments)) {
        if (a.target !== 'new' && a.target !== 'skip') {
          const cand = cands.find((c) => c.key === a.target);
          if (cand) {
            reserved.add(a.target);
            const g = d.parsedStocks.groups.find((x) => x.key === a.groupKey);
            if (g) cand.freeSlots = Math.max(0, cand.freeSlots - g.rows.length);
          }
        }
      }
    }
    return nextDrafts.map((d) => {
      if (d.mode !== 'stock-table' && d.mode !== 'box-grid') return d;
      const fresh = suggestBoxTargets(d, cands, reserved);
      const merged = { ...d.boxAssignments };
      for (const [gk, sugg] of Object.entries(fresh)) {
        const cur = merged[gk];
        if (!cur || cur.target === 'new' || (cur.target.startsWith('planned:') && !cands.some((c) => c.key === cur.target))) {
          merged[gk] = sugg;
          if (sugg.target !== 'new' && sugg.target !== 'skip') {
            reserved.add(sugg.target);
            const g = d.parsedStocks.groups.find((x) => x.key === gk);
            const cand = cands.find((c) => c.key === sugg.target);
            if (cand && g) cand.freeSlots = Math.max(0, cand.freeSlots - g.rows.length);
          }
        }
      }
      const firstMatch = Object.values(merged).find((a) => a.target !== 'new' && a.target !== 'skip');
      const candFreezer = firstMatch ? cands.find((c) => c.key === firstMatch.target)?.freezerKey : undefined;
      return {
        ...d,
        boxAssignments: merged,
        ...(candFreezer && d.targetFreezerKey === 'auto-new' ? { targetFreezerKey: candFreezer } : {}),
      };
    });
  };

  const previewWells = useMemo<string[]>(() => {
    if (!sheet || (sheet.mode !== 'stock-table' && sheet.mode !== 'box-grid') || !sheet.placeInFreezers) return [];
    const slice = sheet.parsedStocks.rows.slice(0, 8);
    if (!slice.length) return [];
    const takenByKey = new Map<string, Set<string>>();
    const initTakenByKey = new Map<string, Set<string>>();
    const cursorByKey = new Map<string, number>();
    const dimsByKey = new Map<string, { rows: number; cols: number }>();

    const getBoxDims = (target: string, groupKey: string) => {
      const cacheKey = target === 'new' ? `new:${groupKey}` : target;
      let cached = dimsByKey.get(cacheKey);
      if (cached) return cached;
      const cand = target !== 'new' && target !== 'skip' ? candidates.find((c) => c.key === target) : undefined;
      const grpRows = sheet.parsedStocks.groups.find((g) => g.key === groupKey)?.rows ?? [];
      let rows = cand ? cand.rows : dimsForOption(sheet.boxSizeOption, grpRows.length).rows;
      let cols = cand ? cand.cols : dimsForOption(sheet.boxSizeOption, grpRows.length).cols;
      const exBox = cand && !cand.isPlanned ? existingFreezers?.boxes.find((b) => b.id === cand.key) : undefined;
      const hasExistingTubes = Boolean(exBox && Object.keys(exBox.slots).length > 0);
      if (!hasExistingTubes && (cand || sheet.boxSizeOption === 'auto')) {
        const combinedRows =
          target !== 'new' && target !== 'skip'
            ? drafts
                .filter((d) => d.enabled && (d.mode === 'stock-table' || d.mode === 'box-grid') && d.placeInFreezers)
                .flatMap((d) => d.parsedStocks.groups.filter((g) => d.boxAssignments[g.key]?.target === target).flatMap((g) => g.rows))
            : grpRows;
        let maxR = 0;
        let maxC = 0;
        let maxLin = 0;
        for (const r of combinedRows) {
          if (!r.posHint) continue;
          if (r.posHint.startsWith('__LIN:') || r.posHint.startsWith('__SEQ:')) {
            maxLin = Math.max(maxLin, Number(r.posHint.slice(6)) || 0);
          } else {
            const p = parsePos(r.posHint);
            if (p) {
              maxR = Math.max(maxR, p.row + 1);
              maxC = Math.max(maxC, p.col + 1);
            }
          }
        }
        rows = Math.max(rows, maxR);
        cols = Math.max(cols, maxC);
        const needed = Math.max(combinedRows.length, maxLin);
        if (rows * cols < needed && needed <= 100) {
          rows = Math.max(rows, 10);
          cols = Math.max(cols, 10);
        }
      }
      cached = { rows, cols };
      dimsByKey.set(cacheKey, cached);
      return cached;
    };

    return slice.map((r) => {
      const assign = sheet.boxAssignments[r.groupKey];
      const target = assign?.target ?? 'new';
      if (target === 'skip') return 'Skip';
      const { rows, cols } = getBoxDims(target, r.groupKey);
      const stateKey = target === 'new' ? `new:${r.groupKey}` : target;
      let initTaken = initTakenByKey.get(stateKey);
      let taken = takenByKey.get(stateKey);
      if (!taken || !initTaken) {
        const exBox = target !== 'new' ? existingFreezers?.boxes.find((b) => b.id === target) : undefined;
        initTaken = new Set(exBox ? Object.keys(exBox.slots) : []);
        taken = new Set(initTaken);
        initTakenByKey.set(stateKey, initTaken);
        takenByKey.set(stateKey, taken);
      }
      let chosen: string | null = null;
      if (r.posHint) {
        if (r.posHint.startsWith('__SEQ:')) {
          const seqIdx = Number(r.posHint.slice(6)) - 1;
          const total = rows * cols;
          let freeSeen = 0;
          for (let idx = 0; idx < total; idx++) {
            const candPos = posName(Math.floor(idx / cols), idx % cols);
            if (!initTaken.has(candPos)) {
              if (freeSeen === seqIdx) {
                if (!taken.has(candPos)) {
                  chosen = candPos;
                  cursorByKey.set(stateKey, Math.max(cursorByKey.get(stateKey) ?? 0, idx + 1));
                }
                break;
              }
              freeSeen++;
            }
          }
        } else if (r.posHint.startsWith('__LIN:')) {
          const idx = Number(r.posHint.slice(6)) - 1;
          if (idx >= 0 && idx < rows * cols) {
            const candPos = posName(Math.floor(idx / cols), idx % cols);
            if (!taken.has(candPos)) {
              chosen = candPos;
              cursorByKey.set(stateKey, Math.max(cursorByKey.get(stateKey) ?? 0, idx + 1));
            }
          }
        } else {
          const parsed = parsePos(r.posHint);
          if (parsed && parsed.row < rows && parsed.col < cols) {
            const candPos = posName(parsed.row, parsed.col);
            if (!taken.has(candPos)) {
              chosen = candPos;
              cursorByKey.set(stateKey, Math.max(cursorByKey.get(stateKey) ?? 0, parsed.row * cols + parsed.col + 1));
            }
          }
        }
      }
      if (!chosen) {
        const total = rows * cols;
        const startIdx = Math.min(total, Math.max(0, cursorByKey.get(stateKey) ?? 0));
        for (let idx = startIdx; idx < total; idx++) {
          const candPos = posName(Math.floor(idx / cols), idx % cols);
          if (!taken.has(candPos)) {
            chosen = candPos;
            cursorByKey.set(stateKey, idx + 1);
            break;
          }
        }
      }
      if (chosen) taken.add(chosen);
      return chosen ?? 'Full';
    });
  }, [sheet, candidates, existingFreezers, drafts]);

  const addFiles = async () => {
    const picked = await pickFiles({ accept: '.xlsx,.xlsm,.csv,.tsv,.txt', multiple: true });
    if (!picked.length) return;
    try {
      const moreSheets = await readSpreadsheetFiles(picked);
      if (!moreSheets.length) return;
      const nextDrafts = analyzeWorkbookSheets([...drafts.map((d) => d.sheet), ...moreSheets], existingFreezers, docs);
      // Re-apply user edits by matching sheet key where names match, keeping new sheets intact
      const byKey = new Map(drafts.map((d) => [`${d.fileName}::${d.sheetName}`, d]));
      const merged = nextDrafts.map((nd) => {
        const old = byKey.get(`${nd.fileName}::${nd.sheetName}`);
        return old ?? nd;
      });
      setDrafts(rematchAllUnassigned(merged));
      toast(`Added ${moreSheets.length} ${moreSheets.length === 1 ? 'sheet' : 'sheets'}.`);
    } catch (err) {
      toast(`Could not read file: ${(err as Error).message}`, 'error');
    }
  };

  const totals = useMemo(() => {
    let freezers = 0;
    let mapBoxes = 0;
    let collections = 0;
    let stocks = 0;
    let stockBoxes = 0;
    const seenNewStockBoxes = new Set<string>();
    for (const d of drafts) {
      if (!d.enabled || d.mode === 'skip') continue;
      if (d.mode === 'freezer-map' || d.mode === 'box-table') {
        if (d.combineSections && d.sections.length > 1) {
          if (d.combinedTargetFreezerId === 'new') freezers++;
        } else {
          freezers += d.sections.filter((s) => s.targetFreezerId === 'new').length;
        }
        mapBoxes += d.sections.reduce((acc, s) => acc + s.boxes.length, 0);
      } else {
        if (d.parsedStocks.rows.length > 0 && (d.targetCollectionPath === 'new' || !d.parsedStocks.rows.every((r) => !!r.existingStockPath))) {
          collections++;
        }
        stocks += d.parsedStocks.rows.filter((r) => !r.existingStockPath).length;
        if (d.placeInFreezers) {
          for (const g of d.parsedStocks.groups) {
            const assign = d.boxAssignments[g.key];
            if (!assign || assign.target === 'new') {
              if (!seenNewStockBoxes.has(g.key)) {
                seenNewStockBoxes.add(g.key);
                stockBoxes++;
              }
            }
          }
        }
      }
    }
    return { freezers, boxes: mapBoxes + stockBoxes, collections, stocks };
  }, [drafts]);

  const runImport = async () => {
    setBusy(true);
    try {
      const summary = await executeFreezerImport({ drafts, freezerSpace: initialSpace });
      close();
      const parts = [
        summary.freezersCreated && `${summary.freezersCreated} ${summary.freezersCreated === 1 ? 'freezer' : 'freezers'}`,
        summary.boxesCreated && `${summary.boxesCreated} ${summary.boxesCreated === 1 ? 'box' : 'boxes'}`,
        summary.collectionsCreated && `${summary.collectionsCreated} ${summary.collectionsCreated === 1 ? 'collection' : 'collections'}`,
        summary.stocksImported && `${summary.stocksImported} ${summary.stocksImported === 1 ? 'stock' : 'stocks'}`,
        summary.tubesPlaced && `${summary.tubesPlaced} ${summary.tubesPlaced === 1 ? 'tube' : 'tubes'} placed`,
      ].filter(Boolean);
      toast(parts.length ? `Imported ${parts.join(' · ')}.` : 'Nothing imported.', parts.length ? 'success' : undefined);
      const targetId = summary.firstFreezerId ?? summary.firstBoxId;
      if (targetId) {
        navigate({ name: 'stocks', path: freezerPath(initialSpace), id: targetId });
      } else if (summary.collectionPaths[0]) {
        navigate({ name: 'stocks', path: summary.collectionPaths[0] });
      }
    } catch (err) {
      toast(`Could not import: ${(err as Error).message}`, 'error');
      setBusy(false);
    }
  };

  const fileNames = useMemo(() => [...new Set(drafts.map((d) => d.fileName))], [drafts]);
  const rawCols = useMemo(() => {
    if (!sheet) return [];
    const hrRow = sheet.sheet.grid[sheet.mapping.headerRow] ?? [];
    const maxW = Math.max(hrRow.length, ...sheet.sheet.grid.slice(sheet.mapping.headerRow + 1, sheet.mapping.headerRow + 10).map((r) => r.length));
    return Array.from({ length: maxW }, (_, i) => ({
      index: i,
      label: `${String.fromCharCode(65 + (i % 26))}: ${hrRow[i]?.trim() || `(column ${i + 1})`}`,
    }));
  }, [sheet]);

  const canImport = totals.freezers > 0 || totals.boxes > 0 || totals.stocks > 0;

  return (
    <Dialog
      title="Import freezers & stocks"
      icon={<FileSpreadsheet className="gc-dialog-icon" />}
      onClose={close}
      wide
      className="gc-import-dialog"
      footer={
        <>
          <span className="muted gc-footer-hint">
            {[
              totals.freezers && `${totals.freezers} ${totals.freezers === 1 ? 'freezer' : 'freezers'}`,
              totals.boxes && `${totals.boxes} ${totals.boxes === 1 ? 'box' : 'boxes'}`,
              totals.collections && `${totals.collections} ${totals.collections === 1 ? 'collection' : 'collections'}`,
              totals.stocks && `${totals.stocks} ${totals.stocks === 1 ? 'stock' : 'stocks'}`,
            ]
              .filter(Boolean)
              .join(' · ') || 'Select at least one sheet'}
          </span>
          <button type="button" className="btn" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={busy || !canImport} onClick={() => void runImport()}>
            {busy ? 'Importing…' : 'Import'}
          </button>
        </>
      }
    >
      <div className="gc-new-entry-grid gc-import-grid">
        <div className="gc-import-sidebar">
          <div className="gc-import-files-head">
            <span className="muted" title={fileNames.join(', ')}>
              {fileNames.length === 1 ? fileNames[0] : `${fileNames.length} files · ${drafts.length} sheets`}
            </span>
            <div className="gc-import-files-btns">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void downloadFreezerTemplate()}
                title="Download universal Excel template (.xlsx)"
              >
                <Download /> Template
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void addFiles()}>
                <Plus /> Add file…
              </button>
            </div>
          </div>
          <div className="gc-template-list gc-import-sheets" role="listbox" aria-label="Worksheets">
            {drafts.map((d, i) => (
              <div
                key={d.key}
                role="option"
                aria-selected={i === selectedIdx}
                className={`gc-template-option gc-import-sheet ${i === selectedIdx ? 'active' : ''} ${!d.enabled || d.mode === 'skip' ? 'is-muted' : ''}`}
                onClick={() => setSelectedIdx(i)}
              >
                <input
                  type="checkbox"
                  checked={d.enabled && d.mode !== 'skip'}
                  aria-label={`Include ${d.sheetName}`}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) =>
                    updateSheet(i, (cur) => ({
                      ...cur,
                      enabled: e.target.checked,
                      mode: e.target.checked && cur.mode === 'skip' ? (cur.detectedMode === 'skip' ? 'stock-table' : cur.detectedMode) : cur.mode,
                    }))
                  }
                />
                {modeIcon(d.mode)}
                <span>
                  <strong>{d.sheetName}</strong>
                  <small>
                    {d.mode === 'skip'
                      ? 'Skipped (notes / legend)'
                      : d.mode === 'freezer-map' || d.mode === 'box-table'
                        ? `${d.sections.length} ${d.sections.length === 1 ? 'freezer' : 'freezers'} · ${d.rowCount} boxes`
                        : `${d.parsedStocks.rows.length} stocks · ${d.parsedStocks.groups.length} ${d.parsedStocks.groups.length === 1 ? 'box' : 'boxes'}`}
                  </small>
                </span>
              </div>
            ))}
          </div>
        </div>

        {sheet && (
          <div className="gc-import-main">
            <div className="gc-import-sheet-head">
              <div>
                <h3>{sheet.sheetName}</h3>
                {fileNames.length > 1 && <small className="muted">{sheet.fileName}</small>}
              </div>
              <div className="field gc-import-mode">
                <label htmlFor="imp-mode">Interpret as</label>
                <select
                  id="imp-mode"
                  className="input"
                  value={sheet.mode}
                  onChange={(e) => {
                    const nextMode = e.target.value as SheetMode;
                    updateSheet(selectedIdx, (cur) => rebuildAnalyzedSheetStocks({ ...cur, enabled: nextMode !== 'skip' }, { mode: nextMode }, docs));
                  }}
                >
                  {(Object.keys(MODE_LABELS) as SheetMode[]).map((m) => (
                    <option key={m} value={m}>
                      {MODE_LABELS[m]}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {sheet.mode === 'skip' ? (
              <p className="muted gc-import-note">
                This sheet looks like notes or a legend and will be skipped. Change “Interpret as” above if you want to import it anyway.
              </p>
            ) : sheet.mode === 'freezer-map' || sheet.mode === 'box-table' ? (
              <div className="gc-import-section">
                {sheet.sections.length === 0 ? (
                  <p className="muted gc-import-note">
                    No rack or shelf coordinates were detected on this sheet. Try “Stock &amp; tube table” if this sheet lists items in rows.
                  </p>
                ) : (
                  <>
                    {sheet.sections.length > 1 && (
                      <div className="gc-import-card">
                        <label className="gc-check">
                          <input
                            type="checkbox"
                            checked={sheet.combineSections}
                            onChange={(e) => updateSheet(selectedIdx, (cur) => ({ ...cur, combineSections: e.target.checked }))}
                          />
                          <span>Combine all {sheet.sections.length} shelf compartments into one freezer (Drawers 1…N)</span>
                        </label>
                        {sheet.combineSections && (
                          <div className="gc-import-row-2">
                            <div className="field">
                              <label>Freezer name</label>
                              <input
                                className="input"
                                value={sheet.combinedFreezerName}
                                onChange={(e) => updateSheet(selectedIdx, (cur) => ({ ...cur, combinedFreezerName: e.target.value }))}
                              />
                            </div>
                            <div className="field">
                              <label>Temperature</label>
                              <input
                                className="input"
                                list="imp-temps"
                                value={sheet.combinedFreezerTemp}
                                onChange={(e) => updateSheet(selectedIdx, (cur) => ({ ...cur, combinedFreezerTemp: e.target.value }))}
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    <datalist id="imp-temps">
                      {TEMPERATURES.map((t) => (
                        <option key={t} value={t} />
                      ))}
                    </datalist>

                    <div className="gc-import-sections-list">
                      {sheet.sections.map((sec, sIdx) => (
                        <div key={sec.id} className="gc-import-card">
                          <div className="gc-import-card-head">
                            <strong>{sec.name}</strong>
                            <span className="pill">
                              {sec.racks} racks × {sec.shelves} drawers × {sec.boxesPerDrawer}/drawer · {sec.boxes.length} boxes
                            </span>
                          </div>
                          {!sheet.combineSections && (
                            <div className="gc-import-row-4">
                              <div className="field">
                                <label>Name</label>
                                <input
                                  className="input"
                                  value={sec.name}
                                  onChange={(e) =>
                                    updateSheet(selectedIdx, (cur) => ({
                                      ...cur,
                                      sections: cur.sections.map((x, xi) => (xi === sIdx ? { ...x, name: e.target.value } : x)),
                                    }))
                                  }
                                />
                              </div>
                              <div className="field">
                                <label>Temp</label>
                                <input
                                  className="input"
                                  list="imp-temps"
                                  value={sec.temp}
                                  onChange={(e) =>
                                    updateSheet(selectedIdx, (cur) => ({
                                      ...cur,
                                      sections: cur.sections.map((x, xi) => (xi === sIdx ? { ...x, temp: e.target.value } : x)),
                                    }))
                                  }
                                />
                              </div>
                              <div className="field">
                                <label>Target</label>
                                <select
                                  className="input"
                                  value={sec.targetFreezerId}
                                  onChange={(e) =>
                                    updateSheet(selectedIdx, (cur) => ({
                                      ...cur,
                                      sections: cur.sections.map((x, xi) => (xi === sIdx ? { ...x, targetFreezerId: e.target.value } : x)),
                                    }))
                                  }
                                >
                                  <option value="new">New freezer</option>
                                  {(existingFreezers?.freezers ?? []).map((f) => (
                                    <option key={f.id} value={f.id}>
                                      Merge: {f.name}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className="field">
                                <label>Default box size</label>
                                <select
                                  className="input"
                                  value={sizeKey(sec.boxSize.rows, sec.boxSize.cols)}
                                  onChange={(e) => {
                                    const chosen = BOX_SIZES[Number(e.target.value)] ?? BOX_SIZES[0];
                                    updateSheet(selectedIdx, (cur) => ({
                                      ...cur,
                                      sections: cur.sections.map((x, xi) =>
                                        xi === sIdx ? { ...x, boxSize: { rows: chosen.rows, cols: chosen.cols } } : x,
                                      ),
                                    }));
                                  }}
                                >
                                  {BOX_SIZES.map((sz, i) => (
                                    <option key={i} value={i}>
                                      {sz.label}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            </div>
                          )}

                          <div className="gc-import-preview-wrap">
                            <table className="gc-import-preview">
                              <thead>
                                <tr>
                                  <th>Box</th>
                                  <th>Rack</th>
                                  <th>Drawer</th>
                                  <th>Slot</th>
                                </tr>
                              </thead>
                              <tbody>
                                {sec.boxes.slice(0, 8).map((b) => (
                                  <tr key={b.id}>
                                    <td>{b.name}</td>
                                    <td>R{b.rack}</td>
                                    <td>D{b.shelf}</td>
                                    <td>{b.depth === 1 ? '1 (front)' : b.depth}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            {sec.boxes.length > 8 && <small className="muted">Showing 8 of {sec.boxes.length} boxes.</small>}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="gc-import-section">
                <div className="gc-import-card">
                  <div className="gc-import-row-4">
                    <div className="field">
                      <label>Target collection</label>
                      <select
                        className="input"
                        value={sheet.targetCollectionPath}
                        onChange={(e) =>
                          updateSheet(selectedIdx, (cur) => rebuildAnalyzedSheetStocks(cur, { targetCollectionPath: e.target.value }, docs))
                        }
                      >
                        <option value="new">New collection</option>
                        {existingCollections.map((c) => (
                          <option key={c.path} value={c.path}>
                            Append: {c.title}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label>Name</label>
                      <input
                        className="input"
                        value={sheet.collectionTitle}
                        disabled={sheet.targetCollectionPath !== 'new'}
                        onChange={(e) =>
                          updateSheet(selectedIdx, (cur) => rebuildAnalyzedSheetStocks(cur, { collectionTitle: e.target.value }, docs))
                        }
                      />
                    </div>
                    <div className="field">
                      <label>Kind</label>
                      <select
                        className="input"
                        value={sheet.stockTypeId}
                        disabled={sheet.targetCollectionPath !== 'new'}
                        onChange={(e) => updateSheet(selectedIdx, (cur) => ({ ...cur, stockTypeId: e.target.value }))}
                      >
                        {STOCK_TYPES.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label>ID prefix</label>
                      <input
                        className="input mono"
                        value={sheet.idPrefix}
                        onChange={(e) =>
                          updateSheet(selectedIdx, (cur) =>
                            rebuildAnalyzedSheetStocks(cur, { idPrefix: sanitizeStockPrefix(e.target.value, 'ST-') }, docs),
                          )
                        }
                      />
                    </div>
                  </div>

                  {sheet.mode === 'stock-table' && (
                    <div className="gc-import-mapping">
                      <div className="gc-import-row-5">
                        <div className="field">
                          <label>Header row</label>
                          <input
                            className="input"
                            type="number"
                            min={1}
                            max={Math.max(1, sheet.sheet.grid.length)}
                            value={sheet.mapping.headerRow + 1}
                            onChange={(e) => {
                              const hr = Math.max(0, Math.min(sheet.sheet.grid.length - 1, (Number(e.target.value) || 1) - 1));
                              updateSheet(selectedIdx, (cur) =>
                                rebuildAnalyzedSheetStocks(cur, { mapping: { ...cur.mapping, headerRow: hr } }, docs),
                              );
                            }}
                          />
                        </div>
                        <div className="field">
                          <label>ID col</label>
                          <select
                            className="input"
                            value={sheet.mapping.idCol}
                            onChange={(e) =>
                              updateSheet(selectedIdx, (cur) =>
                                rebuildAnalyzedSheetStocks(cur, { mapping: { ...cur.mapping, idCol: Number(e.target.value) } }, docs),
                              )
                            }
                          >
                            <option value={-1}>Auto-number</option>
                            {rawCols.map((c) => (
                              <option key={c.index} value={c.index}>
                                {c.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label>Name col</label>
                          <select
                            className="input"
                            value={sheet.mapping.nameCol}
                            onChange={(e) =>
                              updateSheet(selectedIdx, (cur) =>
                                rebuildAnalyzedSheetStocks(cur, { mapping: { ...cur.mapping, nameCol: Number(e.target.value) } }, docs),
                              )
                            }
                          >
                            <option value={-1}>Auto (Gene / Vector…)</option>
                            {rawCols.map((c) => (
                              <option key={c.index} value={c.index}>
                                {c.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label>Box col</label>
                          <select
                            className="input"
                            value={sheet.mapping.boxCol}
                            onChange={(e) =>
                              updateSheet(selectedIdx, (cur) =>
                                rebuildAnalyzedSheetStocks(cur, { mapping: { ...cur.mapping, boxCol: Number(e.target.value) } }, docs),
                              )
                            }
                          >
                            <option value={-1}>None (1 box / sheet)</option>
                            {rawCols.map((c) => (
                              <option key={c.index} value={c.index}>
                                {c.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label>Well / Pos col</label>
                          <select
                            className="input"
                            value={sheet.mapping.posCol}
                            onChange={(e) =>
                              updateSheet(selectedIdx, (cur) =>
                                rebuildAnalyzedSheetStocks(cur, { mapping: { ...cur.mapping, posCol: Number(e.target.value) } }, docs),
                              )
                            }
                          >
                            <option value={-1}>Auto by box size (A1, A2…)</option>
                            {rawCols.map((c) => (
                              <option key={c.index} value={c.index}>
                                {c.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <button type="button" className="btn btn-sm gc-import-adv-btn" onClick={() => setShowAdvancedCols((v) => !v)}>
                        {showAdvancedCols ? 'Hide' : 'More'} location columns (Freezer, Rack, Drawer, Row/Col)…
                      </button>
                      {showAdvancedCols && (
                        <div className="gc-import-row-4">
                          {(
                            [
                              ['freezerCol', 'Freezer col'],
                              ['rackCol', 'Rack col'],
                              ['shelfCol', 'Drawer / Shelf col'],
                              ['depthCol', 'Slot / Depth col'],
                            ] as const
                          ).map(([fieldKey, label]) => (
                            <div key={fieldKey} className="field">
                              <label>{label}</label>
                              <select
                                className="input"
                                value={sheet.mapping[fieldKey]}
                                onChange={(e) =>
                                  updateSheet(selectedIdx, (cur) =>
                                    rebuildAnalyzedSheetStocks(cur, { mapping: { ...cur.mapping, [fieldKey]: Number(e.target.value) } }, docs),
                                  )
                                }
                              >
                                <option value={-1}>None</option>
                                {rawCols.map((c) => (
                                  <option key={c.index} value={c.index}>
                                    {c.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="gc-import-card">
                  <div className="gc-import-card-head">
                    <label className="gc-check">
                      <input
                        type="checkbox"
                        checked={sheet.placeInFreezers}
                        onChange={(e) => updateSheet(selectedIdx, (cur) => ({ ...cur, placeInFreezers: e.target.checked }))}
                      />
                      <strong>Place tubes into virtual freezer boxes</strong>
                    </label>
                    {sheet.placeInFreezers && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        title="Auto-match boxes against freezers by name"
                        onClick={() => setDrafts((prev) => rematchAllUnassigned(prev))}
                      >
                        <Wand2 /> Auto-match
                      </button>
                    )}
                  </div>

                  {sheet.placeInFreezers && (
                    <>
                      <div className="gc-import-row-2">
                        <div className="field">
                          <label>Default freezer for new boxes</label>
                          <select
                            className="input"
                            value={sheet.targetFreezerKey}
                            onChange={(e) => updateSheet(selectedIdx, (cur) => ({ ...cur, targetFreezerKey: e.target.value }))}
                          >
                            <option value="auto-new">
                              {(existingFreezers?.freezers.length ?? 0) > 0 || plannedFreezerOptions.length > 0
                                ? 'First available freezer'
                                : 'Create new −80 °C freezer'}
                            </option>
                            {plannedFreezerOptions.map((pf) => (
                              <option key={pf.key} value={pf.key}>
                                Planned: {pf.name}
                              </option>
                            ))}
                            {(existingFreezers?.freezers ?? []).map((f) => (
                              <option key={f.id} value={f.id}>
                                Existing: {f.name}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label>Cryo-box size</label>
                          <select
                            className="input"
                            value={sheet.boxSizeOption}
                            onChange={(e) =>
                              updateSheet(selectedIdx, (cur) =>
                                rebuildAnalyzedSheetStocks(cur, { boxSizeOption: e.target.value as BoxSizeOption }, docs),
                              )
                            }
                          >
                            <option value="auto">Auto (9 × 9 up to 81, 10 × 10 up to 100)</option>
                            <option value="9x9">9 × 9 (81 tubes)</option>
                            <option value="10x10">10 × 10 (100 tubes)</option>
                            <option value="8x12">8 × 12 (96 tubes)</option>
                            <option value="5x5">5 × 5 (25 tubes)</option>
                          </select>
                        </div>
                      </div>

                      <div className="gc-import-boxmap">
                        {sheet.parsedStocks.groups.map((g) => {
                          const assign = sheet.boxAssignments[g.key] ?? { groupKey: g.key, target: 'new', newBoxName: g.label };
                          const matched = candidates.find((c) => c.key === assign.target);
                          return (
                            <div key={g.key} className="gc-import-boxmap-row">
                              <span className="gc-import-boxmap-src">
                                <strong>{g.label}</strong>
                                <small className="muted">{g.rows.length} tubes</small>
                              </span>
                              <select
                                className="input"
                                value={assign.target}
                                onChange={(e) =>
                                  updateSheet(selectedIdx, (cur) => ({
                                    ...cur,
                                    boxAssignments: {
                                      ...cur.boxAssignments,
                                      [g.key]: { ...assign, target: e.target.value },
                                    },
                                  }))
                                }
                              >
                                <option value="new">Create new box: {assign.newBoxName}</option>
                                {candidates.map((c) => (
                                  <option key={c.key} value={c.key}>
                                    {c.isPlanned ? 'Planned' : 'Existing'}: {c.name} ({c.freezerName} · R{c.rack}·D{c.shelf}, {c.freeSlots} free)
                                  </option>
                                ))}
                                <option value="skip">Don’t place in freezer</option>
                              </select>
                              {matched && <span className="pill tone-green">Matched</span>}
                            </div>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>

                <div className="gc-import-card">
                  <div className="gc-import-card-head">
                    <strong>Preview</strong>
                    <span className="muted">
                      Showing {Math.min(8, sheet.parsedStocks.rows.length)} of {sheet.parsedStocks.rows.length} stocks
                    </span>
                  </div>
                  <div className="gc-import-preview-wrap">
                    <table className="gc-import-preview">
                      <thead>
                        <tr>
                          <th>ID</th>
                          <th>Name</th>
                          <th>Box</th>
                          {sheet.placeInFreezers && <th>Well</th>}
                          {sheet.parsedStocks.columns.slice(2, 5).map((c) => (
                            <th key={c}>{c}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {sheet.parsedStocks.rows.slice(0, 8).map((r, ri) => (
                          <tr key={`${r.id}-${ri}`}>
                            <td className="mono">{r.id}</td>
                            <td>{r.name}</td>
                            <td className="muted">
                              {r.existingStockPath
                                ? 'Link existing'
                                : (sheet.boxAssignments[r.groupKey]?.target &&
                                    candidates.find((c) => c.key === sheet.boxAssignments[r.groupKey].target)?.name) ||
                                  r.rawBox ||
                                  sheet.collectionTitle}
                            </td>
                            {sheet.placeInFreezers && <td className="mono">{previewWells[ri] ?? '—'}</td>}
                            {sheet.parsedStocks.columns.slice(2, 5).map((c, ci) => (
                              <td key={c} className="muted">
                                {r.values[ci + 2] ?? ''}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
