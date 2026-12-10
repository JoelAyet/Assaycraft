import { lazy, Suspense, useEffect, useState } from 'react';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { dismissToast, getState, navigate, setState, toast, useNotebook, type Accent, type PageFont, type Theme } from './notebook/store';
import { beginOpening, finishOpening, flushAllWrites, hasPendingWrites, isOpenCurrent, openNotebook, rescan } from './notebook/actions';
import { listKnownNotebooks, reopenNotebook } from './fs/registry';
import { Sidebar } from './ui/Sidebar';
import { TabBar } from './ui/TabBar';
const Welcome = lazy(() => import('./ui/Welcome').then((m) => ({ default: m.Welcome })));
import { HomePage } from './ui/HomePage';
const DocPage = lazy(() => import('./ui/DocPage').then((m) => ({ default: m.DocPage })));
const ProtocolsPage = lazy(() => import('./ui/protocols').then((m) => ({ default: m.ProtocolsPage })));
const StocksPage = lazy(() => import('./stocks/StocksPage').then((m) => ({ default: m.StocksPage })));
const PhonePage = lazy(() => import('./ui/PhonePage').then((m) => ({ default: m.PhonePage })));
import { openConnectComputer } from './ui/ConnectComputer';
import { parsePairCode } from './sync/manager';
const CardPeek = lazy(() => import('./ui/CardPeek').then((m) => ({ default: m.CardPeek })));
import { CommandPalette } from './ui/CommandPalette';
import { ContextMenuHost, DialogHost } from './ui/overlay';
import { TourHost } from './ui/Tour';
import { maybeShowWhatsNew } from './ui/WhatsNew';
import { TooltipHost } from './ui/Tooltip';
import { openNewEntryDialog } from './ui/NewEntryDialog';

const FolderPage = lazy(() => import('./ui/FolderPage').then((m) => ({ default: m.FolderPage })));
const BoardPage = lazy(() => import('./ui/BoardPage').then((m) => ({ default: m.BoardPage })));
const CalendarPage = lazy(() => import('./ui/CalendarPage').then((m) => ({ default: m.CalendarPage })));
const TemplatesPage = lazy(() => import('./ui/TemplatesPage').then((m) => ({ default: m.TemplatesPage })));
const NotesPage = lazy(() => import('./ui/NotesPage').then((m) => ({ default: m.NotesPage })));
const LiteraturePage = lazy(() => import('./literature/LiteraturePage').then((m) => ({ default: m.LiteraturePage })));
const TrashPage = lazy(() => import('./ui/TrashPage').then((m) => ({ default: m.TrashPage })));
const SettingsPage = lazy(() => import('./ui/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const SlashMenuHost = lazy(() => import('./editor/slash').then((m) => ({ default: m.SlashMenuHost })));

function useAppearance(theme: Theme, accent: Accent, pageFont: PageFont) {
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const t = theme === 'system' ? (mq.matches ? 'dark' : 'light') : theme;
      document.documentElement.dataset.theme = t;
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'dark' ? '#212121' : '#ffffff');
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [theme]);
  useEffect(() => {
    document.documentElement.dataset.accent = accent;
    document.documentElement.dataset.font = pageFont;
  }, [accent, pageFont]);
}

