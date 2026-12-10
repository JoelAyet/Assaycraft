/**
 * Freezers on the Stocks page: the notebook's freezers with their shelves and the boxes on them,
 * and the box picked, place by place (A1, A2…). A place shows the stock whose tube is in it; picking
 * one says what it is, opens it, moves it or takes it out, and an empty one can be given a stock.
 *
 * On an Assaycraft server, a lab's shared space has its own freezers, and someone's own tube in a
 * lab's box shows to the others as taken; that version of this file (in Assaycraft_server) has
 * those. A notebook of one's own has one set of freezers: its space is '' throughout.
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import {
  Box as BoxIcon,
  Download,
  FileUp,
  Lock,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Snowflake,
  Trash2,
  ArrowRightLeft,
  TestTube,
} from 'lucide-react';
import { navigate, toast, useNotebook } from '../notebook/store';
import type { DocMeta } from '../notebook/model';
import { Dialog, MenuButton, confirmDialog, openDialog, promptDialog, type MenuItemSpec } from '../ui/overlay';
import { NewButton, ViewBar } from '../ui/PageHeader';
import { downloadFreezerTemplate, exportFreezerTemplate, openFreezerImport } from './openFreezerImport';
import {
  BOX_SIZES,
  TEMPERATURES,
  addBox,
  addFreezer,
  boxesPerDrawerOf,
  capacity,
  filled,
  firstFree,
  newFreezerId,
  placeText,
  placesOf,
  posName,
  putTube,
  rackOf,
  racksOfFreezer,
  removeBox,
  removeFreezer,
  renameSlots,
  rowName,
  sameTube,
  takeTube,
  updateBox,
  updateFreezer,
  type Box,
  type Freezer,
  type Freezers,
  type Slot,
} from './freezers';
import { changeFreezers, freezerPath, loadFreezers, moveTubeTo, useFreezers, writeLocation } from './freezerActions';
import { StockPicker } from './StockPicker';
import { stockIcon, View3DIcon } from '../ui/scienceIcons';
import type { Stage3D } from './VirtualFreezer3D';

const VirtualFreezer3D = lazy(() => import('./VirtualFreezer3D').then((m) => ({ default: m.VirtualFreezer3D })));

/** The notebook's spaces: one, its own (''). */
const SPACES = [''];
export function useSpaces(): string[] {
  return SPACES;
}

/** Read the freezers of every space (once, and again every 20 seconds while `live`). */
export function useAllFreezers(live = false) {
  const spaces = useSpaces();
  useEffect(() => {
    const load = () => void Promise.allSettled(spaces.map((s) => loadFreezers(s)));
    load();
    if (!live) return;
    const t = setInterval(() => document.visibilityState === 'visible' && load(), 20_000);
    window.addEventListener('focus', load);
    return () => {
      clearInterval(t);
      window.removeEventListener('focus', load);
    };
  }, [spaces, live]);
}

// ───────────── What is in a place ─────────────

interface Tube {
  slot: Slot;
  /** Someone else's own stock: they alone know what it is. */
  private: boolean;
  collection?: DocMeta;
  name: string;
}

function tubeOf(slot: Slot, docs: Record<string, DocMeta>): Tube {
  // (A tube of someone else's, in a box shared on a server, is not in a notebook of one's own.)
  if (slot.owner) return { slot, private: true, name: '' };
  const byPath = docs[slot.path];
  // Its collection, or (renamed since) the one that has its ID.
  const collection =
    byPath?.kind === 'stocks' && byPath.stockItems?.some((s) => s.id === slot.id)
      ? byPath
      : Object.values(docs).find((d) => d.kind === 'stocks' && d.stockItems?.some((s) => s.id === slot.id));
  return { slot, private: false, collection, name: collection?.stockItems?.find((s) => s.id === slot.id)?.name ?? '' };
}

/** "GS-0012" → ["GS-", "0012"], to show the number large in a small place. */
function idParts(id: string): [string, string] {
  const m = /^(.*?)(\d+)$/.exec(id);
  return m ? [m[1], m[2]] : ['', id];
}

const describe = (pos: string, t: Tube | null) =>
  !t
    ? `${pos}, free`
    : t.private
      ? `${pos}, taken by ${t.slot.owner}`
      : `${pos}, ${t.slot.id}${t.name ? ` ${t.name}` : ''}${t.collection ? '' : ' (no longer in Stocks)'}`;

// ───────────── A box, place by place ─────────────

