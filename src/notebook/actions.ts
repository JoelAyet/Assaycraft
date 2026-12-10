/**
 * Notebook operations: open/scan, read/write docs, create entries/templates/boards/cards,
 * rename, move, trash. The store holds every doc's metadata; open editors register a body getter
 * so all writes (body or metadata) for a path go through one debounced, serialized pipeline.
 */
import type { JSONContent } from '@tiptap/core';
import { strFromU8, strToU8, zipSync, unzipSync } from 'fflate';
import type { Vault } from '../fs/types';
import { copyFile, moveDir, moveFile, releasePath, uniquePath, walk } from '../fs/ops';
import {
  basename,
  dirname,
  encodeLinkPath,
  extname,
  isInside,
  isRelativeFileLink,
  join,
  relative,
  resolveLink,
  safeDecode,
  sanitizeFileName,
  setAsciiFileNames,
  splitPath,
  stem,
} from '../lib/path';
import { localDate, localIso, timeOfDay } from '../lib/dates';
import { moveReminder, setReminderDone } from '../reminders/model';
import {
  builtinValues,
  collectVariables,
  expandIncludes,
  fillVariables,
  lintTemplate,
  markAssets,
  relocateAssets,
  resetFlows,
  type IncludeResolver,
} from '../templates/engine';

import { joinFrontMatter, splitFrontMatter } from './frontmatter';
import {
  DEFAULT_ENTRY_STATUSES,
  EXAMPLE_FOLDER,
  EXAMPLE_STOCK_NOTE,
  LAYOUT,
  backlinksOf,
  boardCards,
  cardNoun,
  frontMatterFromMeta,
  isExample,
  metaFromFrontMatter,
  slugify,
  type BoardCards,
  type ColorName,
  type DocKind,
  type DocMeta,
  type NotebookConfig,
  type Revision,
  type StatusOption,
} from './model';
import {
  clearStoredTabs,
  defaultConfig,
  getState,
  hashToRoute,
  isTabbableDoc,
  loadStoredTabs,
  navigate,
  openPeek,
  setState,
  toast,
  withTabForRoute,
  type SaveState,
} from './store';
import { FIGURE_SRC } from '../pdf/types';
import type { ConvertedPdf } from '../pdf/convert';
import { bodyFacts } from './text';
import { replaceFlowStep, setFlowStepDate } from '../flow/model';
import { columnRoles, parseStockTable, stockType, writeStockTable, type StockTable } from '../stocks/model';
import { citationKey, refExtra, refFromMeta, type RefInfo } from '../literature/model';
import { TRASH_DIR, TRASH_INDEX, listTrash, parseTrashIndex, serializeTrashIndex, type TrashItem, type TrashRecord } from './trash';
import { flushHistory, HISTORY_DIR, historyPathFor, moveHistory, readHistory, recordVersion, versionTexts } from '../history/store';
import { fingerprint } from '../sync/crypto';
import { noteResolved, useResolvedPages } from '../sync/resolved';
import { ACTIVITY_FILE, flushActivity, forgetEdit, importActivity, loadActivity, recordEdit, reloadActivity } from './activity';
import { loadMetaCache, saveMetaCache } from './cache';
import { SyncableVault } from '../sync/vault';
import { setSyncHooks, startSync, stopSync } from '../sync/manager';
import { startFeed, stopFeed } from '../calendar/feed';
import { clearExternalCalendars } from '../calendar/external';

// ───────────────────────────── helpers ─────────────────────────────

function vault(): Vault {
  const v = getState().vault;
  if (!v) throw new Error('No notebook is open');
  return v;
}

export function kindForPath(path: string, fmKind?: unknown): DocKind | null {
  if (extname(path) !== '.md') return null;
  if (isInside(path, LAYOUT.boards)) return basename(path) === LAYOUT.boardFile ? 'board' : 'card';
  if (isInside(path, LAYOUT.templates)) {
    if (fmKind === 'subtemplate' || fmKind === 'template') return fmKind;
    return isInside(path, LAYOUT.subtemplates) ? 'subtemplate' : 'template';
  }
  if (isInside(path, LAYOUT.projects)) return 'entry';
  if (isInside(path, LAYOUT.protocols)) return 'protocol';
  if (isInside(path, LAYOUT.stocks)) return 'stocks';
  if (isInside(path, LAYOUT.notes)) return 'note';
  if (isInside(path, LAYOUT.literature)) return 'reference';
  return null;
}

function skipEntry(e: { name: string; kind: string }) {
  return e.name.startsWith('.') || (e.kind === 'directory' && e.name === LAYOUT.attachments);
}

export function projectOf(path: string): string {
  const parts = splitPath(path);
  return parts[0] === LAYOUT.projects && parts.length > 2 ? parts[1] : '';
}

export function boardFolderOf(cardPath: string): string {
  return dirname(cardPath);
}

/** Attachments folder of a doc: "<folder>/attachments/<id>" */
export function attachmentsDir(path: string, id: string): string {
  return join(dirname(path), LAYOUT.attachments, id || stem(path));
}

function setSave(saveState: SaveState) {
  if (getState().saveState !== saveState) setState({ saveState });
}

// ───────────────────────────── open / scan ─────────────────────────────

const isConfigFile = (path: string) => path === LAYOUT.config || (LAYOUT.legacyConfigs as readonly string[]).includes(path);

async function loadConfig(v: Vault): Promise<NotebookConfig | null> {
  // Notebooks made before the app was renamed keep their settings in labcraft.json (or genecraft.json): move it.
  const legacy = (await v.stat(LAYOUT.config)) ? undefined : await findAsync(LAYOUT.legacyConfigs, async (p) => !!(await v.stat(p)));
  if (legacy) {
    const text = await v.readText(legacy);
    let moved = text;
    try {
      moved = JSON.stringify({ ...JSON.parse(text), app: 'assaycraft' }, null, 2) + '\n';
    } catch {
      // Unreadable: move it as it is, and the defaults apply below.
    }
    await v.write(LAYOUT.config, moved);
    await v.remove(legacy).catch(() => {});
  }
  if (!(await v.stat(LAYOUT.config))) return null;
  try {
    const raw = JSON.parse(await v.readText(LAYOUT.config)) as Partial<NotebookConfig>;
    const base = defaultConfig(v.name);
    return {
      ...base,
      ...raw,
      app: 'assaycraft',
      version: 1,
      entryStatuses: Array.isArray(raw.entryStatuses) && raw.entryStatuses.length ? raw.entryStatuses : DEFAULT_ENTRY_STATUSES,
    };
  } catch {
    return defaultConfig(v.name);
  }
}

export async function saveConfig(patch: Partial<NotebookConfig>) {
  const config = { ...getState().config, ...patch };
  setState({ config });
  await vault().write(LAYOUT.config, JSON.stringify(config, null, 2) + '\n');
}

async function findAsync<T>(items: readonly T[], test: (item: T) => Promise<boolean>): Promise<T | undefined> {
  for (const item of items) if (await test(item)) return item;
  return undefined;
}

/** Version history and activity of notebooks made before the app was renamed are in .labcraft: move them. */
async function moveLegacyAppDir(v: Vault) {
  // Both there (an old copy of the app wrote to the old folder again): keep the old one as it is rather than mix them.
  if (!(await v.exists(LAYOUT.legacyAppDir)) || (await v.exists(LAYOUT.appDir))) return;
  await moveDir(v, LAYOUT.legacyAppDir, LAYOUT.appDir);
}

async function readMeta(v: Vault, path: string, kindHint: DocKind, mtime: number): Promise<DocMeta | null> {
  const text = await v.readText(path);
  const { data, body } = splitFrontMatter(text);
  const kind = kindForPath(path, data.kind) ?? kindHint;
  const fallback = kind === 'board' ? basename(dirname(path)) : stem(path).replace(/^[A-Z]{1,6}-\d+\s+/, '');
  const meta = metaFromFrontMatter(path, kind, data, fallback);
  return { ...meta, mtime, ...bodyFacts(body, kind) };
}

export async function scanVault(v: Vault, prev: Record<string, DocMeta>): Promise<{ docs: Record<string, DocMeta>; folders: string[] }> {
  const docs: Record<string, DocMeta> = {};
  const folders: string[] = [];
  const files: string[] = [];
  const roots = [LAYOUT.projects, LAYOUT.protocols, LAYOUT.stocks, LAYOUT.templates, LAYOUT.boards, LAYOUT.notes, LAYOUT.literature];
  const walked = await Promise.all(roots.map((root) => walk(v, root, skipEntry).then((entries) => ({ root, entries }))));
  for (const { root, entries } of walked) {
    for (const e of entries) {
      if (e.kind === 'directory') {
        if (root === LAYOUT.projects) folders.push(e.path);
      } else if (extname(e.path) === '.md') files.push(e.path);
    }
  }
  const queue = [...files];
  const worker = async () => {
    for (let path = queue.shift(); path; path = queue.shift()) {
      try {
        const stat = await v.stat(path);
        if (!stat) continue;
        const old = prev[path];
        if (old && old.mtime === stat.lastModified) {
          docs[path] = old;
          continue;
        }
        const kind = kindForPath(path);
        if (!kind) continue;
        const meta = await readMeta(v, path, kind, stat.lastModified);
        if (meta) docs[path] = meta;
      } catch (err) {
        console.warn('Could not read', path, err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, Math.max(1, files.length)) }, worker));
  folders.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
  for (const p of Object.keys(docs)) renamedTo.delete(p);
  return { docs, folders };
}

let cacheTimer: ReturnType<typeof setTimeout> | undefined;
let cachedUnicodeNames: boolean | undefined;
function persistMetaCache(v: Vault, docs: Record<string, DocMeta>, unicodeNames?: boolean) {
  if (unicodeNames !== undefined) cachedUnicodeNames = unicodeNames;
  clearTimeout(cacheTimer);
  cacheTimer = setTimeout(() => {
    if (getState().vault?.id === v.id) void saveMetaCache(v.id, { docs, unicodeNames: cachedUnicodeNames });
  }, 1500);
}

/** Whether the folder can store file names such as "CaCl₂ 10 µM.md". */
async function supportsUnicodeNames(v: Vault): Promise<boolean> {
  if (v.kind === 'browser') return true;
  const probe = '.assaycraft-name-test-µ₂';
  try {
    await v.write(probe, '');
  } catch {
    // Nothing was created. Do not try to remove it: on such systems the name may resolve to the folder itself.
    return false;
  }
  await v.remove(probe).catch(() => undefined);
  return true;
}

let openGen = 0;

/**
 * Mark that a notebook is being opened (while checking folder permission or scanning).
 * Returns a generation token; if `cancelOpenNotebook()` is called or another open starts,
 * `isOpenCurrent(gen)` becomes false and the in-flight open stops before touching the store.
 */
export function beginOpening(info: { id?: string; name: string }): number {
  const gen = ++openGen;
  setState({ loading: true, opening: info });
  return gen;
}

export function isOpenCurrent(gen: number): boolean {
  return gen === openGen;
}

export function finishOpening(gen: number) {
  if (gen === openGen) setState({ loading: false, opening: null });
}

/** Stop an in-progress open (e.g. a slow or hung folder on startup), unlocking the Welcome screen. */
export function cancelOpenNotebook() {
  openGen++;
  setState({ loading: false, opening: null });
}

/** Open a notebook, creating it first in an empty folder. Resolves true when it was just created. */
export async function openNotebook(opened: Vault, opts: { seed?: boolean; gen?: number } = {}): Promise<boolean> {
  // Every change goes through this wrapper, so a connected phone or computer can be sent it.
  const v = opened instanceof SyncableVault ? opened : new SyncableVault(opened);
  const gen = opts.gen ?? beginOpening({ id: v.id, name: v.name });
  if (!isOpenCurrent(gen)) {
    v.close();
    return false;
  }
  setState({ loading: true, opening: { id: v.id, name: v.name } });
  const aborted = () => {
    if (isOpenCurrent(gen)) return false;
    v.close();
    return true;
  };
  try {
    const [configLoaded, cached] = await Promise.all([loadConfig(v), loadMetaCache(v.id)]);
    if (aborted()) return false;
    const unicodeNames = cached?.unicodeNames !== undefined ? cached.unicodeNames : await supportsUnicodeNames(v);
    if (aborted()) return false;
    cachedUnicodeNames = unicodeNames;
    setAsciiFileNames(!unicodeNames);
    let config = configLoaded;
    const created = !config;
    if (!config) {
      await moveLegacyAppDir(v).catch((err) => console.warn('Could not move .labcraft to .assaycraft:', err));
      if (aborted()) return false;
      config = defaultConfig(v.name);
      await v.write(LAYOUT.config, JSON.stringify(config, null, 2) + '\n');
      for (const d of [
        LAYOUT.projects,
        LAYOUT.protocols,
        LAYOUT.stocks,
        LAYOUT.templates,
        LAYOUT.subtemplates,
        LAYOUT.boards,
        LAYOUT.notes,
        LAYOUT.literature,
      ])
        await v.mkdir(d);
      if (opts.seed !== false) {
        const { seedNotebook } = await import('./seed');
        await seedNotebook(v, config);
      }
      if (aborted()) return false;
    }
    const loadLegacyAndActivity = async () => {
      if (!created) await moveLegacyAppDir(v).catch((err) => console.warn('Could not move .labcraft to .assaycraft:', err));
      await loadActivity(v);
    };
    const [{ docs, folders }] = await Promise.all([scanVault(v, created ? {} : (cached?.docs ?? {})), loadLegacyAndActivity()]);
    if (aborted()) return false;
    const initialRoute = hashToRoute(typeof location !== 'undefined' ? location.hash : '');
    const restoredTabs = created ? [] : loadStoredTabs(v.id).filter((p, i, arr) => arr.indexOf(p) === i && isTabbableDoc(p, docs));
    const openTabs = withTabForRoute(restoredTabs, initialRoute, docs);
    setState({ vault: v, config, docs, folders, trash: [], docKeys: {}, openTabs, loading: false, opening: null, route: initialRoute });
    // Load the trash and persist the refreshed metadata index in the background so the UI opens immediately.
    void loadTrash();
    persistMetaCache(v, docs, unicodeNames);
    warnDuplicateIds();
    void startSync(v).catch((err) => console.warn('Could not start syncing with paired devices', err));
    void startFeed(v.id);
    return created;
  } catch (err) {
    finishOpening(gen);
    v.close();
    throw err;
  }
}

/** Thrown when changes could not be saved before something that would lose them. */
export class UnsavedChangesError extends Error {
  constructor() {
    super('Some changes could not be saved');
    this.name = 'UnsavedChangesError';
  }
}

/** Close the notebook (Switch notebook). Refuses while changes could not be saved, unless `discard` is set. */
export async function closeNotebook(opts: { discard?: boolean } = {}) {
  if (!(await flushAllWrites()) && !opts.discard) throw new UnsavedChangesError();
  openGen++;
  clearTimeout(cacheTimer);
  cacheTimer = undefined;
  cachedUnicodeNames = undefined;
  for (const t of pending.values()) clearTimeout(t);
  pending.clear();
  for (const r of retries.values()) clearTimeout(r.timer);
  retries.clear();
  failedWrites.clear();
  unsavedBodies.clear();
  metaDirty.clear();
  openBodies.clear();
  externalListeners.clear();
  lastWritten.clear();
  lastBodies.clear();
  sessions.clear();
  quietReloads.clear();
  beforeDone.clear();
  reserved.clear();
  blankDrafts.clear();
  freshTitles.clear();
  renamedTo.clear();
  warnedIds.clear();
  clearTimeout(remoteRescan);
  remoteRescan = undefined;
  remotePaths.clear();
  clearTimeout(conflictTimer);
  conflictTimer = undefined;
  conflicts.length = 0;
  clearTimeout(resolvedTimer);
  resolvedTimer = undefined;
  resolvedNow.length = 0;
  stopSync();
  stopFeed();
  clearExternalCalendars();
  useResolvedPages.setState({ list: [] });
  await loadActivity(null);
  const closingVault = getState().vault;
  if (opts.discard && closingVault) clearStoredTabs(closingVault.id);
  closingVault?.close?.();
  setState({
    vault: null,
    docs: {},
    folders: [],
    trash: [],
    docKeys: {},
    openTabs: [],
    route: { name: 'home' },
    peek: null,
    peekSplit: null,
    saveState: 'idle',
    loading: false,
    opening: null,
  });
  history.replaceState(null, '', '#/');
}