function Toasts() {
  const toasts = useNotebook((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.kind === 'error' ? <CircleAlert /> : t.kind === 'success' ? <CircleCheck /> : <Info />}
          <span>{t.message}</span>
          {t.action && (
            <button
              className="toast-action"
              onClick={() => {
                t.action!.run();
                dismissToast(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          {(!t.action || t.sticky) && (
            <button className="toast-action" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
              <X />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function Page() {
  const route = useNotebook((s) => s.route);
  const stocksDoc = useNotebook((s) => route.name === 'doc' && s.docs[route.path]?.kind === 'stocks');
  switch (route.name) {
    case 'doc':
      // A stock collection opens as its table.
      return stocksDoc ? <StocksPage path={route.path} /> : <DocPage path={route.path} />;
    case 'folder':
      return <FolderPage path={route.path} />;
    case 'board':
      return <BoardPage path={route.path} />;
    case 'calendar':
      return <CalendarPage />;
    case 'templates':
      return <TemplatesPage />;
    case 'protocols':
      return <ProtocolsPage />;
    case 'notes':
      return <NotesPage />;
    case 'literature':
      return <LiteraturePage />;
    case 'trash':
      return <TrashPage />;
    case 'stocks':
      return <StocksPage path={route.path} id={route.id} />;
    case 'settings':
      return <SettingsPage />;
    case 'phone':
      return <PhonePage />;
    default:
      return <HomePage />;
  }
}

function Shell() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === 'Escape' && getState().navOpen) {
        setState({ navOpen: false });
      } else if (mod && !e.altKey && e.key.toLowerCase() === 'k') {
        const openModals = document.querySelectorAll('.dialog-backdrop');
        if (!getState().paletteOpen ? openModals.length > 0 : openModals[openModals.length - 1]?.classList.contains('gc-palette-backdrop') === false)
          return;
        e.preventDefault();
        setState({ paletteOpen: !getState().paletteOpen });
      } else if (mod && e.altKey && e.key.toLowerCase() === 'n') {
        if (document.querySelector('.dialog-backdrop')) return;
        e.preventDefault();
        openNewEntryDialog({});
      }
    };
    let last = 0;
    const onFocus = () => {
      // Browser (IndexedDB) notebooks cannot be edited by external desktop apps; skip focus rescans there.
      if (getState().vault?.kind === 'browser') return;
      if (Date.now() - last < 5000) return;
      last = Date.now();
      void rescan();
    };
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flushAllWrites();
    };
    const onUnload = (e: BeforeUnloadEvent) => {
      if (hasPendingWrites()) {
        void flushAllWrites();
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, []);
  const route = useNotebook((s) => s.route);
  const navOpen = useNotebook((s) => s.navOpen);
  return (
    <div className={`gc-app ${navOpen ? 'nav-open' : ''}`}>
      <Sidebar />
      {navOpen && <div className="gc-nav-backdrop" onClick={() => setState({ navOpen: false })} aria-hidden="true" />}
      {/* Behind the phone's open menu, the page cannot be reached. */}
      <main className="gc-main" inert={navOpen || undefined}>
        <TabBar />
        <div className="gc-page-slot" key={route.name === 'doc' ? 'doc' : route.name}>
          <Suspense fallback={<div className="gc-page gc-page-loading" />}>
            <Page />
          </Suspense>
        </div>
      </main>
      <Suspense fallback={null}>
        <CardPeek />
        <SlashMenuHost />
      </Suspense>
      <CommandPalette />
    </div>
  );
}

/** Reopen the last notebook automatically when no permission prompt is needed. */
async function autoOpen() {
  let gen = 0;
  try {
    const [last] = await listKnownNotebooks();
    if (!last) {
      try {
        if (localStorage.getItem('assaycraft:tourDone')) maybeShowWhatsNew();
      } catch {
        /* ignore */
      }
      return;
    }
    gen = beginOpening({ id: last.id, name: last.name });
    const vault = await reopenNotebook(last, false);
    if (!vault || !isOpenCurrent(gen)) {
      vault?.close?.();
      return;
    }
    const created = await openNotebook(vault, { gen });
    if (!created) maybeShowWhatsNew();
  } catch (err) {
    console.warn('Auto-open failed', err);
  } finally {
    if (gen) finishOpening(gen);
  }
}

let autoOpened = false;

/**
 * A pairing link (#/pair/<code>), opened by scanning the computer's QR code with the camera app:
 * take the code out of the address (it is a key) and connect to that computer.
 */
function takePairLink(): string | null {
  if (!location.hash.startsWith('#/pair/')) return null;
  const secret = parsePairCode(location.href);
  history.replaceState(null, '', '#/');
  return secret;
}

export function App() {
  const vault = useNotebook((s) => s.vault);
  const theme = useNotebook((s) => s.theme);
  const accent = useNotebook((s) => s.accent);
  const pageFont = useNotebook((s) => s.pageFont);
  // Hold back Welcome briefly while autoOpen() checks/reopens the last notebook so returning users
  // do not flash the Welcome hero + LabCycle animation on every reload.
  const [booting, setBooting] = useState(() => !location.hash.startsWith('#/pair/'));
  useAppearance(theme, accent, pageFont);
  useEffect(() => {
    if (!booting) return;
    const timer = setTimeout(() => setBooting(false), 350);
    return () => clearTimeout(timer);
  }, [booting]);
  useEffect(() => {
    if (autoOpened) {
      setBooting(false);
      return;
    }
    autoOpened = true;
    const secret = takePairLink();
    if (secret) {
      setBooting(false);
      openConnectComputer({ secret });
      return;
    }
    void autoOpen().finally(() => {
      setBooting(false);
      if (!getState().vault && location.hash.length > 2) navigate({ name: 'home' }, { replace: true });
    });
  }, []);
  useEffect(() => {
    const onHash = () => {
      const secret = takePairLink();
      if (secret) openConnectComputer({ secret });
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => {
    const onError = (e: PromiseRejectionEvent) => {
      const msg = (e.reason as Error)?.message;
      if (msg && !/abort/i.test(msg)) toast(msg, 'error');
    };
    window.addEventListener('unhandledrejection', onError);
    return () => window.removeEventListener('unhandledrejection', onError);
  }, []);
  return (
    <>
      {vault ? (
        <Shell />
      ) : booting ? null : (
        <Suspense fallback={null}>
          <Welcome />
        </Suspense>
      )}
      <DialogHost />
      <TourHost />
      <TooltipHost />
      <ContextMenuHost />
      <Toasts />
    </>
  );
}