export function BoxGrid({
  box,
  selected,
  onSelect,
  pickFree,
  label,
}: {
  box: Box;
  selected: string | null;
  onSelect: (pos: string) => void;
  /** Choosing where to put a tube: only free places can be chosen. */
  pickFree?: boolean;
  label: string;
}) {
  const docs = useNotebook((s) => s.docs);
  const ref = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState(selected ?? 'A1');
  useEffect(() => {
    if (selected) setFocus(selected);
  }, [selected]);
  const move = (e: KeyboardEvent, row: number, col: number) => {
    const d: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    const step = d[e.key];
    if (!step) return;
    e.preventDefault();
    const r = Math.min(box.rows - 1, Math.max(0, row + step[0]));
    const c = Math.min(box.cols - 1, Math.max(0, col + step[1]));
    const pos = posName(r, c);
    setFocus(pos);
    ref.current?.querySelector<HTMLButtonElement>(`[data-pos="${pos}"]`)?.focus();
  };
  return (
    <div className="gc-box-scroll">
      <div ref={ref} className="gc-box-grid" role="group" aria-label={label} style={{ '--cols': box.cols } as CSSProperties}>
        <span className="gc-box-corner" aria-hidden="true" />
        {Array.from({ length: box.cols }, (_, c) => (
          <span key={c} className="gc-box-colname" aria-hidden="true">
            {c + 1}
          </span>
        ))}
        {Array.from({ length: box.rows }, (_, r) => (
          <Row key={r} r={r}>
            {Array.from({ length: box.cols }, (_, c) => {
              const pos = posName(r, c);
              const slot = box.slots[pos];
              const t = slot ? tubeOf(slot, docs) : null;
              const [pre, num] = slot ? idParts(slot.id) : ['', ''];
              const state = !t ? 'is-free' : t.private ? 'is-private' : t.collection ? 'is-filled' : 'is-missing';
              return (
                <button
                  key={c}
                  type="button"
                  data-pos={pos}
                  className={`gc-box-cell ${state} ${selected === pos ? 'is-selected' : ''}`}
                  tabIndex={pos === focus ? 0 : -1}
                  aria-label={describe(pos, t)}
                  aria-pressed={selected === pos}
                  title={describe(pos, t)}
                  disabled={pickFree && !!slot}
                  onClick={() => {
                    setFocus(pos);
                    onSelect(pos);
                  }}
                  onKeyDown={(e) => move(e, r, c)}
                >
                  {t?.private ? (
                    <Lock />
                  ) : slot ? (
                    <>
                      <small>{pre}</small>
                      {num}
                    </>
                  ) : null}
                </button>
              );
            })}
          </Row>
        ))}
      </div>
    </div>
  );
}

function Row({ r, children }: { r: number; children: ReactNode }) {
  return (
    <>
      <span className="gc-box-rowname" aria-hidden="true">
        {rowName(r)}
      </span>
      {children}
    </>
  );
}

// ───────────── Dialogs ─────────────