let rescanning: Promise<void> | null = null;
let rescanAgain: Promise<void> | null = null;
/** Re-read files that changed on disk (e.g. edited in another app). */
export function rescan(): Promise<void> {
  // A file may have changed after the running scan read it: one more scan follows that one.
  if (rescanning) {
    const next = () => {
      rescanAgain = null;
      return rescan();
    };
    return (rescanAgain ??= rescanning.then(next, next));
  }
  const v = getState().vault;
  if (!v) return Promise.resolve();
  setState({ scanning: true });
  rescanning = (async () => {
    try {
      const before = getState().docs;
      const { docs, folders } = await scanVault(v, before);
      await reloadActivity(v);
      if (getState().vault !== v) return;
      const latest = getState().docs;
      // Keep metadata of docs created during the scan or whose changes are not on disk yet, waiting or failed
      // (the store is ahead of the disk; the file says what it said before them).
      for (const p of Object.keys(latest)) if (!before[p] && !docs[p]) docs[p] = latest[p];
      for (const p of new Set([...pending.keys(), ...chains.keys(), ...failedWrites, ...metaDirty.keys()])) if (latest[p]) docs[p] = latest[p];
      setState((s) => ({ docs, folders, openTabs: s.openTabs.filter((p) => isTabbableDoc(p, docs)) }));
      persistMetaCache(v, docs);
      await loadTrash();
      for (const [path, listener] of externalListeners) {
        const now = docs[path];
        const known = lastWritten.get(path);
        if (now && known !== undefined && now.mtime !== known && !pending.has(path) && !chains.has(path)) {
          lastWritten.set(path, now.mtime);
          listener();
        }
      }
    } finally {
      rescanning = null;
      setState({ scanning: false });
    }
  })();
  return rescanning;
}

// ───────────────────────────── read / write ─────────────────────────────

export async function readDoc(path: string): Promise<{ meta: DocMeta; body: string }> {
  if (pending.has(path)) await flushWrite(path);
  const inFlight = chains.get(path);
  if (inFlight) await inFlight.catch(() => undefined);
  const v = vault();
  // The date first: a file written in between (by the other device) then reads as changed, and reloads.
  const stat = await v.stat(path);
  const preReadPending = unsavedBodies.get(path);
  const text = await v.readText(path);
  const { data, body: diskBody } = splitFrontMatter(text);
  const body = unsavedBodies.get(path) ?? preReadPending ?? diskBody;
  const kind = kindForPath(path, data.kind) ?? 'entry';
  const fallback = kind === 'board' ? basename(dirname(path)) : stem(path).replace(/^[A-Z]{1,6}-\d+\s+/, '');
  const dirtyMeta = unsavedBodies.has(path) || metaDirty.has(path) ? getState().docs[path] : undefined;
  const meta: DocMeta = {
    ...(dirtyMeta ?? metaFromFrontMatter(path, kind, data, fallback)),
    mtime: stat?.lastModified ?? 0,
    ...bodyFacts(body, kind),
  };
  lastWritten.set(path, meta.mtime);
  return { meta, body };
}

const chains = new Map<string, Promise<unknown>>();
function serialized<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(path) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  chains.set(path, next);
  const done = () => {
    if (chains.get(path) === next) chains.delete(path);
  };
  // The caller handles a failure; the cleanup must not leave a second, unhandled one.
  next.then(done, done);
  return next;
}

/** Open editors register here so metadata-only writes use their live body. */
const openBodies = new Map<string, () => string>();
const externalListeners = new Map<string, () => void>();
const lastWritten = new Map<string, number>();
/** Body known to be on disk (as the editor would write it), to skip writes when nothing changed. */
const lastBodies = new Map<string, string>();
/**
 * Docs whose metadata changed since their last successful write, with a count of the changes: a
 * write clears the mark only if nothing changed while it ran, and a failed write leaves it.
 */
const metaDirty = new Map<string, number>();
function markMetaDirty(path: string) {
  metaDirty.set(path, (metaDirty.get(path) ?? 0) + 1);
}
const pending = new Map<string, ReturnType<typeof setTimeout>>();
/** Docs whose last write failed: their changes are kept (in the store and here) until a write succeeds. */
const failedWrites = new Set<string>();
/** The body an editor handed over as it closed, kept while it could not be written. */
const unsavedBodies = new Map<string, string>();
/** Automatic retries of failed writes. */
const retries = new Map<string, { timer: ReturnType<typeof setTimeout>; attempt: number }>();

export function registerOpenDoc(path: string, getBody: () => string, onExternalChange: () => void, loadedBody?: string) {
  openBodies.set(path, getBody);
  externalListeners.set(path, onExternalChange);
  if (loadedBody !== undefined) lastBodies.set(path, loadedBody);
  return () => {
    if (openBodies.get(path) === getBody) {
      openBodies.delete(path);
      externalListeners.delete(path);
    }
  };
}

/** Tell the save pipeline what is on disk now (after reloading external changes). */
export function setLoadedBody(path: string, body: string) {
  lastBodies.set(currentPath(path), body);
}

function rekeyOpenDoc(from: string, to: string) {
  const move = <T>(m: Map<string, T>) => {
    if (!m.has(from)) return;
    m.set(to, m.get(from)!);
    m.delete(from);
  };
  move(openBodies);
  move(externalListeners);
  move(lastWritten);
  move(lastBodies);
  move(metaDirty);
  move(unsavedBodies);
  if (failedWrites.delete(from)) failedWrites.add(to);
  if (quietReloads.delete(from)) quietReloads.add(to);
  const retry = retries.get(from);
  if (retry) {
    clearTimeout(retry.timer);
    retries.delete(from);
    scheduleRetry(to, retry.attempt);
  }
}

async function writeNow(path: string, bodyOverride?: string) {
  const v = vault();
  await serialized(path, async () => {
    const meta = getState().docs[path];
    if (!meta) return;
    const live = bodyOverride ?? openBodies.get(path)?.() ?? unsavedBodies.get(path);
    const known = lastBodies.get(path);
    const bodyChanged = live !== undefined && live !== known;
    const metaMark = metaDirty.get(path);
    if (!bodyChanged && metaMark === undefined) return; // nothing new to write
    // Kept until it is written, should this write fail after its editor has closed.
    if (bodyOverride !== undefined) unsavedBodies.set(path, bodyOverride);
    let body = live;
    if (body === undefined) body = splitFrontMatter(await v.readText(path)).body;
    const edited = bodyChanged && known !== undefined;
    const written: DocMeta = edited ? { ...meta, modified: localIso() } : meta;
    await versionBeforeWrite(v, path, meta);
    await v.write(path, joinFrontMatter(frontMatterFromMeta(written), body));
    // Written: only now are the changes off the books (unless more came in meanwhile).
    if (metaMark !== undefined && metaDirty.get(path) === metaMark) metaDirty.delete(path);
    if (unsavedBodies.get(path) === body) unsavedBodies.delete(path);
    if (edited || metaMark !== undefined) recordEdit(written);
    lastBodies.set(path, body);
    const stat = await v.stat(path);
    const mtime = stat?.lastModified ?? Date.now();
    lastWritten.set(path, mtime);
    const cur = getState().docs[path];
    if (cur) {
      setState((s) => ({ docs: { ...s.docs, [path]: { ...cur, modified: written.modified, mtime, ...bodyFacts(body!, cur.kind) } } }));
      persistMetaCache(v, getState().docs);
    }
  });
}

// ───────────────────────────── version history ─────────────────────────────

/** An editing session ends after 10 minutes without saving, or after an hour of saving. */
const SESSION_IDLE = 10 * 60_000;
const SESSION_MAX = 60 * 60_000;
const sessions = new Map<string, { start: number; last: number }>();

/**
 * At the first save of an editing session, the file as it was becomes a version in the history.
 * (The file itself is always the current version, so this keeps one version per session.)
 */
async function versionBeforeWrite(v: Vault, path: string, meta: DocMeta) {
  const now = Date.now();
  const s = sessions.get(path);
  const fresh = !s || now - s.last > SESSION_IDLE || now - s.start > SESSION_MAX;
  sessions.set(path, fresh ? { start: now, last: now } : { start: s.start, last: now });
  if (!fresh) return;
  try {
    const stat = await v.stat(path);
    if (!stat) return; // a new file: nothing came before it
    const text = await v.readText(path);
    void recordVersion(v, meta, text, stat.lastModified || now).catch((err) => console.warn('Could not keep a version of', path, err));
  } catch (err) {
    console.warn('Could not keep a version of', path, err);
  }
}

/** Paths reloaded because a version was restored (their editors reload without the "changed outside" note). */
const quietReloads = new Set<string>();
export function takeQuietReload(path: string): boolean {
  return quietReloads.delete(path);
}

/** Put an earlier version back. The version it replaces is kept in the history (marked), so this can be undone. */
export async function restoreVersion(stalePath: string, text: string) {
  const path = currentPath(stalePath);
  const meta = getState().docs[path];
  if (!meta) return;
  await flushWrite(path);
  const v = vault();
  const { data, body } = splitFrontMatter(text);
  const restored = joinFrontMatter({ ...data, modified: localIso() }, body);
  await serialized(path, async () => {
    const stat = await v.stat(path);
    if (stat) await recordVersion(v, meta, await v.readText(path), stat.lastModified || Date.now(), { label: 'Before restoring' });
    await v.write(path, restored);
  });
  lastBodies.set(path, body);
  sessions.delete(path);
  quietReloads.add(path);
  recordEdit(meta);
  await rescan();
  // A doc whose editor was not open has nothing to reload.
  setTimeout(() => quietReloads.delete(path), 2000);
}

function anyPending() {
  return pending.size > 0 || chains.size > 0;
}

/** The save indicator after a write: Saved only when nothing is waiting and nothing failed. */
function settleSaveState() {
  if (failedWrites.size) setSave('error');
  else if (!anyPending()) setSave('saved');
}

/** Try a failed write again, sooner at first (3 s, 10 s, 30 s), then every minute. */
function scheduleRetry(path: string, attempt: number) {
  const prev = retries.get(path);
  if (prev) clearTimeout(prev.timer);
  const delay = [3_000, 10_000, 30_000][attempt] ?? 60_000;
  retries.set(path, {
    attempt,
    timer: setTimeout(() => {
      retries.delete(path);
      if (failedWrites.has(path) && !pending.has(path)) void runWrite(path, undefined, attempt + 1);
    }, delay),
  });
}

/** Try every failed write again now (the toast's and the save indicator's Try again). */
export async function retryFailedWrites(): Promise<boolean> {
  const paths = [...failedWrites];
  const results = await Promise.all(paths.map((p) => runWrite(p)));
  return results.every(Boolean);
}

/** Debounced save of a doc (metadata from the store, body from the open editor or the file). */
export function scheduleWrite(path: string, delay = 600) {
  const t = pending.get(path);
  if (t) clearTimeout(t);
  setSave('pending');
  pending.set(
    path,
    setTimeout(() => {
      pending.delete(path);
      void runWrite(path);
    }, delay),
  );
}

/** Write a doc; true when it is saved. A failure keeps the changes, says so, and tries again later. */
async function runWrite(path: string, body?: string, attempt = 0): Promise<boolean> {
  setSave('saving');
  const retry = retries.get(path);
  if (retry) {
    clearTimeout(retry.timer);
    retries.delete(path);
  }
  try {
    await writeNow(path, body);
    const recovered = failedWrites.delete(path);
    settleSaveState();
    if (recovered && !failedWrites.size) toast('Saved. The changes that could not be saved before are saved now.', 'success');
    return true;
  } catch (err) {
    console.error(err);
    const first = !failedWrites.has(path);
    failedWrites.add(path);
    setSave('error');
    // The reason without its own full stop, as the sentence goes on.
    const reason = ((err as Error).message || 'unknown error').replace(/[.\s]+$/, '');
    if (first)
      toast(`Could not save ${basename(path)}: ${reason}. Your changes are kept, and Assaycraft keeps trying.`, 'error', {
        label: 'Try again',
        run: () => void retryFailedWrites(),
      });
    if (getState().docs[path]) scheduleRetry(path, attempt);
    return false;
  }
}

/** Save a doc's waiting changes now. True when everything of it is saved (false if a write failed). */
export async function flushWrite(stalePath: string): Promise<boolean> {
  const path = currentPath(stalePath);
  const t = pending.get(path);
  if (t || failedWrites.has(path)) {
    if (t) clearTimeout(t);
    pending.delete(path);
    await runWrite(path);
  }
  await chains.get(path)?.catch(() => undefined);
  return !failedWrites.has(path);
}

/** Save every waiting change now. True when everything is saved. */
export async function flushAllWrites(): Promise<boolean> {
  await Promise.all([...new Set([...pending.keys(), ...failedWrites])].map(flushWrite));
  await Promise.all([...chains.values()].map((p) => p.catch(() => undefined)));
  await flushActivity();
  await flushHistory();
  return failedWrites.size === 0;
}

/**
 * Save what waits in `path` (a doc, or a folder and what is in it). False while any of it could not
 * be saved: moving or trashing it then would take the older files and leave those changes behind.
 */
async function savedInside(path: string): Promise<boolean> {
  await flushAllWrites();
  const inside = (p: string) => p === path || isInside(p, path);
  return ![...failedWrites, ...unsavedBodies.keys(), ...metaDirty.keys()].some(inside);
}

const NOT_SAVED = 'Some changes in it could not be saved yet: click Save failed to try again first, or export the notebook (the export has them).';

/** Changes not yet saved, waiting or failed (leaving the page should warn). */
export function hasPendingWrites() {
  return anyPending() || failedWrites.size > 0;
}

export function hasPendingWrite(path: string) {
  return pending.has(currentPath(path));
}

/** Write a body right away (used when an editor closes, so nothing waits on a timer). */
export async function saveBody(stalePath: string, body: string) {
  // The notebook was closed (Switch notebook): it saved every open page first, so there is nothing left to write.
  if (!getState().vault) return;
  const path = currentPath(stalePath);
  const t = pending.get(path);
  if (t) {
    clearTimeout(t);
    pending.delete(path);
  }
  await runWrite(path, body);
}

/** Link an entry to step `index` of the flow kept in another page (from the step bar), writing that page's file. */
export async function linkFlowStep(parentPath: string, index: number, entry: DocMeta) {
  const path = currentPath(parentPath);
  if (openBodies.has(path)) throw new Error('Its flow is open in another editor');
  await flushWrite(path);
  const { body } = await readDoc(path);
  const next = replaceFlowStep(body, index, { title: entry.title, ref: entry.id, href: relative(dirname(path), entry.path) });
  if (next === undefined) throw new Error('The flow no longer has that step');
  await runWrite(path, next);
}

/** Rewrite a page's body (from its open editor, or its file) and save it, reloading an open editor quietly. */
async function rewriteBody(stalePath: string, edit: (body: string) => string | undefined, missing: string) {
  const path = currentPath(stalePath);
  await flushWrite(path);
  const open = openBodies.get(path);
  const body = open ? open() : (await readDoc(path)).body;
  const next = edit(body);
  if (next === undefined) throw new Error(missing);
  await runWrite(path, next);
  const reload = externalListeners.get(path);
  if (reload) {
    quietReloads.add(path);
    reload();
  }
}

/**
 * Change one cell of a stock (in the row with that ID) of a collection, open or not: `column` finds
 * the column from the headers (-1: none, nothing changes), `value` gives the new value from the old.
 */
export function setStockCell(stalePath: string, id: string, column: (columns: string[]) => number, value: (old: string) => string) {
  return rewriteBody(
    stalePath,
    (body) => {
      const t = parseStockTable(body);
      const idCol = columnRoles(t.columns).indexOf('id');
      const col = column(t.columns);
      const row = t.rows.findIndex((r) => r[idCol] === id);
      if (col < 0 || row < 0) return body;
      const next = value(t.rows[row][col] ?? '');
      if (next === (t.rows[row][col] ?? '')) return body;
      return writeStockTable({ ...t, rows: t.rows.map((r, i) => (i === row ? r.map((v, c) => (c === col ? next : v)) : r)) });
    },
    'That collection is no longer in the notebook',
  );
}

/** Plan step `index` of the flow in a page for another day (from the calendar). */
export function updateFlowStepDate(stalePath: string, index: number, date: string) {
  return rewriteBody(stalePath, (body) => setFlowStepDate(body, index, date), 'That step is no longer in its flow');
}

/** Move a reminder in a page to another day (keeping its time), or check it off, writing the page's file. */
/** Move reminder `index` to another day (and time: null makes it all-day, left out keeps it), or check it off. */
export async function updateReminder(stalePath: string, index: number, change: { date: string; time?: string | null } | { done: boolean }) {
  return rewriteBody(
    stalePath,
    (body) => ('date' in change ? moveReminder(body, index, change.date, change.time) : setReminderDone(body, index, change.done)),
    'That reminder is no longer in its page',
  );
}

