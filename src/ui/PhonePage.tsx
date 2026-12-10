import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, CopyCheck, Laptop, RefreshCw, Smartphone, Unlink } from 'lucide-react';
import { navigate, useNotebook, toast } from '../notebook/store';
import { useDocsBesidesSaves } from '../notebook/useDocs';
import { findSyncCopies, keepOneDuplicate, renumberDuplicate, trashSyncCopies, type SyncCopy } from '../notebook/actions';
import { basename } from '../lib/path';
import { formatRelative } from '../lib/dates';
import { PageHead, PhoneBar } from './PageHeader';
import { confirmDialog } from './overlay';
import { cancelPendingPairing, forgetPairing, newPairing, syncSupported, unlinkFromComputer, useSync, type PeerStatus } from '../sync/manager';
import { IOS_KEEP_NOTE, iosBrowserTab } from '../sync/device';
import { QrCode } from '../sync/qr';
import { writeClipboard } from '../lib/clipboard';

/** How a connected device is doing, in a few words. */
export function peerStatus(p: PeerStatus, other: 'phone' | 'computer'): { text: string; tone: 'live' | 'busy' | 'idle' } {
  if (p.link === 'connected') {
    const pr = p.progress;
    if (pr && pr.phase === 'comparing') return { text: 'Comparing notebooks…', tone: 'busy' };
    if (pr && pr.phase === 'copying') return { text: `Syncing: ${pr.done} of ${pr.total}`, tone: 'busy' };
    return { text: p.path === 'direct' ? 'Connected directly' : 'Connected through the relay', tone: 'live' };
  }
  if (p.link === 'offline') return { text: 'No internet connection; trying again', tone: 'idle' };
  if (p.link === 'elsewhere') return { text: 'Connected in another tab of this browser', tone: 'idle' };
  return { text: other === 'computer' ? 'Waiting for the computer' : 'Not connected', tone: 'idle' };
}

function lastSync(p: PeerStatus) {
  if (!p.lastSync) return 'Not synced yet';
  return `${p.link === 'connected' ? 'In sync' : 'Last synced'} ${formatRelative(p.lastSync)}`;
}

function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="btn btn-sm"
      data-url={url}
      onClick={() =>
        void writeClipboard(url).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      {copied ? <Check /> : <Copy />} {copied ? 'Copied' : 'Copy link'}
    </button>
  );
}

/**
 * The copies kept when a page had been changed on both devices, or created with a duplicate ID
 * while offline. Most are only an older version or exact repeat and can go safely to the trash.
 */