function FreezerDialog({ freezer, close, onSave }: { freezer?: Freezer; close: () => void; onSave: (f: Omit<Freezer, 'id'>) => Promise<void> }) {
  const [name, setName] = useState(freezer?.name ?? '');
  const [temp, setTemp] = useState(freezer?.temp ?? '−80 °C');
  const [racks, setRacks] = useState(String(racksOfFreezer(freezer)));
  const [shelves, setShelves] = useState(String(freezer?.shelves ?? 4));
  const [boxesPerDrawer, setBoxesPerDrawer] = useState(String(boxesPerDrawerOf(freezer)));
  const [busy, setBusy] = useState(false);

  const nRacks = Math.min(12, Math.max(1, Math.round(Number(racks)) || 4));
  const nShelves = Math.min(20, Math.max(1, Math.round(Number(shelves)) || 4));
  const nBoxes = Math.min(12, Math.max(1, Math.round(Number(boxesPerDrawer)) || 4));

  const save = async () => {
    setBusy(true);
    try {
      await onSave({
        name: name.trim() || `${temp} freezer`,
        temp: temp.trim(),
        racks: nRacks,
        shelves: nShelves,
        boxesPerDrawer: nBoxes,
      });
      close();
    } catch (err) {
      toast(`Could not save the freezer: ${(err as Error).message}`, 'error');
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={freezer ? `Edit ${freezer.name}` : 'New freezer'}
      icon={<Snowflake className="gc-dialog-icon" />}
      onClose={close}
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>
            {freezer ? 'Save freezer' : 'Add freezer'}
          </button>
        </>
      }
    >
      <form
        className="gc-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="field">
          <label htmlFor="fz-name">Name</label>
          <input
            id="fz-name"
            className="input"
            value={name}
            placeholder={`${temp} freezer, room 204`}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </div>
        <div className="field">
          <label htmlFor="fz-temp">Temperature</label>
          <input id="fz-temp" className="input" list="fz-temps" value={temp} onChange={(e) => setTemp(e.target.value)} />
          <datalist id="fz-temps">
            {TEMPERATURES.map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
        </div>
        <div className="gc-freezer-dims">
          <div className="field">
            <label htmlFor="fz-racks">Racks</label>
            <input id="fz-racks" className="input" type="number" min={1} max={12} value={racks} onChange={(e) => setRacks(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="fz-shelves">Shelves / drawers</label>
            <input id="fz-shelves" className="input" type="number" min={1} max={20} value={shelves} onChange={(e) => setShelves(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="fz-boxes">Boxes per drawer</label>
            <input
              id="fz-boxes"
              className="input"
              type="number"
              min={1}
              max={12}
              value={boxesPerDrawer}
              onChange={(e) => setBoxesPerDrawer(e.target.value)}
            />
          </div>
        </div>
        <span className="field-hint">
          {nRacks} {nRacks === 1 ? 'rack' : 'racks'} × {nShelves} {nShelves === 1 ? 'drawer' : 'drawers'} × {nBoxes} {nBoxes === 1 ? 'box' : 'boxes'}{' '}
          per drawer ({nRacks * nShelves * nBoxes} box slots total).
        </span>
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

function BoxDialog({
  freezers,
  box,
  at,
  close,
  onSave,
}: {
  freezers: Freezers;
  box?: Box;
  /** A new box: the freezer (and shelf / rack / slot) to start with. */
  at?: { freezer: string; shelf?: number; rack?: number; depth?: number };
  close: () => void;
  onSave: (b: { name: string; freezer: string; shelf: number; rack: number; depth?: number; rows: number; cols: number }) => Promise<void>;
}) {
  const [name, setName] = useState(box?.name ?? `Box ${freezers.boxes.length + 1}`);
  const [freezer, setFreezer] = useState(box?.freezer ?? at?.freezer ?? freezers.freezers[0]?.id ?? '');
  const [shelf, setShelf] = useState(box?.shelf ?? at?.shelf ?? 1);
  const [rack, setRack] = useState(box ? rackOf(box) : (at?.rack ?? 1));
  const [depth, setDepth] = useState<number>(box?.depth ?? at?.depth ?? 0);
  const [size, setSize] = useState(0);
  const [busy, setBusy] = useState(false);
  const chosenFreezer = freezers.freezers.find((f) => f.id === freezer);
  const shelves = chosenFreezer?.shelves ?? 1;
  const maxRacks = Math.max(racksOfFreezer(chosenFreezer), box ? rackOf(box) : 1, at?.rack ?? 1);
  const maxBoxes = Math.max(boxesPerDrawerOf(chosenFreezer), box?.depth ?? 1, at?.depth ?? 1);
  const save = async () => {
    setBusy(true);
    try {
      await onSave({
        name: name.trim() || 'Box',
        freezer,
        shelf: Math.min(shelf, shelves),
        rack: Math.min(rack, maxRacks),
        depth: depth >= 1 ? Math.min(depth, maxBoxes) : undefined,
        rows: BOX_SIZES[size].rows,
        cols: BOX_SIZES[size].cols,
      });
      close();
    } catch (err) {
      toast(`Could not save the box: ${(err as Error).message}`, 'error');
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={box ? `Edit ${box.name}` : 'New box'}
      icon={<BoxIcon className="gc-dialog-icon" />}
      onClose={close}
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !freezer} onClick={() => void save()}>
            {box ? 'Save box' : 'Add box'}
          </button>
        </>
      }
    >
      <form
        className="gc-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="field">
          <label htmlFor="bx-name">Name</label>
          <input id="bx-name" className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </div>
        <div className="field">
          <label htmlFor="bx-freezer">Freezer</label>
          <select id="bx-freezer" className="input" value={freezer} onChange={(e) => setFreezer(e.target.value)}>
            {freezers.freezers.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
        <div className="gc-freezer-dims">
          <div className="field">
            <label htmlFor="bx-rack">Rack</label>
            <select id="bx-rack" className="input" value={Math.min(rack, maxRacks)} onChange={(e) => setRack(Number(e.target.value))}>
              {Array.from({ length: maxRacks }, (_, i) => (
                <option key={i} value={i + 1}>
                  Rack {i + 1}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="bx-shelf">Shelf</label>
            <select id="bx-shelf" className="input" value={Math.min(shelf, shelves)} onChange={(e) => setShelf(Number(e.target.value))}>
              {Array.from({ length: shelves }, (_, i) => (
                <option key={i} value={i + 1}>
                  Shelf {i + 1}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="bx-depth">Drawer slot</label>
            <select id="bx-depth" className="input" value={depth > maxBoxes ? maxBoxes : depth} onChange={(e) => setDepth(Number(e.target.value))}>
              <option value={0}>Next free</option>
              {Array.from({ length: maxBoxes }, (_, i) => (
                <option key={i} value={i + 1}>
                  {i === 0 ? '1 · front' : `Slot ${i + 1}`}
                </option>
              ))}
            </select>
          </div>
        </div>
        {!box && (
          <div className="field">
            <label htmlFor="bx-size">Size</label>
            <select id="bx-size" className="input" value={size} onChange={(e) => setSize(Number(e.target.value))}>
              {BOX_SIZES.map((s, i) => (
                <option key={i} value={i}>
                  {s.label}
                </option>
              ))}
            </select>
            <span className="field-hint">Rows are lettered A, B, C…, columns numbered 1, 2, 3….</span>
          </div>
        )}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/** Which spaces' freezers a stock can go in (a notebook of one's own has one). */
export const freezerSpacesFor = (_collectionPath: string, spaces: string[]) => spaces;

/** Put a stock's tube in a place, and say so in its Location. */
export async function placeTube(space: string, box: Box, pos: string, collection: DocMeta, id: string) {
  const slot: Slot = { path: collection.path, id };
  await changeFreezers(space, (f) => putTube(f, box.id, pos, slot), `${pos} has just been taken by someone else.`);
  await writeLocation(collection.path, id, box, pos);
}

/** Take a tube out; the stock's Location says where its other tube is, if it has one. */
async function takeOut(space: string, box: Box, pos: string, slot: Slot) {
  // Only the tube that was shown there: not one put in its place meanwhile.
  await changeFreezers(
    space,
    (f) => (sameTube(f.boxes.find((b) => b.id === box.id)?.slots[pos], slot) ? takeTube(f, box.id, pos) : null),
    'It was moved or taken out meanwhile.',
  );
  const all = useFreezers.getState();
  const other = Object.values(all).flatMap((f) => (f ? placesOf(f, slot.id, slot.path) : []))[0];
  await writeLocation(slot.path, slot.id, other?.box ?? null, other?.pos);
}

/** A collection renamed: its tubes follow it. */
export async function retargetTubes(from: string, to: string) {
  const all = useFreezers.getState();
  for (const [space, f] of Object.entries(all)) {
    if (!f?.boxes.some((b) => Object.values(b.slots).some((s) => s.path === from))) continue;
    await changeFreezers(space, (x) => renameSlots(x, from, to)).catch((err) => console.warn('Could not move the tubes of', from, err));
  }
}

/** Choose a box and a free place in it for a stock (from its details). */
export function openPlaceDialog(collection: DocMeta, id: string) {
  openDialog((close) => <PlaceDialog collection={collection} id={id} close={close} />);
}

function PlaceDialog({ collection, id, close }: { collection: DocMeta; id: string; close: () => void }) {
  const spaces = useSpaces();
  const all = useFreezers();
  const allowed = freezerSpacesFor(collection.path, spaces);
  const options = allowed.flatMap((space) =>
    (all[space]?.boxes ?? []).map((box) => ({ space, box, freezer: all[space]!.freezers.find((f) => f.id === box.freezer) })),
  );
  const [pick, setPick] = useState(0);
  const chosen = options[pick];
  const [pos, setPos] = useState<string | null>(chosen ? firstFree(chosen.box) : null);
  const [busy, setBusy] = useState(false);
  const choose = (i: number) => {
    setPick(i);
    setPos(options[i] ? firstFree(options[i].box) : null);
  };
  const save = async () => {
    if (!chosen || !pos) return;
    setBusy(true);
    try {
      // The stock's details show where it is now: no message over them.
      await placeTube(chosen.space, chosen.box, pos, collection, id);
      close();
    } catch (err) {
      toast(`Could not put it there: ${(err as Error).message}`, 'error');
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={`Put ${id} in a box`}
      icon={<Snowflake className="gc-dialog-icon" />}
      onClose={close}
      wide
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !pos} onClick={() => void save()}>
            {pos ? `Put in ${pos}` : 'Put in the box'}
          </button>
        </>
      }
    >
      {options.length === 0 ? (
        <div className="empty-state">
          <Snowflake />
          <p>No boxes yet. Add a freezer and its boxes under Stocks → Freezers.</p>
          <button
            className="btn btn-sm"
            onClick={() => {
              close();
              navigate({ name: 'stocks', path: freezerPath(allowed[0] ?? '') });
            }}
          >
            Open Freezers
          </button>
        </div>
      ) : (
        <div className="gc-place">
          <div className="field">
            <label htmlFor="pl-box">Box</label>
            <select id="pl-box" className="input" value={pick} onChange={(e) => choose(Number(e.target.value))}>
              {options.map((o, i) => (
                <option key={o.box.id} value={i}>
                  {placeText(o.freezer, o.box)} ({capacity(o.box) - filled(o.box)} free)
                </option>
              ))}
            </select>
          </div>
          {chosen && <BoxGrid box={chosen.box} selected={pos} onSelect={setPos} pickFree label={`Free places in ${chosen.box.name}`} />}
          {chosen && !firstFree(chosen.box) && <p className="muted">This box is full.</p>}
        </div>
      )}
    </Dialog>
  );
}

/** Move a tube to another place: of its box, or of another box of the same freezers. */
function MoveDialog({ space, box, pos, tube, close }: { space: string; box: Box; pos: string; tube: Tube; close: () => void }) {
  const freezers = useFreezers((s) => s[space]);
  const boxes = freezers?.boxes ?? [];
  const [boxId, setBoxId] = useState(box.id);
  const chosen = boxes.find((b) => b.id === boxId) ?? box;
  const [to, setTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const what = tube.private ? `${tube.slot.owner}’s tube` : tube.slot.id;
  const save = async () => {
    if (!to) return;
    setBusy(true);
    try {
      await moveTubeTo(space, { box, pos }, { box: chosen, pos: to }, tube.slot);
      // Within the box, the grid shows it; into another box, say where it went.
      if (chosen.id !== box.id) toast(`${what} is in ${chosen.name}, ${to}.`, 'success');
      close();
    } catch (err) {
      toast(`Could not move it: ${(err as Error).message}`, 'error');
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={`Move ${what}`}
      icon={<ArrowRightLeft className="gc-dialog-icon" />}
      onClose={close}
      wide
      footer={
        <>
          <span className="muted gc-footer-hint">
            From {box.name}, {pos}
          </span>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !to} onClick={() => void save()}>
            {to ? `Move to ${to}` : 'Pick a free place'}
          </button>
        </>
      }
    >
      <div className="gc-place">
        <div className="field">
          <label htmlFor="mv-box">Box</label>
          <select
            id="mv-box"
            className="input"
            value={chosen.id}
            onChange={(e) => {
              setBoxId(e.target.value);
              setTo(null);
            }}
          >
            {boxes.map((b) => (
              <option key={b.id} value={b.id}>
                {placeText(
                  freezers?.freezers.find((f) => f.id === b.freezer),
                  b,
                )}{' '}
                ({capacity(b) - filled(b)} free)
              </option>
            ))}
          </select>
        </div>
        <BoxGrid box={chosen} selected={to} onSelect={setTo} pickFree label={`Free places in ${chosen.name}`} />
        {!firstFree(chosen) && <p className="muted">This box is full.</p>}
      </div>
    </Dialog>
  );
}

// ───────────── The view ─────────────

export function FreezerView({ space, boxId, tabs }: { space: string; boxId?: string; tabs: ReactNode }) {
  const freezers = useFreezers((s) => s[space]);
  const docs = useNotebook((s) => s.docs);
  const readOnly = false;
  const spaces = useSpaces();
  const [pos, setPos] = useState<string | null>(null);
  const [boxFilter, setBoxFilter] = useState('');
  const [viewMode, setViewMode] = useState<'3d' | '2d'>('3d');
  useAllFreezers(true);

  const linkedBox = boxId ? freezers?.boxes.find((b) => b.id === boxId) : undefined;
  const linkedFreezer = boxId && !linkedBox ? freezers?.freezers.find((f) => f.id === boxId) : undefined;
  const box = linkedBox ?? (linkedFreezer ? freezers?.boxes.find((b) => b.freezer === linkedFreezer.id) : undefined) ?? freezers?.boxes[0];
  const freezer = linkedFreezer ?? (box ? freezers?.freezers.find((f) => f.id === box.freezer) : undefined);

  const [activeFreezerId, setActiveFreezerId] = useState<string | null>(() => linkedFreezer?.id ?? box?.freezer ?? freezers?.freezers[0]?.id ?? null);
  const [openRack, setOpenRack] = useState<number>(() => (box ? rackOf(box) : 1));
  const [openShelf, setOpenShelf] = useState<number>(() => box?.shelf ?? 1);
  const [stage, setStage] = useState<Stage3D>(() => (linkedFreezer ? 'freezer' : linkedBox ? 'box' : 'rack'));

  const activeFreezer = freezers?.freezers.find((f) => f.id === activeFreezerId) ?? freezer ?? freezers?.freezers[0];

  useEffect(() => {
    setPos(null);
    if (linkedFreezer) {
      setActiveFreezerId(linkedFreezer.id);
      const first = freezers?.boxes.find((b) => b.freezer === linkedFreezer.id);
      setOpenRack(first ? rackOf(first) : 1);
      setOpenShelf(first ? first.shelf : 1);
      setStage('freezer');
    } else if (linkedBox) {
      setActiveFreezerId(linkedBox.freezer);
      setOpenRack(rackOf(linkedBox));
      setOpenShelf(linkedBox.shelf);
      setStage('box');
    }
  }, [boxId, linkedFreezer?.id, linkedBox?.id]);

  useEffect(() => {
    if (!activeFreezer && freezers?.freezers[0]) setActiveFreezerId(freezers.freezers[0].id);
  }, [activeFreezer, freezers?.freezers]);

  const show = (b: Box) => {
    setActiveFreezerId(b.freezer);
    setOpenRack(rackOf(b));
    setOpenShelf(b.shelf);
    setStage('box');
    navigate({ name: 'stocks', path: freezerPath(space), id: b.id }, { replace: true });
  };

  const run = (what: string, p: Promise<unknown>) => p.catch((err: Error) => toast(`Could not ${what}: ${err.message}`, 'error'));
  const newFreezer = () =>
    openDialog((close) => (
      <FreezerDialog
        close={close}
        onSave={async (f) => {
          const id = newFreezerId('f');
          await changeFreezers(space, (x) => addFreezer(x, { id, ...f }));
          setActiveFreezerId(id);
          setOpenRack(1);
          setOpenShelf(1);
          setStage('rack');
        }}
      />
    ));
  const newBox = (at?: { freezer: string; shelf?: number; rack?: number; depth?: number }) => {
    if (!freezers?.freezers.length) return newFreezer();
    openDialog((close) => (
      <BoxDialog
        freezers={freezers}
        at={at}
        close={close}
        onSave={async (b) => {
          const id = newFreezerId('b');
          await changeFreezers(space, (x) => addBox(x, { id, ...b, slots: {} }));
          setActiveFreezerId(b.freezer);
          setOpenRack(b.rack);
          setOpenShelf(b.shelf);
          setStage('box');
          navigate({ name: 'stocks', path: freezerPath(space), id }, { replace: true });
        }}
      />
    ));
  };

  const freezerMenu = (f: Freezer): MenuItemSpec[] => {
    const exportItem: MenuItemSpec = {
      label: 'Export to Excel (.xlsx)',
      icon: <Download />,
      onSelect: () => void exportFreezerTemplate(f, freezers?.boxes ?? [], docs),
    };
    if (readOnly) return [exportItem];
    return [
      {
        label: 'New box here…',
        icon: <Plus />,
        onSelect: () => newBox({ freezer: f.id, shelf: f.id === activeFreezer?.id ? openShelf : 1, rack: f.id === activeFreezer?.id ? openRack : 1 }),
      },
      {
        label: 'Edit…',
        icon: <Pencil />,
        onSelect: () =>
          openDialog((close) => (
            <FreezerDialog freezer={f} close={close} onSave={async (p) => void (await changeFreezers(space, (x) => updateFreezer(x, f.id, p)))} />
          )),
      },
      exportItem,
      'sep',
      {
        label: 'Delete freezer',
        icon: <Trash2 />,
        danger: true,
        disabled: !!freezers?.boxes.some((b) => b.freezer === f.id),
        hint: freezers?.boxes.some((b) => b.freezer === f.id) ? 'Move or delete its boxes first' : undefined,
        onSelect: () =>
          void confirmDialog({ title: `Delete ${f.name}?`, message: 'It has no boxes in it.', confirmLabel: 'Delete freezer', danger: true }).then(
            (ok) =>
              ok &&
              run(
                'delete the freezer',
                changeFreezers(space, (x) => removeFreezer(x, f.id), 'Boxes were put in it meanwhile.'),
              ),
          ),
      },
    ];
  };

  const boxMenu = (b: Box): MenuItemSpec[] => [
    {
      label: 'Rename…',
      icon: <Pencil />,
      onSelect: () =>
        void promptDialog({ title: 'Rename box', label: 'Name', defaultValue: b.name }).then(
          (n) =>
            n?.trim() &&
            run(
              'rename the box',
              changeFreezers(space, (x) => updateBox(x, b.id, { name: n.trim() })),
            ),
        ),
    },
    {
      label: 'Move to another shelf or rack…',
      icon: <ArrowRightLeft />,
      onSelect: () =>
        freezers &&
        openDialog((close) => (
          <BoxDialog
            freezers={freezers}
            box={b}
            close={close}
            onSave={async (p) => {
              await changeFreezers(space, (x) =>
                updateBox(x, b.id, { name: p.name, freezer: p.freezer, shelf: p.shelf, rack: p.rack, depth: p.depth }),
              );
              setActiveFreezerId(p.freezer);
              setOpenShelf(p.shelf);
              setOpenRack(p.rack);
            }}
          />
        )),
    },
    'sep',
    {
      label: 'Delete box',
      icon: <Trash2 />,
      danger: true,
      disabled: filled(b) > 0,
      hint: filled(b) > 0 ? 'Take its tubes out first' : undefined,
      onSelect: () =>
        void confirmDialog({ title: `Delete ${b.name}?`, message: 'It is empty.', confirmLabel: 'Delete box', danger: true }).then(
          (ok) =>
            ok &&
            run(
              'delete the box',
              changeFreezers(space, (x) => removeBox(x, b.id), 'Tubes were put in it meanwhile.'),
            ),
        ),
    },
  ];

  const putHere = (b: Box, at: string) =>
    openDialog((close) => (
      <StockPicker
        close={close}
        title={`What is in ${b.name}, ${at}?`}
        filter={(c) => freezerSpacesFor(c.path, spaces).includes(space)}
        onPick={({ item, collection }) => void run('put it there', placeTube(space, b, at, collection, item.id))}
      />
    ));

  const moveFrom = (b: Box, at: string, t: Tube) => openDialog((close) => <MoveDialog space={space} box={b} pos={at} tube={t} close={close} />);
  const takeOutTheirs = (b: Box, at: string, t: Tube) =>
    void confirmDialog({
      title: `Take ${t.slot.owner}’s tube out?`,
      message: `${at} in ${b.name} becomes free. It is ${t.slot.owner}’s own stock: their stocks will say it is no longer in this box.`,
      confirmLabel: 'Take out',
    }).then((ok) => ok && run('take it out', takeOut(space, b, at, t.slot)));

  const tube = box && pos && box.slots[pos] ? tubeOf(box.slots[pos], docs) : null;
  const filterQ = boxFilter.trim().toLowerCase();
  const matchesBoxFilter = (b: Box): boolean => {
    if (!filterQ) return true;
    if (b.name.toLowerCase().includes(filterQ)) return true;
    const r = rackOf(b);
    if (`r${r}` === filterQ || `rack ${r}`.includes(filterQ)) return true;
    if (`d${b.shelf}` === filterQ || `drawer ${b.shelf}`.includes(filterQ) || `shelf ${b.shelf}`.includes(filterQ)) return true;
    return Object.values(b.slots).some((s) => s.id.toLowerCase().includes(filterQ) || tubeOf(s, docs).name.toLowerCase().includes(filterQ));
  };

  return (
    <div
      className="gc-freezer-body"
      onDragOver={(e) => {
        if (!readOnly && e.dataTransfer?.types.includes('Files')) e.preventDefault();
      }}
      onDrop={(e) => {
        if (readOnly) return;
        const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => /\.(xlsx|xlsm|csv|tsv|txt)$/i.test(f.name));
        if (files.length) {
          e.preventDefault();
          void openFreezerImport({ space, files });
        }
      }}
    >
      <ViewBar
        tools={
          <>
            {viewMode === '2d' && !!freezers?.freezers.length && (
              <button type="button" className="btn btn-sm" onClick={() => setViewMode('3d')}>
                <View3DIcon /> 3D freezer
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void downloadFreezerTemplate()}
              title="Download universal Excel template (.xlsx)"
            >
              <Download /> <span className="gc-btn-label">Template</span>
            </button>
            {!readOnly && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void openFreezerImport({ space })}
                  title="Import freezer map or stocks from Excel / CSV"
                >
                  <FileUp /> <span className="gc-btn-label">Import…</span>
                </button>
                <NewButton
                  what={freezers?.freezers.length ? 'box' : 'freezer'}
                  onClick={() =>
                    newBox(
                      activeFreezer
                        ? { freezer: activeFreezer.id, shelf: openShelf || box?.shelf || 1, rack: openRack || (box ? rackOf(box) : 1) }
                        : undefined,
                    )
                  }
                  more={[
                    { label: 'New freezer…', icon: <Snowflake />, onSelect: newFreezer },
                    { label: 'Import spreadsheet (.xlsx, .csv)…', icon: <FileUp />, onSelect: () => void openFreezerImport({ space }) },
                    { label: 'Download Excel template (.xlsx)', icon: <Download />, onSelect: () => void downloadFreezerTemplate() },
                  ]}
                />
              </>
            )}
          </>
        }
      >
        {tabs}
      </ViewBar>
      {!freezers ? (
        <div className="gc-stock-loading" />
      ) : freezers.freezers.length === 0 ? (
        <div className="empty-state">
          <Snowflake />
          <h3>No freezers yet</h3>
          <p>Add your −80 °C and −20 °C freezers, then slide out a rack, pull out a drawer and open a cryo box in 3D to place your tubes.</p>
          {!readOnly && (
            <div className="gc-empty-actions">
              <button className="btn btn-primary" onClick={newFreezer}>
                <Plus /> New freezer
              </button>
              <button className="btn" onClick={() => void openFreezerImport({ space })}>
                <FileUp /> Import spreadsheet…
              </button>
              <button className="btn" onClick={() => void downloadFreezerTemplate()}>
                <Download /> Download Excel template
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="gc-freezer-wrap">
          {viewMode === '3d' && activeFreezer && (
            <Suspense fallback={<div className="gc-freezer-3d-loading" />}>
              <VirtualFreezer3D
                freezers={freezers.freezers}
                activeFreezer={activeFreezer}
                boxes={freezers.boxes}
                activeBox={box}
                docs={docs}
                stage={stage}
                openRack={openRack}
                openShelf={openShelf}
                selectedPos={pos}
                readOnly={readOnly}
                onSelectFreezer={(fid) => {
                  setActiveFreezerId(fid);
                  const first = freezers.boxes.find((b) => b.freezer === fid);
                  setOpenRack(first ? rackOf(first) : 1);
                  setOpenShelf(first ? first.shelf : 1);
                  setStage('rack');
                }}
                onChangeStage={(next) => {
                  if (next.rack !== undefined) setOpenRack(next.rack);
                  if (next.shelf !== undefined) setOpenShelf(next.shelf);
                  if (next.box) {
                    show(next.box);
                  } else {
                    setStage(next.stage);
                  }
                }}
                onSelectPos={setPos}
                onRequestPutTube={putHere}
                onRequestNewBox={(at) => newBox(at)}
                onToggle2D={() => setViewMode('2d')}
              />
            </Suspense>
          )}

          <div className="gc-freezer">
            <nav className="gc-freezer-tree" aria-label="Freezers">
              {freezers.boxes.length >= 6 && (
                <label className="gc-freezer-filter">
                  <Search />
                  <input
                    type="search"
                    value={boxFilter}
                    onChange={(e) => setBoxFilter(e.target.value)}
                    placeholder="Filter boxes or tubes…"
                    aria-label="Filter boxes"
                  />
                </label>
              )}
              {freezers.freezers.map((f) => {
                const isCurrentFreezer = f.id === activeFreezer?.id;
                const unitBoxes = freezers.boxes.filter((b) => b.freezer === f.id);
                return (
                  <section key={f.id} className={`gc-freezer-unit ${isCurrentFreezer ? 'is-active' : ''}`}>
                    <header className="gc-freezer-unit-head">
                      <button
                        type="button"
                        className="gc-freezer-unit-pick"
                        aria-expanded={isCurrentFreezer}
                        onClick={() => {
                          setActiveFreezerId(f.id);
                          const first = unitBoxes[0];
                          setOpenRack(first ? rackOf(first) : 1);
                          setOpenShelf(first ? first.shelf : 1);
                          setStage('rack');
                        }}
                      >
                        <Snowflake />
                        <span className="gc-freezer-unit-name">
                          <strong>{f.name}</strong>
                          <small>{[f.temp, `${racksOfFreezer(f)}×${f.shelves}×${boxesPerDrawerOf(f)}`].filter(Boolean).join(' · ')}</small>
                        </span>
                      </button>
                      <MenuButton items={() => freezerMenu(f)} className="icon-btn icon-btn-sm" title={`${f.name} options`}>
                        <MoreHorizontal />
                      </MenuButton>
                    </header>
                    <ol className="gc-freezer-shelves">
                      {Array.from({ length: f.shelves }, (_, i) => i + 1).map((n) => {
                        const on = unitBoxes
                          .filter((b) => b.shelf === n && matchesBoxFilter(b))
                          .sort((a, b) => rackOf(a) - rackOf(b) || (a.depth ?? 99) - (b.depth ?? 99));
                        if (filterQ && on.length === 0) return null;
                        return (
                          <li key={n} className="gc-freezer-shelf">
                            <button
                              type="button"
                              className={`gc-freezer-shelf-label ${isCurrentFreezer && openShelf === n && stage === 'drawer' ? 'is-open' : ''}`}
                              onClick={() => {
                                setActiveFreezerId(f.id);
                                setOpenShelf(n);
                                if (on[0]) setOpenRack(rackOf(on[0]));
                                setStage('drawer');
                              }}
                            >
                              Drawer {n} <small>Shelf {n}</small>
                            </button>
                            <div className="gc-freezer-shelf-boxes">
                              {on.length === 0
                                ? !readOnly && (
                                    <button
                                      type="button"
                                      className="gc-freezer-add-box"
                                      onClick={() => newBox({ freezer: f.id, shelf: n, rack: openRack })}
                                    >
                                      + New cryo box
                                    </button>
                                  )
                                : on.map((b) => (
                                    <button
                                      key={b.id}
                                      type="button"
                                      className={`gc-freezer-box ${b.id === box?.id ? 'active' : ''}`}
                                      aria-current={b.id === box?.id ? 'true' : undefined}
                                      onClick={() => show(b)}
                                    >
                                      <BoxIcon />
                                      <span className="gc-freezer-box-name">{b.name}</span>
                                      <span className="gc-freezer-count">
                                        R{rackOf(b)} · {filled(b)}/{capacity(b)}
                                      </span>
                                    </button>
                                  ))}
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  </section>
                );
              })}
            </nav>

            {!box ? (
              <div className="empty-state gc-box-empty">
                <BoxIcon />
                <h3>No boxes yet</h3>
                <p>Slide out a rack, pull out a drawer and add a cryo box to start placing tubes.</p>
                {!readOnly && (
                  <button
                    className="btn btn-primary"
                    onClick={() => newBox(activeFreezer ? { freezer: activeFreezer.id, shelf: openShelf || 1, rack: openRack || 1 } : undefined)}
                  >
                    <Plus /> New box
                  </button>
                )}
              </div>
            ) : (
              <section className="gc-box" aria-label={box.name}>
                <header className="gc-box-head">
                  <div>
                    <h2>{box.name}</h2>
                    <span className="muted">
                      {freezer?.name} › Rack {rackOf(box)} › Drawer {box.shelf} · {filled(box)} of {capacity(box)} places taken
                    </span>
                  </div>
                  <div className="gc-box-head-actions">
                    {viewMode === '3d' && stage !== 'box' && (
                      <button type="button" className="btn btn-sm" onClick={() => show(box)}>
                        <View3DIcon /> Open in 3D
                      </button>
                    )}
                    {!readOnly && (
                      <MenuButton items={() => boxMenu(box)} className="icon-btn" title={`${box.name} options`}>
                        <MoreHorizontal />
                      </MenuButton>
                    )}
                  </div>
                </header>

                <div className="gc-box-place is-top" aria-live="polite">
                  {!pos ? (
                    <p className="muted">Pick a well in the 3D cryo box above or the 2D map below to inspect or place a tube.</p>
                  ) : !tube ? (
                    <>
                      <span className="gc-box-place-pos">{pos}</span>
                      <span className="gc-box-place-what muted">Free</span>
                      {!readOnly && (
                        <button className="btn btn-sm btn-primary" onClick={() => putHere(box, pos)}>
                          <TestTube /> Put a stock here…
                        </button>
                      )}
                    </>
                  ) : tube.private ? (
                    <>
                      <span className="gc-box-place-pos">{pos}</span>
                      <span className="gc-box-place-what">
                        <Lock /> {tube.slot.owner}’s own stock: only they see what it is.
                      </span>
                      {/* The box is the lab's: anyone in it can rearrange it, without seeing what the tube is. */}
                      {!readOnly && (
                        <>
                          <button className="btn btn-sm" onClick={() => moveFrom(box, pos, tube)}>
                            <ArrowRightLeft /> Move…
                          </button>
                          <button className="btn btn-sm" onClick={() => takeOutTheirs(box, pos, tube)}>
                            Take out
                          </button>
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <span className="gc-box-place-pos">{pos}</span>
                      <span className="gc-box-place-what">
                        {tube.collection && stockIcon(tube.collection.extra.stock)}
                        <span className="id-chip">{tube.slot.id}</span>
                        <span className="gc-box-place-name">{tube.name || (tube.collection ? '' : 'No longer in Stocks')}</span>
                        {tube.collection && <small className="muted">{tube.collection.title}</small>}
                      </span>
                      {tube.collection && (
                        <button className="btn btn-sm" onClick={() => navigate({ name: 'stocks', path: tube.collection!.path, id: tube.slot.id })}>
                          Open stock
                        </button>
                      )}
                      {!readOnly && (
                        <>
                          <button className="btn btn-sm" onClick={() => moveFrom(box, pos, tube)}>
                            <ArrowRightLeft /> Move…
                          </button>
                          <button className="btn btn-sm" onClick={() => void run('take it out', takeOut(space, box, pos, tube.slot))}>
                            Take out
                          </button>
                        </>
                      )}
                    </>
                  )}
                </div>

                <BoxGrid box={box} selected={pos} onSelect={setPos} label={`Places in ${box.name}`} />
              </section>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Where a stock's tubes are, in any space's freezers. */
export function useTubePlaces(collectionPath: string, id: string) {
  const all = useFreezers();
  return useMemo(
    () =>
      Object.entries(all).flatMap(([space, f]) =>
        f ? placesOf(f, id, collectionPath).map((p) => ({ ...p, space, text: placeText(p.freezer, p.box, p.pos) })) : [],
      ),
    [all, collectionPath, id],
  );
}