/** The column each task was in when it was ticked done here, to go back to if it is unticked. */
const beforeDone = new Map<string, string>();

/**
 * Tick a task done (it moves to its board's last column) or not (back to the column it was in, or
 * the first).
 */
export function setTaskDone(stalePath: string, done: boolean) {
  const path = currentPath(stalePath);
  const { docs } = getState();
  const card = docs[path];
  const columns = docs[join(dirname(path), LAYOUT.boardFile)]?.columns ?? [];
  if (!card || !columns.length) return;
  const last = columns[columns.length - 1].id;
  if (done) {
    if (card.status === last) return;
    if (card.status) beforeDone.set(path, card.status);
    patchMeta(path, { status: last }, 200);
  } else {
    if (card.status !== last) return;
    const back = beforeDone.get(path);
    beforeDone.delete(path);
    patchMeta(path, { status: back && back !== last && columns.some((c) => c.id === back) ? back : columns[0].id }, 200);
  }
}

/** Update metadata in the store immediately and save it shortly after. */
export function patchMeta(stalePath: string, patch: Partial<DocMeta>, delay = 500) {
  const path = currentPath(stalePath);
  const cur = getState().docs[path];
  if (!cur) return;
  const next: DocMeta = { ...cur, ...patch, modified: localIso() };
  setState((s) => ({ docs: { ...s.docs, [path]: next } }));
  markMetaDirty(path);
  scheduleWrite(path, delay);
}

/** Record that an open editor's content changed. */
export function touchDoc(stalePath: string) {
  const path = currentPath(stalePath);
  if (!getState().docs[path]) return;
  scheduleWrite(path);
}

/** Create a new doc file from metadata + body. */
async function createDoc(path: string, meta: Omit<DocMeta, 'path' | 'mtime' | 'text'>, body: string): Promise<string> {
  renamedTo.delete(path);
  const full: DocMeta = { ...meta, path, mtime: 0, ...bodyFacts(body, meta.kind) };
  setState((s) => ({ docs: { ...s.docs, [path]: full } }));
  markMetaDirty(path);
  try {
    await writeNow(path, body);
  } finally {
    const v = getState().vault;
    if (v) releasePath(v, path);
  }
  return path;
}

// ───────────────────────────── ids ─────────────────────────────

const reserved = new Set<string>();