export function SyncCopies() {
  // Looked for again when docs are added, renamed, re-ID'd, or saved.
  const docs = useDocsBesidesSaves(true);
  const key = useMemo(
    () =>
      Object.values(docs)
        .map((d) => `${d.path}:${d.id}:${d.mtime}`)
        .sort()
        .join('|'),
    [docs],
  );
  const [found, setFound] = useState<{ older: SyncCopy[]; differ: SyncCopy[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    void findSyncCopies()
      .then((f) => live && setFound(f))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [key, round]);
  if (!found || (!found.older.length && !found.differ.length)) return null;
  const { older, differ } = found;
  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(false);
      setRound((r) => r + 1);
    }
  };
  const tidy = () =>
    void runAction(async () => {
      const n = await trashSyncCopies(older);
      toast(`${n} older ${n === 1 ? 'copy' : 'copies'} moved to the trash.`, 'success');
    }).catch((err) => toast(`The copies could not all be moved: ${(err as Error).message}`, 'error'));

  return (
    <section className="gc-settings-section">
      <h2>Pages kept twice</h2>
      <p className="muted">
        When a page had been changed on both devices before they caught up, or two devices made pages with the same ID, both versions were kept so
        nothing is lost.
      </p>
      {older.length > 0 && (
        <div className="gc-storage-card">
          <CopyCheck />
          <div>
            <strong>
              {older.length} {older.length === 1 ? 'copy is' : 'copies are'} only an older version
            </strong>
            <p className="muted">
              Each is the same as its page, or a version the page had before (it is in the page’s version history): nothing is lost without it. They
              go to the trash, where they can be restored.
            </p>
            <button className="btn btn-sm gc-pair-again" disabled={busy} onClick={tidy}>
              Move {older.length} older {older.length === 1 ? 'copy' : 'copies'} to the trash
            </button>
          </div>
        </div>
      )}
      {differ.length > 0 && (
        <>
          <p>
            {differ.length} {differ.length === 1 ? 'copy has' : 'copies have'} changes of {differ.length === 1 ? 'its' : 'their'} own: compare each
            with its page and keep one (the replaced copy stays in version history and the trash), or give it its own ID.
          </p>
          <ul className="gc-pair-notes">
            {differ.map((c) => (
              <li key={c.copy} className="gc-dup-item">
                <div className="gc-dup-links">
                  <a
                    href={`#/doc/${encodeURIComponent(c.copy)}`}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate({ name: 'doc', path: c.copy });
                    }}
                  >
                    {c.title}
                  </a>
                  <span className="muted gc-dup-paths">
                    {basename(c.copy)} vs{' '}
                    <a
                      href={`#/doc/${encodeURIComponent(c.original)}`}
                      onClick={(e) => {
                        e.preventDefault();
                        navigate({ name: 'doc', path: c.original });
                      }}
                    >
                      {basename(c.original)}
                    </a>
                  </span>
                </div>
                <div className="gc-dup-actions">
                  <button
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async () => {
                        await keepOneDuplicate(c.original, c.copy);
                        toast('Kept original; the duplicate is saved in its version history and trash.', 'success');
                      })
                    }
                  >
                    Keep original
                  </button>
                  <button
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async () => {
                        await keepOneDuplicate(c.copy, c.original);
                        toast('Kept this copy; the original is saved in its version history and trash.', 'success');
                      })
                    }
                  >
                    Keep this copy
                  </button>
                  {c.reason === 'duplicate-id' && c.id && (
                    <button
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          const moved = await renumberDuplicate(c.copy);
                          toast(`Assigned a new ID (${basename(moved)}). Both pages are kept.`, 'success');
                        })
                      }
                    >
                      Give new ID
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** On the computer: the code a phone scans, and the phones already connected. */
function ComputerView({ notebook }: { notebook: string }) {
  const pending = useSync((s) => s.pending);
  const expired = useSync((s) => s.expired);
  const peers = useSync((s) => s.peers);
  const [showCode, setShowCode] = useState(true);
  /** Counts the codes shown, to show a new one. */
  const [round, setRound] = useState(0);
  const [error, setError] = useState('');
  const [justPaired, setJustPaired] = useState<{ id: string; device: string } | null>(null);

  useEffect(() => {
    if (!showCode) return;
    setError('');
    const before = new Set(Object.keys(useSync.getState().peers));
    void newPairing().catch((err) => setError((err as Error).message));
    // When a phone uses the code, show it among the connected phones instead of a new code.
    const off = useSync.subscribe((s) => {
      const added = Object.keys(s.peers).find((id) => !before.has(id));
      if (added && !s.pending) {
        setJustPaired({ id: added, device: s.peers[added].device });
        setShowCode(false);
      }
    });
    return () => {
      off();
      cancelPendingPairing();
    };
  }, [showCode, round]);

  // The phone just connected gave up its first copy (no room left on it): it is forgotten, and its code
  // no longer good, so a new one is shown (it waited on the old one forever: design check of 21 November).
  useEffect(() => {
    if (!showCode && justPaired && !peers[justPaired.id]) {
      setJustPaired(null);
      setShowCode(true);
    }
  }, [peers, showCode, justPaired]);

  const disconnect = async (id: string, p: PeerStatus) => {
    const ok = await confirmDialog({
      title: `Disconnect ${p.device || 'this phone'}?`,
      message: 'It stops syncing with this notebook. Its copy stays on the phone, as a notebook stored in its browser.',
      confirmLabel: 'Disconnect',
      danger: true,
    });
    if (ok) await forgetPairing(id);
  };

  const list = Object.entries(peers);
  return (
    <>
      <section className="gc-settings-section">
        <h2>{showCode ? 'Scan this code with your phone' : 'Phone connected'}</h2>
        {showCode ? (
          <div className="gc-pair">
            <div className="gc-pair-code">
              {pending ? (
                <QrCode text={pending.url} label="QR code to connect a phone to this notebook" />
              ) : (
                <div className="gc-qr gc-qr-empty" aria-hidden="true" />
              )}
              <div className="gc-pair-wait" role="status">
                {error ||
                  (expired && !pending
                    ? 'This code has expired: a code works for 10 minutes.'
                    : pending?.link === 'offline'
                      ? 'No connection to the relay. Check the internet connection.'
                      : pending?.link === 'connected'
                        ? 'A phone is connecting…'
                        : 'Waiting for a phone…')}
              </div>
              {pending && <CopyLink url={pending.url} />}
              {expired && !pending && (
                <button className="btn btn-sm" onClick={() => setRound((r) => r + 1)}>
                  <RefreshCw /> Show a new code
                </button>
              )}
            </div>
            <ol className="gc-pair-steps">
              <li>
                On your phone, open <strong>{location.host}</strong>.
              </li>
              <li>
                Choose <strong>Connect to a computer</strong> and scan this code. (The phone’s camera app works too: it opens the link.)
              </li>
              <li>
                The phone gets a copy of “{notebook}”. From then on, changes go both ways while Assaycraft is open on both, and the phone reconnects
                by itself.
              </li>
            </ol>
          </div>
        ) : (
          <div className="gc-storage-card">
            <Check />
            <div>
              <strong>{justPaired?.device || 'The phone'} is connected to this notebook.</strong>
              <p className="muted">It keeps its own copy. Leave this notebook open here to keep the two in sync.</p>
              <button className="btn btn-sm gc-pair-again" onClick={() => setShowCode(true)}>
                <Smartphone /> Connect another phone
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="gc-settings-section">
        <h2>Connected phones</h2>
        {list.length === 0 ? (
          <p className="muted">No phone yet.</p>
        ) : (
          <ul className="gc-peers">
            {list.map(([id, p]) => {
              const st = peerStatus(p, 'phone');
              return (
                <li key={id} className="gc-peer">
                  <Smartphone className="gc-peer-icon" />
                  <div className="gc-peer-main">
                    <strong>{p.device || 'Phone'}</strong>
                    <span className="gc-peer-status">
                      <span className={`gc-sync-dot is-${st.tone}`} aria-hidden="true" />
                      {st.text} · {lastSync(p)}
                    </span>
                  </div>
                  <button className="btn btn-sm btn-ghost" onClick={() => void disconnect(id, p)}>
                    <Unlink /> Disconnect
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <SyncCopies />
      <HowItWorks />
    </>
  );
}

/** On a phone: which computer this notebook comes from, and how the connection is. */
function PhoneView({ notebook }: { notebook: string }) {
  const p = useSync((s) => s.peers.computer);
  const disconnect = async () => {
    const ok = await confirmDialog({
      title: 'Disconnect from the computer?',
      message: `This copy of “${notebook}” stops syncing. It stays on this device, as a notebook stored in this browser; to sync again, scan a new code from the computer.`,
      confirmLabel: 'Disconnect',
      danger: true,
    });
    if (!ok) return;
    await unlinkFromComputer();
    toast('Disconnected. The notebook stays on this device.', 'success');
  };
  if (!p) return null;
  const st = peerStatus(p, 'computer');
  return (
    <>
      <section className="gc-settings-section">
        <h2>Computer</h2>
        <div className="gc-storage-card">
          <Laptop />
          <div>
            <strong>
              A copy of “{notebook}” from {p.device || 'your computer'}
            </strong>
            <p className="gc-peer-status">
              <span className={`gc-sync-dot is-${st.tone}`} aria-hidden="true" />
              {st.text} · {lastSync(p)}
            </p>
            {st.tone === 'idle' && <p className="muted">Open “{notebook}” in Assaycraft on the computer: the two connect and sync by themselves.</p>}
          </div>
        </div>
        {iosBrowserTab() && <p className="gc-option-note">{IOS_KEEP_NOTE}</p>}
        <div className="gc-row-buttons">
          {st.tone === 'idle' && (
            <button className="btn" onClick={() => window.dispatchEvent(new Event('online'))}>
              <RefreshCw /> Try to connect now
            </button>
          )}
          <button className="btn btn-ghost" onClick={() => void disconnect()}>
            <Unlink /> Disconnect from the computer
          </button>
        </div>
      </section>
      <SyncCopies />
      <HowItWorks />
    </>
  );
}

function HowItWorks() {
  return (
    <section className="gc-settings-section">
      <h2>How it works</h2>
      <ul className="gc-pair-notes">
        <li>Each device keeps the notebook. Nothing is stored online, and the phone works without a connection at the bench.</li>
        <li>Changes sync while Assaycraft is open on both devices, within a second or two. When they reconnect, they catch up.</li>
        <li>
          The devices connect directly when their networks allow it. When they do not (a phone on mobile data, a computer behind a firewall), they go
          through Assaycraft’s relay, end-to-end encrypted with a key only your devices have: the relay cannot read your notebook.
        </li>
        <li>If a page was changed on both devices before they caught up, both versions are kept, the other as a copy “(from …)”.</li>
        <li>Files over 50 MB stay on the device they were added on.</li>
      </ul>
    </section>
  );
}

export function PhonePage() {
  const vault = useNotebook((s) => s.vault);
  const config = useNotebook((s) => s.config);
  const role = useSync((s) => s.role);
  if (!vault) return null;
  const notebook = config.name || vault.name;
  const phone = role === 'phone';
  return (
    <div className="gc-page gc-settings-page">
      <PhoneBar />
      <div className="gc-page-inner gc-settings-inner">
        <PageHead
          title={phone ? 'Computer connection' : 'Connect a phone'}
          lede={
            phone
              ? 'This notebook is kept in sync with the computer it came from.'
              : 'Use this notebook on your phone at the bench. The phone keeps its own copy, and what you write on either device shows up on the other.'
          }
        />
        {!syncSupported() ? (
          <p className="gc-option-note">Connecting devices needs the website (assaycraftlab.com), not the single-file version.</p>
        ) : phone ? (
          <PhoneView notebook={notebook} />
        ) : (
          <ComputerView notebook={notebook} />
        )}
      </div>
    </div>
  );
}