export function nextId(prefix: string, digits: number): string {
  let max = 0;
  const consider = (id: string) => {
    if (!id.startsWith(prefix)) return;
    const n = parseInt(id.slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  };
  for (const d of Object.values(getState().docs)) consider(d.id);
  for (const id of reserved) consider(id);
  // Nor are those of trashed pages, so a restored page never meets its own ID on another.
  for (const t of getState().trash) if (t.id) consider(t.id);
  const id = prefix + String(max + 1).padStart(digits, '0');
  reserved.add(id);
  return id;
}

function uniqueTemplateId(title: string): string {
  const base = slugify(title);
  const taken = new Set(
    Object.values(getState().docs)
      .filter((d) => d.kind === 'template' || d.kind === 'subtemplate')
      .map((d) => d.id),
  );
  for (const t of getState().trash) if (t.id) taken.add(t.id);
  let id = base;
  for (let i = 2; taken.has(id) || reserved.has(id); i++) id = `${base}-${i}`;
  reserved.add(id);
  return id;
}

/**
 * Notes have no visible ID; this one, made from the first title, only names their history and
 * attachments folder so both survive renames.
 */
function uniqueNoteId(title: string): string {
  const base = `note-${slugify(title)}`;
  const taken = new Set([...Object.values(getState().docs).map((d) => d.id), ...getState().trash.map((t) => t.id ?? '')]);
  let id = base;
  for (let i = 2; taken.has(id) || reserved.has(id); i++) id = `${base}-${i}`;
  reserved.add(id);
  return id;
}

function fileNameFor(meta: { kind: DocKind; id: string; title: string }): string {
  const title = sanitizeFileName(meta.title, 'Untitled');
  if (meta.id && (meta.kind === 'entry' || meta.kind === 'card' || meta.kind === 'protocol' || meta.kind === 'reference'))
    return `${meta.id} ${title}.md`;
  return `${title}.md`;
}

/** Rewrite attachment links when an unnumbered entry's folder key changes (rename before start, or on Start when ID is assigned). */
function rekeyAttachmentLinks(body: string, fromKey: string, toKey: string): string {
  if (!fromKey || !toKey || fromKey === toKey) return body;
  const pairs: [string, string][] = [[`${LAYOUT.attachments}/${fromKey}/`, `${LAYOUT.attachments}/${toKey}/`]];
  const rawFrom = `${LAYOUT.attachments}/${encodeURI(fromKey)}/`;
  const linkFrom = `${LAYOUT.attachments}/${encodeLinkPath(fromKey)}/`;
  const linkTo = `${LAYOUT.attachments}/${encodeLinkPath(toKey)}/`;
  if (rawFrom !== pairs[0][0]) pairs.push([rawFrom, linkTo]);
  if (linkFrom !== pairs[0][0] && linkFrom !== rawFrom) pairs.push([linkFrom, linkTo]);
  let out = body;
  for (const [from, to] of pairs) out = out.split(from).join(to);
  return out;
}

// ───────────────────────────── templates ─────────────────────────────

let mdToolsP: Promise<{
  parseJson: (md: string) => JSONContent;
  toMarkdown: (json: JSONContent) => string;
}> | null = null;
function loadMarkdownTools() {
  return (mdToolsP ??= Promise.all([import('../markdown/parse'), import('../markdown/serialize'), import('../editor/schema')]).then(
    ([{ parseMarkdown }, { serializeMarkdown }, { docSchema }]) => ({
      parseJson: (md: string) => parseMarkdown(md).toJSON() as JSONContent,
      toMarkdown: (json: JSONContent) => serializeMarkdown(docSchema().nodeFromJSON(json)),
    }),
  ));
}

export const resolveInclude: IncludeResolver = async (ref, name) => {
  const all = Object.values(getState().docs).filter((d) => d.kind === 'subtemplate' || d.kind === 'template');
  const t = all.find((d) => d.id && d.id === ref) ?? all.find((d) => d.title.toLowerCase() === name.toLowerCase());
  if (!t) return null;
  const [{ body }, { parseJson }] = await Promise.all([readDoc(t.path), loadMarkdownTools()]);
  return { id: t.id || t.path, title: t.title, folder: dirname(t.path), json: parseJson(body) };
};

/**
 * Turn a template/sub-template into content for a target doc: expand sub-templates,
 * fill variables (unless `values` is null, e.g. when copying into another template) and copy
 * referenced files into the target's attachments folder.
 */
export async function materializeTemplate(
  templatePath: string,
  values: Record<string, string> | null,
  target: { folder: string; id: string; title: string; attachmentKey?: string },
): Promise<JSONContent> {
  const [{ body }, { parseJson }] = await Promise.all([readDoc(templatePath), loadMarkdownTools()]);
  const parsed = parseJson(body);
  const expanded = await expandIncludes(parsed, dirname(templatePath), resolveInclude, [getState().docs[templatePath]?.id ?? templatePath]);
  let filled = expanded;
  if (values) {
    const config = getState().config;
    const all = {
      ...builtinValues({ id: target.id, title: target.title, author: config.author, project: projectOf(join(target.folder, 'x')) }),
      ...values,
    };
    filled = fillVariables(expanded, all);
  }
  const { json, copies } = relocateAssets(resetFlows(filled), target.folder, target.attachmentKey || target.id);
  const v = vault();
  for (const c of copies) {
    try {
      await copyFile(v, c.from, c.to);
    } catch (err) {
      console.warn('Could not copy template file', c.from, err);
    }
  }
  return json;
}

/**
 * Variables a template asks for (including those of nested sub-templates and its entry-title pattern),
 * and problems found in it.
 */
export async function templateVariables(templatePath: string) {
  const [{ body, meta }, { parseJson }] = await Promise.all([readDoc(templatePath), loadMarkdownTools()]);
  const expanded = await expandIncludes(parseJson(body), dirname(templatePath), resolveInclude, [meta.id || templatePath]);
  const pattern = typeof meta.extra.entryTitle === 'string' ? meta.extra.entryTitle : '';
  const kind = meta.kind === 'subtemplate' ? 'subtemplate' : 'template';
  return {
    variables: collectVariables(expanded, pattern ? [pattern] : []),
    titlePattern: pattern,
    meta,
    issues: lintTemplate(expanded, { kind, titlePattern: pattern }),
  };
}

/** Copy content (e.g. an entry or a selection) into another doc's attachment space. */
export async function relocateContent(json: JSONContent, sourceFolder: string, target: { folder: string; id: string }): Promise<JSONContent> {
  const { json: out, copies } = relocateAssets(markAssets(resetFlows(json), sourceFolder), target.folder, target.id);
  const v = vault();
  for (const c of copies) {
    try {
      await copyFile(v, c.from, c.to);
    } catch (err) {
      console.warn('Could not copy file', c.from, err);
    }
  }
  return out;
}

// ───────────────────────────── create ─────────────────────────────

export interface NewEntryOptions {
  folder?: string;
  title?: string;
  templatePath?: string;
  values?: Record<string, string>;
  /** Planned entries: keep the template linked until Start (or Fill template) without expanding variables now. */
  deferTemplate?: boolean;
  /** Initial Markdown body (e.g. quick notes added when planning ahead). */
  body?: string;
  date?: string;
  /** Multi-day end date (YYYY-MM-DD), e.g. for a planned multi-day experiment. */
  end?: string;
  /** Start time on `date` (HH:MM), for a planned experiment. */
  time?: string;
  /** End time (HH:MM), paired with `time`. */
  endTime?: string;
  status?: string;
  /** Protocols to link, in addition to those of the template. */
  protocols?: string[];
  /** Also copy the content of `protocols` into the entry. */
  copyProtocolSteps?: boolean;
  open?: boolean;
}

export async function createEntry(opts: NewEntryOptions = {}): Promise<string> {
  const v = vault();
  const { config, docs } = getState();
  const folder = opts.folder && isInside(opts.folder, LAYOUT.projects) ? opts.folder : LAYOUT.projects;
  const status = opts.status ?? 'in-progress';
  const planned = status === 'planned';
  const id = planned ? '' : nextId(config.idPrefix, config.idDigits);
  const title = opts.title?.trim() || 'Untitled experiment';
  const path = await uniquePath(v, folder, fileNameFor({ kind: 'entry', id, title }));
  const attachmentKey = id || stem(path);
  let body = opts.body?.trim() ? opts.body.trimEnd() + '\n' : '';
  let tags: string[] = [];
  let templateName: string | undefined;
  let protocols: string[] = [];
  let deferredTemplate: string | undefined;
  if (opts.templatePath) {
    const t = docs[opts.templatePath];
    tags = t?.tags ?? [];
    templateName = t?.title;
    protocols = t?.protocols ?? [];
    if (opts.deferTemplate) {
      deferredTemplate = t?.id || opts.templatePath;
    } else {
      const [json, { toMarkdown }] = await Promise.all([
        materializeTemplate(opts.templatePath, opts.values ?? {}, { folder, id, title, attachmentKey }),
        loadMarkdownTools(),
      ]);
      const tplMd = toMarkdown(json);
      body = body.trim() ? `${tplMd.replace(/\s*$/, '')}\n\n${body.trim()}\n` : tplMd;
    }
  }
  for (const pid of new Set(opts.protocols ?? [])) {
    if (!pid) continue;
    if (!protocols.includes(pid)) protocols = [...protocols, pid];
    const p = opts.copyProtocolSteps ? findProtocol(pid) : undefined;
    if (p) {
      const [copyJson, { toMarkdown }] = await Promise.all([protocolCopy(p.path, { folder, id: attachmentKey }), loadMarkdownTools()]);
      body = (body ? body.replace(/\s*$/, '\n\n') : '') + toMarkdown(copyJson);
    }
  }
  const now = localIso();
  const date = opts.date ?? localDate();
  const time = timeOfDay(opts.time);
  await createDoc(
    path,
    {
      kind: 'entry',
      id,
      title,
      status,
      tags,
      author: config.author || undefined,
      created: now,
      modified: now,
      date,
      end: opts.end && opts.end >= date ? opts.end : undefined,
      time,
      endTime: time ? timeOfDay(opts.endTime) : undefined,
      template: templateName,
      protocols,
      extra: deferredTemplate ? { deferredTemplate } : {},
    },
    body,
  );
  if (id) reserved.delete(id);
  if (opts.open !== false) navigate({ name: 'doc', path });
  return path;
}

/** Find the template referenced by a planned entry (either deferredTemplate ID/path or template title/ID). */
export function findEntryTemplate(meta: Pick<DocMeta, 'template' | 'extra'>): DocMeta | undefined {
  const templates = Object.values(getState().docs).filter((d) => d.kind === 'template');
  const deferred = typeof meta.extra?.deferredTemplate === 'string' ? meta.extra.deferredTemplate : '';
  if (deferred) {
    const exact = templates.find((t) => t.id === deferred || t.path === deferred);
    if (exact) return exact;
  }
  if (meta.template) return templates.find((t) => t.title === meta.template || t.id === meta.template);
  return undefined;
}

/** Expand an attached/deferred template on a planned entry while keeping pre-existing planning notes and attachment keys. */
export async function fillPlannedTemplate(stalePath: string, opts: { values?: Record<string, string>; title?: string } = {}): Promise<string> {
  const path = currentPath(stalePath);
  await flushWrite(path);
  const cur = getState().docs[path];
  if (!cur || cur.kind !== 'entry') return path;
  const tpl = findEntryTemplate(cur);
  const { config } = getState();
  const { body: existingBody } = await readDoc(path);
  const nextTitle = opts.title?.trim() || cur.title;
  const attachmentKey = cur.id || stem(path);
  let nextBody = existingBody;
  if (cur.extra?.deferredTemplate && tpl) {
    const [json, { toMarkdown }] = await Promise.all([
      materializeTemplate(tpl.path, opts.values ?? {}, {
        folder: dirname(path),
        id: cur.id,
        title: nextTitle,
        attachmentKey,
      }),
      loadMarkdownTools(),
    ]);
    const tplMd = toMarkdown(json);
    nextBody = existingBody.trim() ? `${tplMd.replace(/\s*$/, '')}\n\n## Planning notes\n\n${existingBody.trim()}\n` : tplMd;
  } else if (existingBody.includes('{{')) {
    const { parseJson, toMarkdown } = await loadMarkdownTools();
    const allVars = {
      ...builtinValues({ id: cur.id, title: nextTitle, author: config.author, project: projectOf(path) }),
      ...(opts.values ?? {}),
    };
    nextBody = toMarkdown(fillVariables(parseJson(existingBody), allVars));
  } else if (!tpl) {
    return path;
  }
  const extra = { ...cur.extra };
  delete extra.deferredTemplate;
  const updated: DocMeta = {
    ...cur,
    title: nextTitle,
    modified: localIso(),
    tags: cur.tags.length ? cur.tags : (tpl?.tags ?? []),
    protocols: cur.protocols?.length ? cur.protocols : (tpl?.protocols ?? []),
    extra,
  };
  setState((s) => ({ docs: { ...s.docs, [path]: updated } }));
  markMetaDirty(path);
  await runWrite(path, nextBody);
  lastBodies.set(path, nextBody);
  const finalPath = await syncFileName(path);
  quietReloads.add(finalPath);
  externalListeners.get(finalPath)?.();
  return finalPath;
}

/** Preserve a planned multi-day experiment's day span when started on `actualStartYmd`. */
function shiftPlannedEnd(startYmd: string | undefined, endYmd: string | undefined, actualStartYmd: string): string | undefined {
  if (!endYmd) return undefined;
  if (!startYmd || endYmd < startYmd) return endYmd >= actualStartYmd ? endYmd : undefined;
  const toUtcMs = (ymd: string) => {
    const [y, m, d] = ymd.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  const spanDays = Math.round((toUtcMs(endYmd) - toUtcMs(startYmd)) / 86_400_000);
  if (spanDays <= 0) return undefined;
  const shifted = new Date(toUtcMs(actualStartYmd) + spanDays * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

const INBOUND_MD_LINK_RE = /(?<!!)\[((?:[^\]\\]|\\.)*)\]\((\s*)(?:<([^>\n]+)>|([^)\s]+))((?:\s+"(?:[^"\\]|\\.)*")?\s*)\)/g;

/** Update inbound Markdown links pointing at a pre-start unnumbered file path after Start renames it with its new ID. */
async function retargetInboundDocLinks(oldPath: string, newPath: string, oldTitle: string, newId: string, newTitle: string): Promise<void> {
  if (!oldPath || !newPath || oldPath === newPath) return;
  const v = vault();
  const oldBase = basename(oldPath);
  const oldBaseEnc = encodeLinkPath(oldBase);
  const oldBaseUri = encodeURI(oldBase);
  const oldStem = stem(oldPath);
  const candidates = Object.values(getState().docs).filter(
    (d) => d.path !== newPath && d.path !== oldPath && d.kind !== 'board' && d.kind !== 'stocks',
  );
  for (const d of candidates) {
    try {
      const open = openBodies.get(d.path);
      const probe = open ? open() : await v.readText(d.path);
      if (!probe.includes(oldBase) && !probe.includes(oldBaseEnc) && !probe.includes(oldBaseUri)) continue;
      const fromDir = dirname(d.path);
      await rewriteBody(
        d.path,
        (body) => {
          let changed = false;
          const next = body.replace(
            INBOUND_MD_LINK_RE,
            (full, label: string, leadWs: string, angleHref: string | undefined, plainHref: string | undefined, tail: string) => {
              const rawHref = angleHref ?? plainHref ?? '';
              if (!isRelativeFileLink(rawHref)) return full;
              const hashIdx = rawHref.indexOf('#');
              const rawPathPart = hashIdx < 0 ? rawHref : rawHref.slice(0, hashIdx);
              const fragment = hashIdx < 0 ? '' : rawHref.slice(hashIdx);
              const resolved = resolveLink(fromDir, safeDecode(rawPathPart));
              if (resolved !== oldPath) return full;
              changed = true;
              const newRel = relative(fromDir, newPath);
              const newDest = angleHref !== undefined ? `<${newRel}${fragment}>` : `${encodeLinkPath(newRel)}${fragment}`;
              const plainLabel = label.replace(/\\(.)/g, '$1').trim();
              const nextLabel =
                newId && (plainLabel === oldTitle.trim() || plainLabel === oldStem) ? `${newId} ${newTitle}`.replace(/([[\]\\])/g, '\\$1') : label;
              return `[${nextLabel}](${leadWs}${newDest}${tail})`;
            },
          );
          return changed ? next : undefined;
        },
        'unchanged',
      ).catch(() => undefined);
    } catch {
      /* skip unreadable doc */
    }
  }
}

/**
 * Start a planned experiment: assign the next experiment ID (if unnumbered), move any pre-bench
 * attachments & version history under the ID, expand or fill template variables including {{id}},
 * rename the file to "<ID> <title>.md", and switch status to in-progress (or `opts.status`).
 */
export async function startEntry(
  stalePath: string,
  opts: { status?: string; values?: Record<string, string>; title?: string; open?: boolean } = {},
): Promise<string> {
  let path = currentPath(stalePath);
  await flushWrite(path);
  const cur = getState().docs[path];
  if (!cur || cur.kind !== 'entry') throw new Error('That page is not an experiment entry');
  const v = vault();
  const { config } = getState();
  const nextStatus = opts.status && opts.status !== 'planned' ? opts.status : 'in-progress';
  const nextTitle = opts.title?.trim() || cur.title;
  const today = localDate();
  const nextEnd = shiftPlannedEnd(cur.date, cur.end, today);

  if (cur.id) {
    let bodyChanged = false;
    if (cur.extra?.deferredTemplate || opts.values) {
      const next = await fillPlannedTemplate(path, { values: opts.values, title: nextTitle });
      if (next !== path) path = next;
      bodyChanged = true;
    }
    const { body } = await readDoc(path);
    if (body.includes('{{')) {
      const { parseJson, toMarkdown } = await loadMarkdownTools();
      const filled = toMarkdown(
        fillVariables(parseJson(body), {
          ...builtinValues({ id: cur.id, title: nextTitle, author: config.author, project: projectOf(path) }),
          ...(opts.values ?? {}),
        }),
      );
      await runWrite(path, filled);
      lastBodies.set(path, filled);
      bodyChanged = true;
    }
    patchMeta(path, { status: nextStatus, title: nextTitle, date: today, end: nextEnd }, 0);
    await flushWrite(path);
    path = await syncFileName(path);
    if (bodyChanged) {
      quietReloads.add(path);
      externalListeners.get(path)?.();
    }
    if (opts.open) navigate({ name: 'doc', path });
    return path;
  }

  const initialPath = path;
  const oldTitle = cur.title;
  const id = nextId(config.idPrefix, config.idDigits);
  try {
    const folder = dirname(path);
    const oldStem = stem(path);
    const { body: existingBody } = await readDoc(path);
    const tpl = findEntryTemplate(cur);
    let nextBody = rekeyAttachmentLinks(existingBody, oldStem, id);
    if (cur.extra?.deferredTemplate && tpl) {
      const [json, { toMarkdown }] = await Promise.all([
        materializeTemplate(tpl.path, opts.values ?? {}, {
          folder,
          id,
          title: nextTitle,
          attachmentKey: id,
        }),
        loadMarkdownTools(),
      ]);
      const tplMd = toMarkdown(json);
      nextBody = nextBody.trim() ? `${tplMd.replace(/\s*$/, '')}\n\n## Planning notes\n\n${nextBody.trim()}\n` : tplMd;
    } else if (nextBody.includes('{{')) {
      const { parseJson, toMarkdown } = await loadMarkdownTools();
      const allVars = {
        ...builtinValues({ id, title: nextTitle, author: config.author, project: projectOf(path) }),
        ...(opts.values ?? {}),
      };
      nextBody = toMarkdown(fillVariables(parseJson(nextBody), allVars));
    }
    const oldAtt = join(folder, LAYOUT.attachments, oldStem);
    const newAtt = join(folder, LAYOUT.attachments, id);
    if (await v.exists(oldAtt)) {
      if (await v.exists(newAtt)) {
        for (const f of await walk(v, oldAtt)) {
          if (f.kind !== 'file') continue;
          const rel = f.path.slice(oldAtt.length + 1);
          const dst = join(newAtt, rel);
          if (!(await v.exists(dst))) await copyFile(v, f.path, dst);
        }
        await v.remove(oldAtt);
      } else {
        await moveDir(v, oldAtt, newAtt);
      }
    }
    await moveHistory(v, { path }, { id, path }).catch(() => undefined);
    const nextExtra = { ...cur.extra };
    delete nextExtra.deferredTemplate;
    const updated: DocMeta = {
      ...cur,
      id,
      title: nextTitle,
      status: nextStatus,
      date: today,
      end: nextEnd,
      tags: cur.tags.length ? cur.tags : (tpl?.tags ?? []),
      protocols: cur.protocols?.length ? cur.protocols : (tpl?.protocols ?? []),
      extra: nextExtra,
      modified: localIso(),
    };
    setState((s) => ({ docs: { ...s.docs, [path]: updated } }));
    markMetaDirty(path);
    await runWrite(path, nextBody);
    lastBodies.set(path, nextBody);
    const finalPath = await syncFileName(path);
    if (finalPath !== initialPath) {
      await retargetInboundDocLinks(initialPath, finalPath, oldTitle, id, nextTitle);
    }
    quietReloads.add(finalPath);
    externalListeners.get(finalPath)?.();
    if (opts.open) navigate({ name: 'doc', path: finalPath });
    return finalPath;
  } finally {
    reserved.delete(id);
  }
}

/** Copy an entry or a protocol (with its files) under a new id. */
export async function duplicateDoc(path: string): Promise<string> {
  await flushWrite(path);
  const [{ meta, body }, { parseJson, toMarkdown }] = await Promise.all([readDoc(path), loadMarkdownTools()]);
  const v = vault();
  const { config } = getState();
  const folder = dirname(path);
  const isProtocol = meta.kind === 'protocol';
  const id = isProtocol ? nextId(config.protocolPrefix || 'P-', 4) : nextId(config.idPrefix, config.idDigits);
  const json = await relocateContent(parseJson(body), folder, { folder, id });
  const title = `${meta.title} (copy)`;
  const now = localIso();
  const newPath = await uniquePath(v, folder, fileNameFor({ kind: meta.kind, id, title }));
  const reset: Partial<DocMeta> = isProtocol
    ? { status: 'draft', version: '1.0', revisions: undefined }
    : { date: localDate(), end: undefined, status: 'in-progress' };
  // The original file of an imported protocol is copied too.
  let source = meta.source;
  if (source) {
    const from = join(folder, source);
    if (await v.exists(from)) {
      const to = await uniquePath(v, join(folder, LAYOUT.attachments, id), basename(from));
      await copyFile(v, from, to);
      source = relative(folder, to);
    } else source = undefined;
  }
  await createDoc(newPath, { ...meta, id, title, created: now, modified: now, locked: undefined, source, ...reset }, toMarkdown(json));
  reserved.delete(id);
  navigate({ name: 'doc', path: newPath });
  return newPath;
}

/**
 * A failed experiment, to do again: a copy of it (its methods, protocols and files), planned for
 * today, that starts by saying which experiment it repeats. Stays unnumbered until started.
 */
export async function repeatEntry(path: string): Promise<string> {
  await flushWrite(path);
  const [{ meta, body }, { parseJson, toMarkdown }] = await Promise.all([readDoc(path), loadMarkdownTools()]);
  const v = vault();
  const folder = dirname(path);
  const id = '';
  const title = /\(repeat\)$/.test(meta.title) ? meta.title : `${meta.title} (repeat)`;
  const newPath = await uniquePath(v, folder, fileNameFor({ kind: 'entry', id, title }));
  const relocated = await relocateContent(parseJson(body), folder, { folder, id: stem(newPath) });
  const name = [meta.id, meta.title].filter(Boolean).join(' ');
  const intro: JSONContent = {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Repeat of ' },
      { type: 'text', text: name, marks: [{ type: 'link', attrs: { href: relative(folder, path) } }] },
      { type: 'text', text: meta.status === 'failed' ? ', which failed.' : '.' },
    ],
  };
  const json: JSONContent = { ...relocated, content: [intro, ...(relocated.content ?? [])] };
  const now = localIso();
  await createDoc(
    newPath,
    {
      ...meta,
      id,
      title,
      created: now,
      modified: now,
      locked: undefined,
      date: localDate(),
      end: undefined,
      time: undefined,
      endTime: undefined,
      status: 'planned',
    },
    toMarkdown(json),
  );
  return newPath;
}

/** The section added to a failed experiment to work out why (Troubleshoot). */
export const TROUBLESHOOTING = [
  '## Troubleshooting',
  '',
  '**What happened:** ',
  '',
  '**What could have caused it**',
  '',
  '- [ ] Reagents or buffers (expired, wrong concentration, contaminated)',
  '- [ ] Samples (amount, quality, handling)',
  '- [ ] Equipment or its settings',
  '- [ ] The protocol (times, temperatures, volumes, a step missed)',
  '- [ ] Controls (did they work?)',
  '',
  '**What to change next time:** ',
].join('\n');

/** Add the troubleshooting section to an entry (once): what happened, what could have caused it, what to change. */
export async function addTroubleshooting(path: string): Promise<void> {
  await rewriteBody(
    path,
    (body) => (/^## Troubleshooting\s*$/m.test(body) ? body : `${body.replace(/\s*$/, '')}${body.trim() ? '\n\n' : ''}${TROUBLESHOOTING}\n`),
    'The entry could not be read',
  );
}

export async function createTemplate(opts: {
  kind: 'template' | 'subtemplate';
  title: string;
  description?: string;
  /** Templates: title pattern for new entries, e.g. "Cloning of {{Construct}}". */
  entryTitle?: string;
  protocols?: string[];
  content?: JSONContent;
  sourceFolder?: string;
  open?: boolean;
}): Promise<string> {
  const v = vault();
  const title = opts.title.trim() || (opts.kind === 'template' ? 'New template' : 'New sub-template');
  const id = uniqueTemplateId(title);
  const folder = opts.kind === 'template' ? LAYOUT.templates : LAYOUT.subtemplates;
  let body = '';
  if (opts.content) {
    const { toMarkdown } = await loadMarkdownTools();
    body = toMarkdown(opts.sourceFolder ? await relocateContent(opts.content, opts.sourceFolder, { folder, id }) : opts.content);
  }
  const now = localIso();
  const path = await uniquePath(v, folder, fileNameFor({ kind: opts.kind, id, title }));
  await createDoc(
    path,
    {
      kind: opts.kind,
      id,
      title,
      tags: [],
      description: opts.description?.trim() || undefined,
      protocols: opts.kind === 'template' ? opts.protocols : undefined,
      created: now,
      modified: now,
      extra: opts.kind === 'template' && opts.entryTitle?.trim() ? { entryTitle: opts.entryTitle.trim() } : {},
    },
    body,
  );
  reserved.delete(id);
  if (opts.open !== false) navigate({ name: 'doc', path });
  return path;
}

export async function saveEntryAsTemplate(path: string, kind: 'template' | 'subtemplate' = 'template') {
  await flushWrite(path);
  const [{ meta, body }, { parseJson }] = await Promise.all([readDoc(path), loadMarkdownTools()]);
  return createTemplate({
    kind,
    title: meta.title,
    content: parseJson(body),
    sourceFolder: dirname(path),
  });
}

// ───────────────────────────── protocols ─────────────────────────────

/** Starting structure of a new protocol. */
export function protocolOutline(): string {
  return [
    '## Purpose',
    '',
    '*What this protocol is for, and when to use it.*',
    '',
    '## Materials',
    '',
    '| Reagent or equipment | Amount | Supplier · cat. no. | Notes |',
    '| --- | --- | --- | --- |',
    '|   |   |   |   |',
    '|   |   |   |   |',
    '',
    '## Procedure',
    '',
    '1.',
    '',
    '## Notes and safety',
    '',
    '-',
    '',
  ].join('\n');
}

export function findProtocol(id: string): DocMeta | undefined {
  return Object.values(getState().docs).find((d) => d.kind === 'protocol' && d.id === id);
}

export async function createProtocol(opts: {
  title: string;
  description?: string;
  tags?: string[];
  /** Content to start from (e.g. an entry); otherwise the standard outline, unless `outline` is false. */
  content?: JSONContent;
  sourceFolder?: string;
  outline?: boolean;
  open?: boolean;
  /** An id from nextId, when files were saved under it before the protocol is created. */
  id?: string;
  /** Imported protocols: the original file, relative to the Protocols folder. */
  source?: string;
  /** Recorded as the first version's note, e.g. "Imported from kit.pdf". */
  note?: string;
}): Promise<string> {
  const v = vault();
  const { config } = getState();
  const id = opts.id ?? nextId(config.protocolPrefix || 'P-', 4);
  const title = opts.title.trim() || 'Untitled protocol';
  const folder = LAYOUT.protocols;
  let body = '';
  if (opts.content) {
    const { toMarkdown } = await loadMarkdownTools();
    body = toMarkdown(opts.sourceFolder ? await relocateContent(opts.content, opts.sourceFolder, { folder, id }) : opts.content);
  } else if (opts.outline !== false) body = protocolOutline();
  const now = localIso();
  const path = await uniquePath(v, folder, fileNameFor({ kind: 'protocol', id, title }));
  await createDoc(
    path,
    {
      kind: 'protocol',
      id,
      title,
      status: 'draft',
      version: '1.0',
      tags: opts.tags ?? [],
      author: config.author || undefined,
      description: opts.description?.trim() || undefined,
      source: opts.source,
      revisions: opts.note ? [{ version: '1.0', date: localDate(), note: opts.note, author: config.author || undefined }] : undefined,
      created: now,
      modified: now,
      extra: {},
    },
    body,
  );
  reserved.delete(id);
  if (opts.open !== false) navigate({ name: 'doc', path });
  return path;
}

export interface PdfImportProgress {
  /** 0 to 1 */
  fraction: number;
  message: string;
}

export interface PdfImportResult {
  path: string;
  title: string;
  stats: ConvertedPdf['stats'];
  scanned: boolean;
  truncated: boolean;
}

/**
 * Import a PDF as a protocol: its text becomes the protocol (headings, steps, tables, figures) and the
 * original is kept next to it in Protocols/attachments/<id>/, linked from the protocol's `source`.
 */
export async function importPdfProtocol(
  file: File,
  opts: { title?: string; description?: string; tags?: string[]; open?: boolean; onProgress?: (p: PdfImportProgress) => void } = {},
): Promise<PdfImportResult> {
  const { convertPdf } = await import('../pdf/convert');
  const conv = await convertPdf(file, file.name, opts.onProgress);
  return savePdfProtocol(file, conv, opts);
}

/** Save a converted PDF (see importPdfProtocol). */
export async function savePdfProtocol(
  file: File,
  conv: ConvertedPdf,
  opts: { title?: string; description?: string; tags?: string[]; open?: boolean } = {},
): Promise<PdfImportResult> {
  const v = vault();
  const { config } = getState();
  const id = nextId(config.protocolPrefix || 'P-', 4);
  const folder = LAYOUT.protocols;
  const dir = join(folder, LAYOUT.attachments, id);
  try {
    let name = sanitizeFileName(file.name || 'protocol.pdf', 'protocol.pdf');
    if (extname(name) !== '.pdf') name += '.pdf';
    const original = await uniquePath(v, dir, name);
    await v.write(original, file);
    // Figures, in the order they appear.
    const srcs = new Map<string, string>();
    let n = 0;
    for (const fig of conv.figures) {
      const blob = conv.images.get(fig.id);
      if (!blob) continue;
      const ext = blob.type === 'image/jpeg' ? '.jpg' : '.png';
      const target = await uniquePath(v, dir, fig.wholePage ? `Page ${fig.page + 1}${ext}` : `Figure ${++n}${ext}`);
      await v.write(target, blob);
      srcs.set(fig.id, relative(folder, target));
    }
    const content = mapImages(conv.doc, (src) => (src.startsWith(FIGURE_SRC) ? srcs.get(src.slice(FIGURE_SRC.length)) : src));
    const path = await createProtocol({
      id,
      title: opts.title?.trim() || conv.title,
      description: opts.description ?? conv.description,
      tags: opts.tags,
      content,
      outline: false,
      open: opts.open,
      source: relative(folder, original),
      note: `Imported from ${file.name || name}`,
    });
    return { path, title: getState().docs[path]?.title ?? conv.title, stats: conv.stats, scanned: conv.scanned, truncated: conv.truncated };
  } finally {
    reserved.delete(id);
  }
}

/** Replace image sources; images whose new source is undefined are removed. */
function mapImages(node: JSONContent, map: (src: string) => string | undefined): JSONContent {
  if (!node.content) return node;
  const content: JSONContent[] = [];
  for (const child of node.content) {
    if (child.type === 'image') {
      const src = map(String(child.attrs?.src ?? ''));
      if (src) content.push({ ...child, attrs: { ...child.attrs, src } });
    } else content.push(mapImages(child, map));
  }
  return { ...node, content };
}

export async function saveAsProtocol(path: string): Promise<string> {
  await flushWrite(path);
  const [{ meta, body }, { parseJson }] = await Promise.all([readDoc(path), loadMarkdownTools()]);
  return createProtocol({ title: meta.title, tags: meta.tags, content: parseJson(body), sourceFolder: dirname(path) });
}

/**
 * A protocol as blocks to insert into another doc: a heading that links to the protocol (with its version),
 * then a copy of its content. Its files are copied into the target's attachments.
 */
export async function protocolCopy(protocolPath: string, target: { folder: string; id: string }): Promise<JSONContent> {
  const [{ meta, body }, { parseJson }] = await Promise.all([readDoc(protocolPath), loadMarkdownTools()]);
  const json = await relocateContent(parseJson(body), dirname(protocolPath), target);
  const demote = (n: JSONContent): JSONContent =>
    n.type === 'heading' ? { ...n, attrs: { ...n.attrs, level: Math.min(6, Number(n.attrs?.level ?? 2) + 1) } } : n;
  const heading: JSONContent = {
    type: 'heading',
    attrs: { level: 2 },
    content: [
      { type: 'text', text: 'Protocol: ' },
      {
        type: 'text',
        text: [meta.id, meta.title].filter(Boolean).join(' '),
        marks: [{ type: 'link', attrs: { href: relative(target.folder, protocolPath) } }],
      },
      ...(meta.version ? [{ type: 'text', text: ` · v${meta.version}` }] : []),
    ],
  };
  return { type: 'doc', content: [heading, ...(json.content ?? []).map(demote)] };
}

/** Add protocols to a doc's "Protocols" list. */
export function linkProtocols(path: string, ids: string[]) {
  const cur = getState().docs[currentPath(path)];
  if (!cur || cur.kind === 'protocol' || cur.kind === 'board') return;
  const next = [...(cur.protocols ?? [])];
  for (const id of ids) if (id && !next.includes(id)) next.push(id);
  if (next.length !== (cur.protocols ?? []).length) patchMeta(path, { protocols: next });
}

/** Release a new version of a protocol: set its version and record what changed. */
export function releaseVersion(path: string, version: string, note: string) {
  const cur = getState().docs[currentPath(path)];
  if (!cur) return;
  const v = version.trim();
  if (!v) return;
  const rev: Revision = { version: v, date: localDate(), note: note.trim() || undefined, author: getState().config.author || undefined };
  patchMeta(path, { version: v, revisions: [rev, ...(cur.revisions ?? []).filter((r) => r.version !== v)] }, 0);
}

/** Columns from their names: gray to start, green to finish, colors in between. */
export function boardColumns(names: string[]): StatusOption[] {
  const middle: ColorName[] = ['blue', 'purple', 'orange', 'teal', 'yellow', 'pink'];
  const taken = new Set<string>();
  const clean = names.map((n) => n.trim()).filter(Boolean);
  return clean.map((name, i) => {
    let id = slugify(name) || 'column';
    while (taken.has(id)) id += '-2';
    taken.add(id);
    const color: ColorName = i === 0 && clean.length > 1 ? 'gray' : i === clean.length - 1 ? 'green' : middle[(i - 1) % middle.length];
    return { id, name, color };
  });
}

export const BOARD_PRESETS: Record<BoardCards, string[]> = {
  items: ['Not started', 'In progress', 'Done'],
  tasks: ['To do', 'In progress', 'Done'],
};

export async function createBoard(name: string, opts: { cards?: BoardCards; columns?: string[]; description?: string } = {}): Promise<string> {
  const v = vault();
  const title = name.trim() || 'New board';
  const cards = opts.cards ?? 'items';
  const columns = boardColumns(opts.columns?.length ? opts.columns : BOARD_PRESETS[cards]);
  let folder = join(LAYOUT.boards, sanitizeFileName(title, 'Board'));
  for (let i = 2; await v.exists(folder); i++) folder = join(LAYOUT.boards, `${sanitizeFileName(title, 'Board')} (${i})`);
  const now = localIso();
  await createDoc(
    join(folder, LAYOUT.boardFile),
    {
      kind: 'board',
      id: slugify(title),
      title,
      tags: [],
      columns: columns.length ? columns : boardColumns(BOARD_PRESETS[cards]),
      description: opts.description?.trim() || undefined,
      created: now,
      modified: now,
      extra: { cards },
    },
    '',
  );
  navigate({ name: 'board', path: folder });
  return folder;
}

// ───────────────────────────── stocks ─────────────────────────────

/** A new stock collection (Stocks/<title>.md) with the columns of its type, or a prebuilt table. */
export async function createStockCollection(opts: {
  type: string;
  title?: string;
  prefix?: string;
  table?: StockTable;
  open?: boolean;
}): Promise<string> {
  const v = vault();
  const type = stockType(opts.type);
  const title = opts.title?.trim() || type.name;
  const prefix = opts.prefix?.trim().toUpperCase() || type.prefix;
  if (!(await v.exists(LAYOUT.stocks))) await v.mkdir(LAYOUT.stocks);
  const now = localIso();
  const path = await uniquePath(v, LAYOUT.stocks, fileNameFor({ kind: 'stocks', id: '', title }));
  await createDoc(
    path,
    { kind: 'stocks', id: '', title, tags: [], created: now, modified: now, extra: { stock: type.id, prefix } },
    writeStockTable(opts.table ?? { columns: [...type.columns], rows: [], before: '', after: '' }),
  );
  if (opts.open !== false) navigate({ name: 'stocks', path });
  return path;
}

/** Save a collection's table (written right away; the Stocks page debounces its edits). */
export async function saveStockTable(path: string, table: StockTable) {
  await saveBody(path, writeStockTable(table));
}

/** Rename a collection: its title and its file name. */
export async function renameStockCollection(path: string, title: string): Promise<string> {
  patchMeta(path, { title: title.trim() || 'Stocks' }, 0);
  await flushWrite(path);
  return syncFileName(path);
}

export interface NewCardOptions {
  title?: string;
  status?: string;
  order?: number;
  due?: string;
  start?: string;
  /** Tasks: a start time (HH:MM) on the day it is due. */
  time?: string;
  links?: string[];
  open?: boolean;
}

export async function createCard(boardFolder: string, opts: NewCardOptions = {}): Promise<string> {
  const v = vault();
  const { config, docs } = getState();
  const board = docs[join(boardFolder, LAYOUT.boardFile)];
  const id = nextId(config.cardPrefix, 4);
  const title = opts.title?.trim() || `Untitled ${cardNoun(boardCards(board))}`;
  const status = opts.status ?? board?.columns?.[0]?.id ?? 'todo';
  const siblings = Object.values(docs).filter((d) => d.kind === 'card' && dirname(d.path) === boardFolder && d.status === status);
  const order = opts.order ?? (siblings.length ? Math.max(...siblings.map((d) => d.order ?? 0)) + 1 : 1);
  const now = localIso();
  const path = await uniquePath(v, boardFolder, fileNameFor({ kind: 'card', id, title }));
  await createDoc(
    path,
    {
      kind: 'card',
      id,
      title,
      status,
      order,
      due: opts.due,
      start: opts.start,
      time: timeOfDay(opts.time),
      links: opts.links ?? [],
      tags: [],
      created: now,
      modified: now,
      extra: {},
    },
    '',
  );
  reserved.delete(id);
  if (opts.open && !opts.title?.trim()) blankDrafts.set(path, draftPrint(getState().docs[path]));
  if (opts.open) openPeek(path);
  return path;
}

/**
 * Cards made by New task, which opens them to be filled in, and what they were made with. Closed
 * without anything added (no title, text, date, link or file), one is not kept: it left an
 * “Untitled task” on the board (audit of 21 November).
 */
const blankDrafts = new Map<string, string>();
const SAVE_FACTS = new Set(['text', 'preview', 'modified', 'mtime', 'includes', 'tasks', 'refs', 'stockItems', 'flow', 'reminders']);
const draftPrint = (meta: DocMeta | undefined) =>
  meta
    ? JSON.stringify(
        Object.entries(meta)
          .filter(([k]) => !SAVE_FACTS.has(k))
          .sort(([a], [b]) => a.localeCompare(b)),
      )
    : '';

/** The new task is being written (opened as a page): kept, whatever is in it yet. */
export function keepDraft(path: string) {
  blankDrafts.delete(path);
}

/** A card closed as it was made by New task goes, as if never made. True when it went. */
export async function discardBlankDraft(path: string): Promise<boolean> {
  const print = blankDrafts.get(path);
  if (print === undefined) return false;
  blankDrafts.delete(path);
  // The panel's last save (made as it closes) first.
  await new Promise((r) => setTimeout(r));
  await flushAllWrites();
  const meta = getState().docs[path];
  // Renamed (a title was typed), changed, or gone: it is kept, or not ours to remove.
  if (!meta || draftPrint(meta) !== print || getState().peek === path) return false;
  const v = vault();
  if (await v.exists(attachmentsDir(path, meta.id))) return false;
  const { body } = await readDoc(path).catch(() => ({ body: 'unreadable' }));
  if (body.trim()) return false;
  await serialized(path, () => v.remove(path));
  setState((s) => {
    const docs = { ...s.docs };
    delete docs[path];
    return { docs };
  });
  forgetEdit(meta);
  return true;
}

// ───────────────────────────── notes ─────────────────────────────

/** Pages just created whose title should be selected when they open. */
const freshTitles = new Set<string>();
export function takeFreshTitle(path: string): boolean {
  return freshTitles.delete(path);
}

/** A note: a page for meeting notes or ideas, kept in Notes/ and not part of any project. */
export async function createNote(opts: { title?: string; open?: boolean } = {}): Promise<string> {
  const v = vault();
  const { config } = getState();
  const title = opts.title?.trim() || 'Untitled note';
  const id = uniqueNoteId(title);
  await v.mkdir(LAYOUT.notes);
  const now = localIso();
  const path = await uniquePath(v, LAYOUT.notes, fileNameFor({ kind: 'note', id, title }));
  await createDoc(
    path,
    { kind: 'note', id, title, tags: [], author: config.author || undefined, created: now, modified: now, date: localDate(), extra: {} },
    '',
  );
  reserved.delete(id);
  freshTitles.add(path);
  if (opts.open !== false) navigate({ name: 'doc', path });
  return path;
}

// ───────────────────────────── literature ─────────────────────────────

/** A paper already in Literature/ with the same DOI, PubMed ID or title and year. */
export function findReference(info: RefInfo): DocMeta | undefined {
  const norm = (s?: string) => (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  return Object.values(getState().docs).find((d) => {
    if (d.kind !== 'reference') return false;
    const r = refFromMeta(d);
    if (info.doi && r.doi && info.doi.toLowerCase() === r.doi.toLowerCase()) return true;
    if (info.pmid && r.pmid && info.pmid === r.pmid) return true;
    return !!info.title && norm(info.title) === norm(r.title) && (info.year ?? '') === (r.year ?? '');
  });
}

/** A paper in Literature/, saved as "<citation key> <title>.md"; the abstract (if any) and your notes are its body. */
export async function createReference(info: RefInfo, opts: { open?: boolean } = {}): Promise<string> {
  const v = vault();
  const taken = new Set(
    [...Object.values(getState().docs).map((d) => d.id), ...reserved, ...getState().trash.map((t) => t.id ?? '')].map((id) => id.toLowerCase()),
  );
  const id = citationKey(info, taken);
  reserved.add(id);
  await v.mkdir(LAYOUT.literature);
  const now = localIso();
  const title = info.title.trim() || 'Untitled paper';
  const path = await uniquePath(v, LAYOUT.literature, fileNameFor({ kind: 'reference', id, title }));
  const body = info.abstract ? `## Abstract\n\n${info.abstract}\n\n## Notes\n\n` : '';
  await createDoc(path, { kind: 'reference', id, title, tags: [], created: now, modified: now, extra: refExtra(info) }, body);
  reserved.delete(id);
  if (opts.open) navigate({ name: 'doc', path });
  return path;
}

/** Papers from a BibTeX or RIS file; those already in the notebook are skipped. */
export async function importReferences(infos: RefInfo[]): Promise<{ added: string[]; skipped: number }> {
  const added: string[] = [];
  let skipped = 0;
  for (const info of infos) {
    if (findReference(info)) skipped++;
    else added.push(await createReference(info));
  }
  return { added, skipped };
}

// ───────────────────────────── rename / move / trash ─────────────────────────────

function replaceDocPath(from: string, to: string) {
  const moved = getState().docs[from];
  if (moved && !moved.id) void moveHistory(vault(), { path: from }, { path: to }).catch(() => undefined);
  const session = sessions.get(from);
  if (session) sessions.set(to, session);
  sessions.delete(from);
  renamedTo.set(from, to);
  renamedTo.delete(to);
  const timer = pending.get(from);
  if (timer) {
    clearTimeout(timer);
    pending.delete(from);
  }
  setState((s) => {
    const docs = { ...s.docs };
    const meta = docs[from];
    delete docs[from];
    if (meta) docs[to] = { ...meta, path: to };
    const docKeys = { ...s.docKeys, [to]: s.docKeys[from] ?? from };
    delete docKeys[from];
    const openTabs = s.openTabs.map((p) => (p === from ? to : p)).filter((p, i, arr) => arr.indexOf(p) === i);
    const route = (s.route.name === 'doc' && s.route.path === from ? { name: 'doc', path: to } : s.route) as typeof s.route;
    const peek = s.peek === from ? to : s.peek;
    const peekSplit = s.peekSplit === from ? to : s.peekSplit;
    return { docs, docKeys, openTabs, route, peek, peekSplit };
  });
  rekeyOpenDoc(from, to);
  if (timer) scheduleWrite(to);
  const st = getState();
  if (st.route.name === 'doc' && st.route.path === to) navigate(st.route, { replace: true });
}

/** Old path → new path, so callers holding a stale path still find the doc after a rename. */
const renamedTo = new Map<string, string>();
export function currentPath(path: string): string {
  if (getState().docs[path]) return path;
  let p = path;
  for (let i = 0; i < 50 && renamedTo.has(p); i++) {
    p = renamedTo.get(p)!;
    if (getState().docs[p]) break;
  }
  return p;
}

let renameQueue: Promise<unknown> = Promise.resolve();

/** Rename the file to match the doc's title ("EXP-0007 New title.md"). Calls are serialized. */
export function syncFileName(path: string): Promise<string> {
  const run = async (): Promise<string> => {
    const p = currentPath(path);
    const meta = getState().docs[p];
    if (!meta || meta.kind === 'board') return p;
    const wanted = fileNameFor(meta);
    if (basename(p) === wanted) return p;
    await flushWrite(p);
    const v = vault();
    // Case-only rename (e.g. "dna" -> "DNA"): on case-insensitive disks, uniquePath sees the file
    // itself via exists() and appends " (2)". Check exact directory listing instead.
    const sameFold = basename(p).toLowerCase() === wanted.toLowerCase();
    const target =
      sameFold && !(await v.list(dirname(p))).some((e) => e.name === wanted) ? join(dirname(p), wanted) : await uniquePath(v, dirname(p), wanted);
    if (target === p) return p;
    const oldAtt = attachmentsDir(p, meta.id);
    const oldKey = stem(p);
    await serialized(p, () => moveFile(v, p, target));
    renamedTo.set(p, target);
    replaceDocPath(p, target);
    if (!meta.id && oldKey !== stem(target) && (await v.exists(oldAtt))) {
      const nextKey = stem(target);
      const nextAtt = attachmentsDir(target, '');
      if (await v.exists(nextAtt)) {
        for (const f of await walk(v, oldAtt)) {
          if (f.kind !== 'file') continue;
          const rel = f.path.slice(oldAtt.length + 1);
          const dst = join(nextAtt, rel);
          if (!(await v.exists(dst))) await copyFile(v, f.path, dst);
        }
        await v.remove(oldAtt);
      } else {
        await moveDir(v, oldAtt, nextAtt);
      }
      await rewriteBody(target, (b) => rekeyAttachmentLinks(b, oldKey, nextKey), 'The page disappeared').catch(() => undefined);
    }
    return target;
  };
  const next = renameQueue.then(run, run);
  renameQueue = next.catch(() => undefined);
  return next;
}

export async function moveDoc(stalePath: string, folder: string): Promise<string> {
  const path = currentPath(stalePath);
  const meta = getState().docs[path];
  if (!meta || dirname(path) === folder) return path;
  if (!(await flushWrite(path))) return path;
  const v = vault();
  const target = await uniquePath(v, folder, basename(path));
  await serialized(path, () => moveFile(v, path, target));
  const att = attachmentsDir(path, meta.id);
  const sharedAtt = Object.values(getState().docs).some((d) => d.path !== path && attachmentsDir(d.path, d.id) === att);
  const hadAtt = await v.exists(att);
  if (hadAtt) {
    const dest = attachmentsDir(target, meta.id);
    if (sharedAtt) {
      await mergeAttachments(v, att, dest);
    } else if (await v.exists(dest)) {
      await mergeAttachments(v, att, dest);
      await v.remove(att);
    } else {
      await moveDir(v, att, dest);
    }
  }
  replaceDocPath(path, target);
  if (hadAtt && !meta.id && stem(path) !== stem(target)) {
    await rewriteBody(target, (b) => rekeyAttachmentLinks(b, stem(path), stem(target)), 'The page disappeared').catch(() => undefined);
  }
  toast(`Moved to ${folder.split('/').slice(1).join(' / ') || 'Projects'}`, 'success');
  return target;
}

function trashStamp() {
  return localIso().slice(0, 19).replace(/[:T]/g, '-');
}

export async function trashDoc(path: string, opts: { quiet?: boolean } = {}) {
  const meta = getState().docs[path];
  if (!meta) return;
  if (!(await savedInside(path))) {
    toast(`“${meta.title}” was not moved to the trash. ${NOT_SAVED}`, 'error');
    return;
  }
  const v = vault();
  const stamp = trashStamp();
  let name = `${stamp} ${basename(path)}`;
  for (let n = 2; await v.exists(join(TRASH_DIR, name)); n++) name = `${stamp} ${n} ${basename(path)}`;
  const att = attachmentsDir(path, meta.id);
  const sharedAtt = Object.values(getState().docs).some((d) => d.path !== path && attachmentsDir(d.path, d.id) === att);
  const attBase = `${meta.id || stem(path)} attachments`;
  let attName = `${stamp} ${attBase}`;
  const hadAtt = !sharedAtt && (await v.exists(att));
  if (hadAtt) for (let n = 2; await v.exists(join(TRASH_DIR, attName)); n++) attName = `${stamp} ${n} ${attBase}`;
  // Where it came from is noted first, so the trash never lists it without knowing.
  const record: TrashRecord = {
    name,
    kind: 'doc',
    from: path,
    title: meta.title,
    docKind: meta.kind,
    id: meta.id || undefined,
    deleted: localIso(),
    attachments: hadAtt ? { name: attName, from: att } : undefined,
  };
  await updateTrashIndex((items) => [...items, record]);
  await serialized(path, () => moveFile(v, path, join(TRASH_DIR, name)));
  if (hadAtt) await moveDir(v, att, join(TRASH_DIR, attName));
  const closedIdx = getState().openTabs.indexOf(path);
  setState((s) => {
    const docs = { ...s.docs };
    delete docs[path];
    const openTabs = s.openTabs.filter((p) => p !== path);
    return { docs, openTabs, peek: s.peek === path ? null : s.peek, peekSplit: s.peekSplit === path ? null : s.peekSplit };
  });
  await loadTrash();
  const st = getState();
  if (st.openTabs.length === 0 && ((st.route.name === 'doc' && st.route.path === path) || closedIdx !== -1)) {
    if (st.route.name !== 'home') navigate({ name: 'home' }, { replace: true });
  } else if (st.route.name === 'doc' && st.route.path === path) {
    const nextPath = closedIdx >= 0 && st.openTabs.length > 0 ? st.openTabs[Math.min(closedIdx, st.openTabs.length - 1)] : undefined;
    navigate(nextPath ? { name: 'doc', path: nextPath } : { name: 'home' }, { replace: true });
  }
  if (!opts.quiet) toast(`Moved “${meta.title}” to the trash`, 'info', { label: 'Undo', run: () => void restoreFromTrash(record, { quiet: true }) });
  return record;
}

/** The ids of a table's rows seeded as examples (their Notes say so). */
function exampleRowIds(t: StockTable): Set<string> {
  const roles = columnRoles(t.columns);
  const id = roles.indexOf('id');
  const notes = roles.indexOf('notes');
  if (id < 0 || notes < 0) return new Set();
  return new Set(t.rows.filter((r) => r[notes]?.trim() === EXAMPLE_STOCK_NOTE).map((r) => r[id]?.trim() ?? ''));
}

/**
 * The seeded examples still in the notebook: pages marked `example: true`, and stock rows whose Notes
 * say Example. What one of your own pages links to stays (removing it would break the link).
 */
export function exampleContent(): { docs: DocMeta[]; stocks: { path: string; ids: string[] }[] } {
  const all = Object.values(getState().docs);
  const yours = all.filter((d) => !isExample(d));
  const linked = new Set(yours.flatMap((d) => [...(d.refs ?? []), ...(d.links ?? []), ...(d.protocols ?? [])]));
  const docs = all.filter((d) => isExample(d) && !backlinksOf(d, yours).length);
  const stocks: { path: string; ids: string[] }[] = [];
  for (const d of all) {
    if (d.kind !== 'stocks' || !d.stockItems?.length) continue;
    const ids = d.stockItems.filter((i) => i.summary.split(' · ').includes(EXAMPLE_STOCK_NOTE) && !linked.has(i.id)).map((i) => i.id);
    if (ids.length) stocks.push({ path: d.path, ids });
  }
  return { docs, stocks };
}

/** Settings → Remove the examples: the example pages go to the trash, the example stock rows are taken out. */
export async function removeExamples(): Promise<{ pages: number; stocks: number }> {
  const { docs, stocks } = exampleContent();
  let pages = 0;
  for (const d of docs) if (await trashDoc(d.path, { quiet: true })) pages++;
  let rows = 0;
  for (const { path, ids } of stocks) {
    const { body } = await readDoc(path);
    const t = parseStockTable(body);
    const example = exampleRowIds(t);
    const idCol = columnRoles(t.columns).indexOf('id');
    const keep = t.rows.filter((r) => {
      const id = r[idCol]?.trim() ?? '';
      return !(example.has(id) && ids.includes(id));
    });
    rows += t.rows.length - keep.length;
    if (keep.length !== t.rows.length) await saveStockTable(path, { ...t, rows: keep });
  }
  // The example's folder goes too once nothing is left in it.
  const folder = join(LAYOUT.projects, EXAMPLE_FOLDER);
  const v = vault();
  if ((await v.exists(folder)) && !(await v.list(folder)).length) {
    await v.remove(folder);
    await rescan();
  }
  return { pages, stocks: rows };
}

export async function createFolder(parent: string, name: string): Promise<string> {
  const v = vault();
  const base = sanitizeFileName(name, 'New folder');
  let path = join(parent || LAYOUT.projects, base);
  for (let i = 2; await v.exists(path); i++) path = join(parent || LAYOUT.projects, `${base} (${i})`);
  await v.mkdir(path);
  setState((s) => ({ folders: [...s.folders, path].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })) }));
  return path;
}

export async function renameFolder(path: string, name: string): Promise<string> {
  const v = vault();
  const target = join(dirname(path), sanitizeFileName(name, 'Folder'));
  if (target === path) return path;
  if (await v.exists(target)) throw new Error(`A folder named “${name}” already exists`);
  if (!(await savedInside(path))) throw new Error(`The folder was not renamed. ${NOT_SAVED}`);
  const remap = (p: string) => (p === path ? target : join(target, p.slice(path.length + 1)));
  const movedDocs = Object.values(getState().docs)
    .filter((d) => isInside(d.path, path))
    .map((d) => ({ meta: d, from: d.path, to: remap(d.path) }));
  await moveDir(v, path, target);
  for (const { meta, from, to } of movedDocs) {
    if (!meta.id) await moveHistory(v, { path: from }, { path: to }).catch(() => undefined);
    const session = sessions.get(from);
    if (session) sessions.set(to, session);
    sessions.delete(from);
    renamedTo.set(from, to);
    renamedTo.delete(to);
    rekeyOpenDoc(from, to);
  }
  setState((s) => {
    const docKeys = { ...s.docKeys };
    for (const { from, to } of movedDocs) {
      docKeys[to] = docKeys[from] ?? from;
      delete docKeys[from];
    }
    const remapOpt = (p: string | null) => (p && isInside(p, path) ? remap(p) : p);
    const openTabs = s.openTabs.map((p) => (isInside(p, path) ? remap(p) : p)).filter((p, i, arr) => arr.indexOf(p) === i);
    return { docKeys, openTabs, peek: remapOpt(s.peek), peekSplit: remapOpt(s.peekSplit) };
  });
  await rescan();
  const r = getState().route;
  if (r.name === 'folder' && isInside(r.path, path)) navigate({ name: 'folder', path: remap(r.path) }, { replace: true });
  if (r.name === 'board' && isInside(r.path, path)) navigate({ name: 'board', path: remap(r.path) }, { replace: true });
  if (r.name === 'doc' && isInside(r.path, path)) navigate({ name: 'doc', path: remap(r.path) }, { replace: true });
  return target;
}

export async function trashFolder(path: string): Promise<boolean> {
  const v = vault();
  if (!(await savedInside(path))) {
    toast(`“${basename(path)}” was not moved to the trash. ${NOT_SAVED}`, 'error');
    return false;
  }
  const stamp = trashStamp();
  let name = `${stamp} ${basename(path)}`;
  for (let n = 2; await v.exists(join(TRASH_DIR, name)); n++) name = `${stamp} ${n} ${basename(path)}`;
  const board = isInside(path, LAYOUT.boards) ? getState().docs[join(path, LAYOUT.boardFile)] : undefined;
  const record: TrashRecord = { name, kind: 'folder', from: path, title: board?.title ?? basename(path), deleted: localIso() };
  await updateTrashIndex((items) => [...items, record]);
  await moveDir(v, path, join(TRASH_DIR, name));
  const prevTabs = getState().openTabs;
  setState((s) => ({
    openTabs: s.openTabs.filter((p) => !isInside(p, path)),
    peek: s.peek && isInside(s.peek, path) ? null : s.peek,
    peekSplit: s.peekSplit && isInside(s.peekSplit, path) ? null : s.peekSplit,
  }));
  await rescan();
  const st = getState();
  const r = st.route;
  const closedAnyTab = prevTabs.some((p) => isInside(p, path));
  if (st.openTabs.length === 0 && closedAnyTab) {
    if (r.name !== 'home') navigate({ name: 'home' }, { replace: true });
  } else if ((r.name === 'folder' || r.name === 'board' || r.name === 'doc') && isInside(r.path, path)) {
    if (r.name === 'doc' && st.openTabs.length > 0) {
      const removedIdx = prevTabs.indexOf(r.path);
      const nextPath = st.openTabs[Math.min(Math.max(0, removedIdx), st.openTabs.length - 1)];
      navigate({ name: 'doc', path: nextPath }, { replace: true });
    } else {
      navigate({ name: 'home' }, { replace: true });
    }
  }
  toast(`Moved ${board ? 'board' : 'folder'} “${record.title}” to the trash`, 'info', {
    label: 'Undo',
    run: () => void restoreFromTrash(record, { quiet: true }),
  });
  return true;
}

// ───────────────────────────── the trash ─────────────────────────────

let trashIndexQueue: Promise<unknown> = Promise.resolve();

/** Change trash.json (one change at a time). */
function updateTrashIndex(change: (items: TrashRecord[]) => TrashRecord[]): Promise<void> {
  const run = async () => {
    const v = vault();
    const items = (await v.exists(TRASH_INDEX)) ? parseTrashIndex(await v.readText(TRASH_INDEX)) : [];
    const next = change(items);
    if (next.length) await v.write(TRASH_INDEX, serializeTrashIndex(next));
    else await v.remove(TRASH_INDEX);
  };
  const next = trashIndexQueue.then(run, run);
  trashIndexQueue = next.catch(() => undefined);
  return next;
}

/** Read what is in the trash again (when the notebook opens, and on the Trash page). */
let trashLoads = 0;
export async function loadTrash(): Promise<TrashItem[]> {
  const v = getState().vault;
  if (!v) return [];
  // Two reads at once: the later one wins, even if the earlier one finishes last.
  const load = ++trashLoads;
  const trash = await listTrash(v).catch(() => getState().trash);
  if (load === trashLoads) setState({ trash });
  return trash;
}

/** A free path for something coming back: its own if it is free, else "Name (restored).md". */
async function freePath(v: Vault, path: string, isFolder: boolean): Promise<string> {
  if (!(await v.exists(path))) return path;
  if (!isFolder) return uniquePath(v, dirname(path), basename(path));
  for (let i = 1; ; i++) {
    const p = `${path} (restored${i > 1 ? ` ${i}` : ''})`;
    if (!(await v.exists(p))) return p;
  }
}

/** Put a trashed page or folder back where it was, with its attachments. Returns where it went. */
export async function restoreFromTrash(item: TrashItem, opts: { quiet?: boolean } = {}): Promise<string> {
  const v = vault();
  const src = join(TRASH_DIR, item.name);
  if (!(await v.exists(src))) {
    await loadTrash();
    throw new Error('It is no longer in the trash');
  }
  const target = await freePath(v, item.from, item.kind === 'folder');
  await v.mkdir(dirname(target));
  if (item.kind === 'folder') {
    for (const k of [...renamedTo.keys()]) if (k === target || isInside(k, target)) renamedTo.delete(k);
    await moveDir(v, src, target);
  } else {
    renamedTo.delete(target);
    await moveFile(v, src, target);
    if (item.attachments && (await v.exists(join(TRASH_DIR, item.attachments.name)))) {
      const trashAtt = join(TRASH_DIR, item.attachments.name);
      // Back where it was, unless the page had to take a new name (then beside it, under that name).
      const att = target === item.from ? item.attachments.from : attachmentsDir(target, item.id ?? '');
      if (await v.exists(att)) {
        await mergeAttachments(v, trashAtt, att);
        await v.remove(trashAtt);
      } else {
        await moveDir(v, trashAtt, att);
      }
    }
  }
  await updateTrashIndex((items) => items.filter((r) => r.name !== item.name));
  await rescan();
  if (item.kind === 'doc' && !item.id && stem(item.from) !== stem(target)) {
    await rewriteBody(target, (b) => rekeyAttachmentLinks(b, stem(item.from), stem(target)), 'The page disappeared').catch(() => undefined);
  }
  if (!opts.quiet) {
    const where = dirname(target).split('/').join(' / ') || 'the notebook';
    const open =
      item.kind === 'doc'
        ? { label: 'Open', run: () => navigate({ name: 'doc', path: target }) }
        : item.from.startsWith(LAYOUT.boards + '/')
          ? { label: 'Open', run: () => navigate({ name: 'board', path: target }) }
          : { label: 'Open', run: () => navigate({ name: 'folder', path: target }) };
    toast(`Restored “${item.title}” to ${where}`, 'success', open);
  }
  return target;
}

/** Delete a trashed page or folder for good (with its attachments and version history). */
export async function deleteFromTrash(item: TrashItem): Promise<void> {
  const v = vault();
  const trashedPath = join(TRASH_DIR, item.name);
  const histCandidates: string[] = [];
  if (item.kind === 'doc') {
    histCandidates.push(historyPathFor({ id: item.id, path: item.from }));
  } else {
    for (const f of await walk(v, trashedPath).catch(() => [])) {
      if (f.kind !== 'file' || extname(f.path) !== '.md') continue;
      const text = await v.readText(f.path).catch(() => '');
      const { data } = text ? splitFrontMatter(text) : { data: {} as Record<string, unknown> };
      const id = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : undefined;
      const rel = f.path.slice(trashedPath.length + 1);
      histCandidates.push(historyPathFor({ id, path: join(item.from, rel) }));
    }
  }
  await v.remove(trashedPath);
  if (item.attachments) await v.remove(join(TRASH_DIR, item.attachments.name));
  await updateTrashIndex((items) => items.filter((r) => r.name !== item.name));
  await loadTrash();
  // Their histories go too, unless a live page or remaining trash item points to the same history file.
  const liveHists = new Set(Object.values(getState().docs).map((d) => historyPathFor(d)));
  const trashHists = new Set(
    getState()
      .trash.filter((t) => t.kind === 'doc')
      .map((t) => historyPathFor({ id: t.id, path: t.from })),
  );
  for (const h of new Set(histCandidates)) {
    if (!liveHists.has(h) && !trashHists.has(h)) await v.remove(h).catch(() => undefined);
  }
}

/** Delete everything in the trash for good. */
export async function emptyTrash(): Promise<number> {
  const items = await loadTrash();
  for (const item of items) await deleteFromTrash(item);
  const v = vault();
  // Anything else left in there (stray attachments).
  if (await v.exists(TRASH_DIR)) await v.remove(TRASH_DIR);
  setState({ trash: [] });
  return items.length;
}

export async function trashBoard(folder: string): Promise<boolean> {
  return trashFolder(folder);
}

// ───────────────────────────── import / export ─────────────────────────────

/**
 * The pages whose last changes are not in their files yet (they could not be saved), as their
 * files would be: what this browser holds of them.
 */
function unsavedFiles(): Map<string, string> {
  const out = new Map<string, string>();
  const { docs } = getState();
  // (Being written now counts too: it may yet fail.)
  for (const path of new Set([...failedWrites, ...pending.keys(), ...chains.keys(), ...unsavedBodies.keys(), ...metaDirty.keys()])) {
    const meta = docs[path];
    const body = openBodies.get(path)?.() ?? unsavedBodies.get(path) ?? lastBodies.get(path);
    if (meta && body !== undefined) out.set(path, joinFrontMatter(frontMatterFromMeta(meta), body));
  }
  return out;
}

export async function exportZip(): Promise<{ blob: Blob; name: string }> {
  // A notebook whose last changes could not be saved is still exported (it may be the way out),
  // with those changes in it, from what this browser holds of them.
  const saved = await flushAllWrites();
  const unsaved = saved ? new Map<string, string>() : unsavedFiles();
  if (!saved)
    toast(
      unsaved.size
        ? `Some recent changes could not be saved; this export has them (${unsaved.size} page${unsaved.size === 1 ? '' : 's'}).`
        : 'Some recent changes could not be saved, so they are not in this export.',
      unsaved.size ? 'info' : 'error',
    );
  const v = vault();
  const files: Record<string, Uint8Array> = {};
  for (const e of await walk(v, '', (x) => x.name === '.trash')) {
    if (e.kind !== 'file') continue;
    files[e.path] = new Uint8Array(await (await v.readBlob(e.path)).arrayBuffer());
  }
  for (const [path, text] of unsaved) files[path] = strToU8(text);
  if (!Object.keys(files).length) files['README.txt'] = strToU8('Empty notebook');
  const zipped = zipSync(files, { level: 6 });
  const name = `${sanitizeFileName(getState().config.name || v.name, 'notebook')} ${localDate()}.zip`;
  return { blob: new Blob([zipped.slice()], { type: 'application/zip' }), name };
}

/**
 * A name in a zip as a path in the notebook: with / between folders (some Windows tools write \),
 * and nothing before the first folder. Null for a name that points outside (".." in it): a zip from
 * elsewhere must not put files anywhere but in the notebook.
 */
export function zipPath(name: string): string | null {
  const parts = name
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p !== '' && p !== '.');
  if (!parts.length || parts.some((p) => p === '..' || p.includes('\0'))) return null;
  return parts.join('/');
}

/** The files of a zip (e.g. an exported notebook) by path, without a single top-level folder around them all. */
export function unpackZip(data: Uint8Array): { path: string; data: Uint8Array }[] {
  const packed = unzipSync(data);
  // By the path each file gets in the notebook: one that would lead out of it is left out.
  const entries: Record<string, Uint8Array> = {};
  for (const [name, bytes] of Object.entries(packed)) {
    const path = name.endsWith('/') || name.endsWith('\\') ? null : zipPath(name);
    if (path && !path.startsWith('__MACOSX')) entries[path] = bytes;
  }
  const names = Object.keys(entries);
  // A zipped notebook folder ("My notebook/Projects/…") loses its outer folder, but not a zip of just "Projects/…".
  const own = new Set<string>([
    LAYOUT.projects,
    LAYOUT.protocols,
    LAYOUT.stocks,
    LAYOUT.templates,
    LAYOUT.boards,
    LAYOUT.notes,
    LAYOUT.literature,
    LAYOUT.appDir,
    LAYOUT.legacyAppDir,
    '.trash',
  ]);
  const firstSeg = names[0]?.split('/')[0] ?? '';
  const strip = names.length > 0 && !own.has(firstSeg) && names.every((n) => n.split('/').length > 1 && n.split('/')[0] === firstSeg);
  return names.map((n) => ({ path: strip ? n.split('/').slice(1).join('/') : n, data: entries[n] })).filter((f) => f.path);
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Import a zip (e.g. an exported notebook) into the open notebook. Files that are already there
 * unchanged are skipped; a file that differs is added next to the existing one as a copy.
 */
export function importSummary(r: { added: number; copies: number; unchanged: number }): string {
  const parts = [`${r.added} new file${r.added === 1 ? '' : 's'}`];
  if (r.copies) parts.push(`${r.copies} changed (added as copies next to the existing files)`);
  if (r.unchanged) parts.push(`${r.unchanged} unchanged`);
  return `Imported: ${parts.join(', ')}.`;
}

export async function importZip(file: Blob): Promise<{ added: number; copies: number; unchanged: number }> {
  const v = vault();
  const result = { added: 0, copies: 0, unchanged: 0 };
  for (const f of unpackZip(new Uint8Array(await file.arrayBuffer()))) {
    if (isConfigFile(f.path)) continue;
    // Version history is the notebook's own; activity adds up (also from a notebook made before the app was renamed).
    if (f.path.startsWith(`${HISTORY_DIR}/`) || f.path.startsWith(`${LAYOUT.legacyAppDir}/history/`)) continue;
    if (f.path === ACTIVITY_FILE || f.path === `${LAYOUT.legacyAppDir}/activity.json`) {
      await importActivity(strFromU8(f.data));
      continue;
    }
    let target = f.path;
    if (await v.exists(f.path)) {
      if (sameBytes(new Uint8Array(await (await v.readBlob(f.path)).arrayBuffer()), f.data)) {
        result.unchanged++;
        continue;
      }
      target = await uniquePath(v, dirname(f.path), basename(f.path));
      result.copies++;
    } else result.added++;
    await v.write(target, f.data.slice());
  }
  await rescan();
  return result;
}

/**
 * Open an exported notebook (.zip) as a new notebook stored in this browser, e.g. on a phone or
 * tablet, which cannot open folders. `create` makes the empty vault.
 */
export async function openZipNotebook(file: File, create: (name: string) => Promise<Vault>): Promise<number> {
  const files = unpackZip(new Uint8Array(await file.arrayBuffer()));
  if (!files.some((f) => f.path.endsWith('.md'))) throw new Error('This .zip does not contain a notebook (no Markdown files in it).');
  const name = stem(file.name).replace(/\s+\d{4}-\d{2}-\d{2}$/, '');
  return openNotebookCopy(
    files.map((f) => ({ path: f.path, read: () => f.data.slice() })),
    name,
    create,
  );
}

// Files a computer adds to folders on its own, and a Git repository's internals: not part of the notebook.
const FOLDER_JUNK = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$|(^|\/)\.git\//;

/**
 * Open a notebook folder in a browser that can read folders but not save into them (Safari,
 * Firefox): its files are copied into a new notebook stored in this browser. `files` come from a
 * folder picker, each with its path inside the chosen folder in `webkitRelativePath`.
 */
export async function openFolderCopyNotebook(files: File[], create: (name: string) => Promise<Vault>): Promise<number> {
  const folder = files[0]?.webkitRelativePath.split('/')[0] || '';
  const inFolder = (f: File) => f.webkitRelativePath.split('/').slice(1).join('/');
  const kept = files.filter((f) => inFolder(f) && !FOLDER_JUNK.test(inFolder(f)));
  if (!kept.some((f) => inFolder(f).endsWith('.md')))
    throw new Error(
      `${folder ? `“${folder}”` : 'This folder'} has no notebook in it (no Markdown files). To start a new notebook, use “Create browser notebook”.`,
    );
  return openNotebookCopy(
    kept.map((f) => ({ path: inFolder(f), read: async () => new Uint8Array(await f.arrayBuffer()) })),
    folder,
    create,
  );
}

/** Copy a notebook's files into a new browser notebook and open it. Named after its config, else `fallbackName`. */
async function openNotebookCopy(
  files: { path: string; read: () => Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>> }[],
  fallbackName: string,
  create: (name: string) => Promise<Vault>,
): Promise<number> {
  let name = fallbackName || 'Lab notebook';
  const config = files.find((f) => isConfigFile(f.path));
  try {
    if (config) name = (JSON.parse(strFromU8(await config.read())) as { name?: string }).name || name;
  } catch {
    // Keep the file or folder name.
  }
  const v = await create(name);
  // One file at a time, so a folder of large images is never all in memory at once.
  for (const f of files) await v.write(f.path, await f.read());
  await openNotebook(v, { seed: false });
  for (const d of [
    LAYOUT.projects,
    LAYOUT.protocols,
    LAYOUT.stocks,
    LAYOUT.templates,
    LAYOUT.subtemplates,
    LAYOUT.boards,
    LAYOUT.notes,
    LAYOUT.literature,
  ])
    if (!(await v.exists(d))) await v.mkdir(d);
  return files.length;
}

// ───────────────────────────── connected devices ─────────────────────────────

/** Paths changed by the other device, reloaded without the "changed outside" note. */
let remoteRescan: ReturnType<typeof setTimeout> | undefined;
let remotePaths = new Set<string>();
function remoteChanged(paths: string[]) {
  for (const p of paths) {
    quietReloads.add(p);
    setTimeout(() => quietReloads.delete(p), 3000);
    remotePaths.add(p);
  }
  clearTimeout(remoteRescan);
  remoteRescan = setTimeout(() => {
    const changed = [...remotePaths];
    remotePaths = new Set();
    void refreshRemote(changed).then(async () => {
      // The other device may have changed the notebook's settings (name, ID prefixes, statuses).
      const v = getState().vault;
      if (v && changed.some(isConfigFile)) {
        const config = await loadConfig(v);
        if (config) setState({ config });
      }
      warnDuplicateIds();
    });
  }, 100);
}

/**
 * Take in what the other device changed. Pages it edited (the usual case, a page saved as someone
 * types on the other device) are read again one by one; anything else (a page added, deleted or
 * moved, a folder, the trash) rescans the notebook.
 */
async function refreshRemote(paths: string[]): Promise<void> {
  const v = getState().vault;
  if (!v) return;
  const docs = getState().docs;
  const editedPages = paths.filter((p) => docs[p] || isConfigFile(p));
  if (editedPages.length !== paths.length) return rescan();
  const fresh: Record<string, DocMeta> = {};
  for (const path of paths) {
    if (isConfigFile(path)) continue;
    const stat = await v.stat(path);
    if (!stat) return rescan(); // gone after all
    if (pending.has(path) || chains.has(path) || failedWrites.has(path) || metaDirty.has(path)) continue; // the store is ahead of the disk
    const meta = await readMeta(v, path, docs[path].kind, stat.lastModified).catch(() => null);
    if (!meta) return rescan();
    fresh[path] = meta;
  }
  if (!Object.keys(fresh).length) return;
  setState((s) => ({ docs: { ...s.docs, ...fresh } }));
  for (const [path, now] of Object.entries(fresh)) {
    const listener = externalListeners.get(path);
    const known = lastWritten.get(path);
    if (listener && known !== undefined && now.mtime !== known && !pending.has(path) && !chains.has(path)) {
      lastWritten.set(path, now.mtime);
      listener();
    }
  }
}

/**
 * Each device numbers new entries after the highest ID it knows. Entries made on both while they
 * were apart can share an ID: both are kept, and this says which ones, once.
 */
const warnedIds = new Set<string>();
/** “A and B”, “A, B and C”: said “Both are kept” of three pages (design check of 21 November). */
const listed = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

function warnDuplicateIds() {
  const byId = new Map<string, DocMeta[]>();
  for (const d of Object.values(getState().docs))
    if (d.id && (d.kind === 'entry' || d.kind === 'protocol' || d.kind === 'card' || d.kind === 'reference'))
      byId.set(d.id, [...(byId.get(d.id) ?? []), d]);
  for (const [id, docs] of byId) {
    const key =
      id +
      '|' +
      docs
        .map((d) => d.path)
        .sort()
        .join('|');
    if (docs.length < 2 || warnedIds.has(key)) continue;
    warnedIds.add(key);
    toast(
      `${id} is now the ID of ${docs.length} pages, made on different devices while they were apart: ${listed(docs.map((d) => `“${d.title}”`))}. ${docs.length === 2 ? 'Both are' : 'All are'} kept.`,
      'info',
      { label: 'Review', run: () => navigate({ name: 'phone' }) },
      { sticky: true },
    );
  }
}

/** Whether this version of a page (a fingerprint of its file) is in its version history here. */
async function inHistory(path: string, h: string): Promise<boolean> {
  const v = getState().vault;
  if (!v) return false;
  const meta = getState().docs[path];
  const history = await readHistory(v, historyPathFor(meta ?? { path })).catch(() => null);
  if (!history) return false;
  const enc = new TextEncoder();
  for (const text of versionTexts(history)) if ((await fingerprint(enc.encode(text))) === h) return true;
  return false;
}

/**
 * Whether this version `h` of `path` is already known on this device: in `path`'s version history,
 * in Trash, or belonging to a doc with the same ID that was renamed or moved on this device.
 */
export async function hadVersionOrMoved(path: string, h: string): Promise<boolean> {
  if (await inHistory(path, h)) return true;
  const v = getState().vault;
  if (!v) return false;
  const { docs, trash } = getState();
  for (const t of trash) {
    if (t.from !== path) continue;
    const trashedPath = join(TRASH_DIR, t.name);
    if ((await v.exists(trashedPath)) && (await fileHash(v, trashedPath).catch(() => '')) === h) return true;
    if (t.id) {
      const th = await readHistory(v, historyPathFor({ id: t.id, path: t.from })).catch(() => null);
      if (th) {
        const enc = new TextEncoder();
        for (const text of versionTexts(th)) if ((await fingerprint(enc.encode(text))) === h) return true;
      }
    }
  }
  const idMatch = /^([A-Z]{1,6}-\d+)\s+/.exec(basename(path));
  if (idMatch) {
    const id = idMatch[1];
    for (const d of Object.values(docs)) {
      if (d.id !== id) continue;
      if ((await fileHash(v, d.path).catch(() => '')) === h || (await inHistory(d.path, h))) return true;
    }
  }
  return false;
}

/** "Gel (from iPhone).md", "Gel (from iPhone 2).md": a copy kept when both devices had changed "Gel.md". */
const SYNC_COPY = /^(.+) \(from [^()/]+\)(\.[^./ ]+)?$/;
/** "Western blot (2).md": a numbered duplicate file (e.g. from OS/sync collision). */
const NUMBERED_COPY = /^(.+) \((\d+)\)\.md$/;

export interface SyncCopy {
  copy: string;
  original: string;
  title: string;
  id?: string;
  reason?: 'sync-copy' | 'duplicate-id' | 'numbered-copy';
}

const fileHash = async (v: Vault, path: string) => fingerprint(new Uint8Array(await (await v.readBlob(path)).arrayBuffer()));

async function isDuplicateEquivalent(v: Vault, copy: string, original: string, docs: Record<string, DocMeta>): Promise<boolean> {
  try {
    const h = await fileHash(v, copy);
    if ((await fileHash(v, original)) === h || (await inHistory(original, h))) return true;
    if (copy.endsWith('.md') && original.endsWith('.md')) {
      const a = splitFrontMatter(await v.readText(copy));
      const b = splitFrontMatter(await v.readText(original));
      if (a.body.trim() !== b.body.trim()) return false;
      const mc = docs[copy];
      const mo = docs[original];
      if (!mc || !mo) return a.body.trim() === b.body.trim();
      const extraResult = (mc.result ?? '').trim();
      if (extraResult && extraResult !== (mo.result ?? '').trim()) return false;
      const oTags = new Set(mo.tags);
      if (mc.tags.some((t) => !oTags.has(t))) return false;
      const oProt = new Set(mo.protocols ?? []);
      if ((mc.protocols ?? []).some((p) => !oProt.has(p))) return false;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Duplicate files left behind by syncing: "(from ...)" copies beside their originals, pages sharing
 * the same ID, and numbered "(2).md" copies without an ID. `older`: exact match, version-history
 * ancestor, or identical notes without extra fields; `differ`: changes of their own, to review lossless.
 */
export async function findSyncCopies(): Promise<{ older: SyncCopy[]; differ: SyncCopy[] }> {
  const v = vault();
  const files: string[] = [];
  const visit = async (dir: string) => {
    for (const e of await v.list(dir)) {
      if (e.name.startsWith('.')) continue;
      if (e.kind === 'directory') await visit(e.path);
      else files.push(e.path);
    }
  };
  await visit('');
  const have = new Set(files);
  const docs = getState().docs;
  const older: SyncCopy[] = [];
  const differ: SyncCopy[] = [];
  const seenCopies = new Set<string>();

  for (const copy of files) {
    const m = SYNC_COPY.exec(basename(copy));
    if (!m) continue;
    const original = join(dirname(copy), m[1] + (m[2] ?? ''));
    if (!have.has(original)) continue;
    seenCopies.add(copy);
    const item: SyncCopy = {
      copy,
      original,
      title: docs[copy]?.title ?? basename(copy),
      id: docs[copy]?.id || undefined,
      reason: 'sync-copy',
    };
    ((await isDuplicateEquivalent(v, copy, original, docs)) ? older : differ).push(item);
  }

  const byId = new Map<string, DocMeta[]>();
  for (const d of Object.values(docs)) {
    if (d.id && (d.kind === 'entry' || d.kind === 'protocol' || d.kind === 'card' || d.kind === 'reference')) {
      byId.set(d.id, [...(byId.get(d.id) ?? []), d]);
    }
  }
  const isCopyName = (p: string) => SYNC_COPY.test(basename(p)) || NUMBERED_COPY.test(basename(p));
  for (const [id, group] of byId) {
    if (group.length < 2) continue;
    const sorted = [...group].sort(
      (a, b) =>
        Number(isCopyName(a.path)) - Number(isCopyName(b.path)) ||
        (b.modified ?? '').localeCompare(a.modified ?? '') ||
        (b.mtime ?? 0) - (a.mtime ?? 0) ||
        a.path.localeCompare(b.path),
    );
    const original = sorted[0];
    for (const other of sorted.slice(1)) {
      if (seenCopies.has(other.path)) continue;
      seenCopies.add(other.path);
      const item: SyncCopy = { copy: other.path, original: original.path, title: other.title || basename(other.path), id, reason: 'duplicate-id' };
      ((await isDuplicateEquivalent(v, other.path, original.path, docs)) ? older : differ).push(item);
    }
  }

  for (const copy of files) {
    if (seenCopies.has(copy)) continue;
    const m = NUMBERED_COPY.exec(basename(copy));
    if (!m || docs[copy]?.id) continue;
    const original = join(dirname(copy), `${m[1]}.md`);
    if (!have.has(original)) continue;
    seenCopies.add(copy);
    const item: SyncCopy = { copy, original, title: docs[copy]?.title ?? basename(copy), reason: 'numbered-copy' };
    ((await isDuplicateEquivalent(v, copy, original, docs)) ? older : differ).push(item);
  }

  return { older, differ };
}

/** Merge any attachment files from `fromAtt` into `toAtt` without overwriting existing files. */
async function mergeAttachments(v: Vault, fromAtt: string, toAtt: string): Promise<void> {
  if (fromAtt === toAtt || !(await v.exists(fromAtt))) return;
  for (const entry of await walk(v, fromAtt)) {
    if (entry.kind !== 'file') continue;
    const rel = entry.path.slice(fromAtt.length + 1);
    const dest = join(toAtt, rel);
    if (!(await v.exists(dest))) await copyFile(v, entry.path, dest);
  }
}

/** Move copies to the trash: each copy is also saved into its original's version history first, and shared attachments stay untouched. */
export async function trashSyncCopies(copies: SyncCopy[]): Promise<number> {
  const v = vault();
  const docs = getState().docs;
  let moved = 0;
  for (const { copy, original } of copies) {
    if (!(await v.exists(copy))) continue;
    const meta = docs[copy];
    if (copy.endsWith('.md') && original && (await v.exists(original))) {
      try {
        const copyText = await v.readText(copy);
        await recordVersion(v, docs[original] ?? { path: original }, copyText, Date.now(), {
          keep: true,
          label: `Duplicate copy (${basename(copy)})`,
        });
      } catch (err) {
        console.warn('Could not save duplicate copy in history', copy, err);
      }
    }
    const stamp = trashStamp();
    let name = `${stamp} ${basename(copy)}`;
    for (let n = 2; await v.exists(join(TRASH_DIR, name)); n++) name = `${stamp} ${n} ${basename(copy)}`;
    const copyAtt = meta ? attachmentsDir(copy, meta.id) : '';
    const origAtt = meta && original ? attachmentsDir(original, docs[original]?.id ?? '') : '';
    const sharedAtt =
      !copyAtt ||
      copyAtt === origAtt ||
      Object.values(getState().docs).some(
        (d) => d.path !== copy && !copies.some((c) => c.copy === d.path) && attachmentsDir(d.path, d.id) === copyAtt,
      );
    let attachments: { name: string; from: string } | undefined;
    if (copyAtt && origAtt && copyAtt !== origAtt && (await v.exists(copyAtt))) {
      await mergeAttachments(v, copyAtt, origAtt).catch(() => undefined);
    }
    if (!sharedAtt && (await v.exists(copyAtt))) {
      const attBase = `${meta?.id || stem(copy)} attachments`;
      let attName = `${stamp} ${attBase}`;
      for (let n = 2; await v.exists(join(TRASH_DIR, attName)); n++) attName = `${stamp} ${n} ${attBase}`;
      attachments = { name: attName, from: copyAtt };
    }
    await updateTrashIndex((items) => [
      ...items,
      {
        name,
        kind: 'doc',
        from: copy,
        ...(meta?.id ? { id: meta.id } : {}),
        title: meta?.title ?? basename(copy),
        docKind: meta?.kind,
        deleted: localIso(),
        ...(attachments ? { attachments } : {}),
      } satisfies TrashRecord,
    ]);
    await serialized(copy, () => moveFile(v, copy, join(TRASH_DIR, name)));
    if (attachments) await moveDir(v, copyAtt, join(TRASH_DIR, attachments.name));
    moved++;
  }
  const redirect = new Map<string, string>();
  const trashed = new Set<string>();
  for (const { copy, original } of copies) {
    trashed.add(copy);
    if (original) redirect.set(copy, original);
  }
  const closedOpenTabs = getState().openTabs.some((p) => trashed.has(p));
  setState((s) => ({
    openTabs: s.openTabs
      .map((p) => {
        if (!trashed.has(p)) return p;
        const dest = redirect.get(p);
        return dest && isTabbableDoc(dest, s.docs) ? dest : null;
      })
      .filter((p, i, arr): p is string => !!p && arr.indexOf(p) === i),
  }));
  await rescan();
  const st = getState();
  const resolveKept = (p: string | null): string | null => {
    if (!p || !trashed.has(p)) return p;
    const dest = redirect.get(p);
    return dest && st.docs[dest] ? dest : null;
  };
  const nextPeek = resolveKept(st.peek);
  const nextPeekSplit = resolveKept(st.peekSplit);
  if (nextPeek !== st.peek || nextPeekSplit !== st.peekSplit) {
    setState({ peek: nextPeek, peekSplit: nextPeekSplit });
  }
  if (st.route.name === 'doc' && trashed.has(st.route.path)) {
    const dest = redirect.get(st.route.path);
    if (dest && st.docs[dest]) navigate({ name: 'doc', path: dest }, { replace: true });
    else if (st.openTabs.length > 0) navigate({ name: 'doc', path: st.openTabs[0] }, { replace: true });
    else navigate({ name: 'home' }, { replace: true });
  } else if (closedOpenTabs && st.openTabs.length === 0 && st.route.name !== 'home') {
    navigate({ name: 'home' }, { replace: true });
  }
  return moved;
}

/**
 * Lossless duplicate cleanup: keep `keepPath`, preserve `discardPath`'s full text in `keepPath`'s
 * version history, merge any separate attachments, and move `discardPath` to the trash.
 */
export async function keepOneDuplicate(keepStalePath: string, discardStalePath: string): Promise<void> {
  const keepPath = currentPath(keepStalePath);
  const discardPath = currentPath(discardStalePath);
  if (keepPath === discardPath) return;
  await flushWrite(keepPath);
  await flushWrite(discardPath);
  const v = vault();
  const docs = getState().docs;
  const keepMeta = docs[keepPath];
  const discardMeta = docs[discardPath];
  if (keepMeta && discardMeta) {
    const keepKey = keepMeta.id || stem(keepPath);
    const discardKey = discardMeta.id || stem(discardPath);
    const keepAtt = attachmentsDir(keepPath, keepMeta.id);
    const discardAtt = attachmentsDir(discardPath, discardMeta.id);
    if (keepAtt !== discardAtt && (await v.exists(discardAtt))) {
      await mergeAttachments(v, discardAtt, keepAtt);
    }
    if (discardKey !== keepKey && (await v.exists(keepAtt))) {
      // Rewrite links in keepPath if its own text referenced discard's attachment folder key.
      await rewriteBody(keepPath, (b) => rekeyAttachmentLinks(b, discardKey, keepKey), 'The page disappeared').catch(() => undefined);
    }
  }
  await trashSyncCopies([{ copy: discardPath, original: keepPath, title: discardMeta?.title ?? basename(discardPath) }]);
}

/**
 * Keep both diverging pages that accidentally share an ID by giving `stalePath` its own fresh ID,
 * copying any attachments it references under the new ID, and renaming the file cleanly.
 */
export async function renumberDuplicate(stalePath: string): Promise<string> {
  const path = currentPath(stalePath);
  await flushWrite(path);
  const cur = getState().docs[path];
  if (!cur) return path;
  const v = vault();
  const { config } = getState();
  const oldId = cur.id;
  const newId =
    cur.kind === 'protocol'
      ? nextId(config.protocolPrefix || 'P-', 4)
      : cur.kind === 'card'
        ? nextId(config.cardPrefix, 4)
        : nextId(config.idPrefix, config.idDigits);
  try {
    const { body } = await readDoc(path);
    const folder = dirname(path);
    const oldKey = oldId || stem(path);
    const nextBody = rekeyAttachmentLinks(body, oldKey, newId);
    const oldAtt = attachmentsDir(path, oldId);
    const newAtt = join(folder, LAYOUT.attachments, newId);
    if (await v.exists(oldAtt)) await mergeAttachments(v, oldAtt, newAtt);
    const updated: DocMeta = { ...cur, id: newId, modified: localIso() };
    setState((s) => ({ docs: { ...s.docs, [path]: updated } }));
    markMetaDirty(path);
    await runWrite(path, nextBody);
    lastBodies.set(path, nextBody);
    const finalPath = await syncFileName(path);
    quietReloads.add(finalPath);
    externalListeners.get(finalPath)?.();
    setTimeout(() => quietReloads.delete(finalPath), 2000);
    return finalPath;
  } finally {
    reserved.delete(newId);
  }
}

const conflicts: { path: string; copy: string }[] = [];
let conflictTimer: ReturnType<typeof setTimeout> | undefined;
const resolvedNow: { path: string; kept: 'here' | 'there' }[] = [];
let resolvedTimer: ReturnType<typeof setTimeout> | undefined;

setSyncHooks({
  isBusy: (path) => pending.has(path) || chains.has(path),
  // Overwriting a page with the other device's version: the version it replaces goes into its
  // history. When the two devices meet, always (what they decide then is the risky part); as the
  // other device saves while someone types there, once per editing session, as for edits here.
  beforeOverwrite: async (path, when) => {
    const meta = getState().docs[path];
    const v = getState().vault;
    if (!v || !/\.(md|markdown)$/i.test(path)) return;
    if (when === 'live') return meta ? versionBeforeWrite(v, path, meta) : undefined;
    try {
      const stat = await v.stat(path);
      if (stat)
        await recordVersion(
          v,
          meta ?? { path },
          await v.readText(path),
          stat.lastModified || Date.now(),
          when === 'resolve' ? { keep: true, label: 'Replaced by a later edit' } : { label: 'Before sync' },
        );
    } catch (err) {
      console.warn('Could not keep a version of', path, err);
    }
  },
  keepVersion: async (path, bytes, label) => {
    const v = getState().vault;
    if (!v || !/\.(md|markdown)$/i.test(path)) return;
    const meta = getState().docs[path];
    await recordVersion(v, meta ?? { path }, new TextDecoder().decode(bytes), Date.now(), { keep: true, label });
  },
  resolved: (path, kept, from) => {
    noteResolved({ path, kept, from, at: Date.now() });
    // One message for all the pages of one comparison, not one each.
    resolvedNow.push({ path, kept });
    clearTimeout(resolvedTimer);
    resolvedTimer = setTimeout(() => {
      const all = resolvedNow.splice(0);
      const title = (p: string) => getState().docs[p]?.title ?? basename(p);
      if (all.length === 1) {
        const [{ path: p, kept: k }] = all;
        toast(
          k === 'here'
            ? `“${title(p)}” was changed here and on the ${from}: the edit here was the latest and is kept; the ${from}’s is in the page’s history.`
            : `“${title(p)}” was changed here and on the ${from}: the ${from}’s edit was the latest and is kept; the one from here is in the page’s history.`,
          'info',
          getState().docs[p] ? { label: 'Open', run: () => navigate({ name: 'doc', path: p }) } : undefined,
          { sticky: true },
        );
      } else
        toast(
          `${all.length} pages were changed here and on the ${from}: the latest edit of each is kept, the other in the page’s history.`,
          'info',
          { label: 'Review', run: () => navigate({ name: 'phone' }) },
          { sticky: true },
        );
    }, 800);
  },
  hadVersion: (path, h) => hadVersionOrMoved(path, h),
  applied: remoteChanged,
  conflict: (path, copy, from) => {
    // One message for all the pages of one comparison, not one each.
    conflicts.push({ path, copy });
    clearTimeout(conflictTimer);
    conflictTimer = setTimeout(() => {
      const all = conflicts.splice(0);
      const review = { label: 'Review', run: () => navigate({ name: 'phone' }) };
      toast(
        all.length === 1
          ? `“${basename(all[0].path)}” was changed here and on the ${from}: both versions are kept (${basename(all[0].copy)}).`
          : `${all.length} pages were changed here and on the ${from}: both versions of each are kept.`,
        'info',
        review,
        { sticky: true },
      );
    }, 800);
  },
  notice: (message, kind = 'info') => toast(message, kind),
});
