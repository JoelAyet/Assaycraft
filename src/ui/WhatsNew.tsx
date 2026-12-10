import { useState } from 'react';
import { BarChart3, FilePlus2, Ruler, Snowflake, Sparkles, Target, TestTube } from 'lucide-react';
import { ABOUT } from '../lib/about';
import { navigate, useNotebook } from '../notebook/store';
import { freezerPath } from '../stocks/freezerActions';
import { FreezerDimsIcon, FreezerRackIcon, ResultGelIcon, View3DIcon } from './scienceIcons';
import { openNewEntryDialog } from './NewEntryDialog';
import { Dialog, openDialog } from './overlay';
import freezerShowcase from './whats-new-freezer.webp';
import resultShowcase from './whats-new-result.webp';

export const WHATS_NEW_KEY = 'assaycraft:whatsNewSeen';
export const WHATS_NEW_ID = '1.2.1';

let showing = false;

export function markWhatsNewSeen() {
  try {
    localStorage.setItem(WHATS_NEW_KEY, WHATS_NEW_ID);
  } catch {
    /* storage unavailable */
  }
}

export function hasSeenWhatsNew(): boolean {
  try {
    return localStorage.getItem(WHATS_NEW_KEY) === WHATS_NEW_ID;
  } catch {
    return false;
  }
}

/** Open the What's New dialog manually (from Welcome, Settings → About, or search). */
export function openWhatsNew() {
  if (showing) return;
  showing = true;
  openDialog((close) => (
    <WhatsNewDialog
      onClose={() => {
        showing = false;
        markWhatsNewSeen();
        close();
      }}
    />
  ));
}

/** Show What's New once per release when loading the new version, until dismissed. */
export function maybeShowWhatsNew() {
  if (showing || hasSeenWhatsNew()) return;
  openWhatsNew();
}

function WhatsNewDialog({ onClose }: { onClose: () => void }) {
  const vault = useNotebook((s) => s.vault);
  const [tab, setTab] = useState<'freezers' | 'result'>('freezers');

  const openFreezers = () => {
    onClose();
    navigate({ name: 'stocks', path: freezerPath('') });
  };

  const openNewResultEntry = () => {
    onClose();
    openNewEntryDialog();
  };

  return (
    <Dialog
      title={`What’s new in Assaycraft ${ABOUT.version}`}
      icon={<Sparkles className="gc-dialog-icon" />}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="muted gc-footer-hint">
            v{ABOUT.version} · {tab === 'freezers' ? '1' : '2'} of 2 · Shown once
          </span>
          <button type="button" className="btn" onClick={() => setTab((t) => (t === 'freezers' ? 'result' : 'freezers'))}>
            {tab === 'freezers' ? 'Next: /result →' : '← 3D Freezers'}
          </button>
          {vault ? (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Don’t show again
              </button>
              {tab === 'freezers' ? (
                <button type="button" className="btn btn-primary" onClick={openFreezers}>
                  <Snowflake /> Open 3D Freezers
                </button>
              ) : (
                <button type="button" className="btn btn-primary" onClick={openNewResultEntry}>
                  <FilePlus2 /> New entry
                </button>
              )}
            </>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Got it, don’t show again
            </button>
          )}
        </>
      }
    >
      <div className="gc-whatsnew">
        <div className="gc-whatsnew-tabs" role="tablist" aria-label="New features in this version">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'freezers'}
            className={`gc-whatsnew-tab ${tab === 'freezers' ? 'is-active' : ''}`}
            onClick={() => setTab('freezers')}
          >
            <View3DIcon className="gc-whatsnew-tab-icon" />
            <div>
              <strong>3D Virtual Freezers</strong>
              <span>Stocks → Freezers</span>
            </div>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'result'}
            className={`gc-whatsnew-tab ${tab === 'result' ? 'is-active' : ''}`}
            onClick={() => setTab('result')}
          >
            <ResultGelIcon className="gc-whatsnew-tab-icon" />
            <div>
              <strong>/result Gel &amp; Blot</strong>
              <span>Entries &amp; Protocols</span>
            </div>
          </button>
        </div>

        {tab === 'freezers' ? (
          <>
            <figure className="gc-whatsnew-hero">
              <img
                src={freezerShowcase}
                alt="Interactive 3D Virtual Freezer showing a pulled-out rack and drawer beside an open 3D cryo box with tubes"
                width={1142}
                height={460}
              />
            </figure>

            <div className="gc-whatsnew-head">
              <span className="gc-whatsnew-badge">New in Stocks → Freezers</span>
              <h3>Interactive 3D Virtual Freezers</h3>
              <p className="muted">Navigate your lab’s −80 °C and −20 °C freezers in 3D — just like opening the door at the bench.</p>
            </div>

            <ul className="gc-whatsnew-list">
              <li>
                <FreezerRackIcon className="gc-whatsnew-icon" />
                <div>
                  <strong>Slide out racks &amp; drawers in 3D</strong>
                  <span>Pull out any stainless-steel rack, telescope drawers forward, and see which cryo-box slots are free at a glance.</span>
                </div>
              </li>
              <li>
                <TestTube className="gc-whatsnew-icon" aria-hidden="true" />
                <div>
                  <strong>Flip open cryo boxes &amp; inspect tubes</strong>
                  <span>Open any cryo box to view its upright reference-grid lid card and colored 3D cryotubes across wells A1…I9.</span>
                </div>
              </li>
              <li>
                <FreezerDimsIcon className="gc-whatsnew-icon" />
                <div>
                  <strong>Custom racks, drawers &amp; boxes per drawer</strong>
                  <span>Choose the exact number of racks, shelves / drawers, and boxes per drawer when adding or editing a freezer.</span>
                </div>
              </li>
            </ul>
          </>
        ) : (
          <>
            <figure className="gc-whatsnew-hero is-result">
              <img
                src={resultShowcase}
                alt="Annotated Western blot /result figure with PageRuler kDa ladder, lane conditions, band callouts, and relative lane densitometry"
                width={1142}
                height={724}
              />
            </figure>

            <div className="gc-whatsnew-head">
              <span className="gc-whatsnew-badge">New in Entries → type /result</span>
              <h3>Gel &amp; Western-Blot Result Figures</h3>
              <p className="muted">
                Drop a gel or blot image (including 16-bit scientific TIFFs) and turn it into a publication-ready annotated figure without altering
                your raw file.
              </p>
            </div>

            <ul className="gc-whatsnew-list">
              <li>
                <Ruler className="gc-whatsnew-icon" aria-hidden="true" />
                <div>
                  <strong>MW &amp; DNA ladders with automatic band sizing</strong>
                  <span>
                    Load PageRuler Plus, Precision Plus, NEB 1 kb or 100 bp presets (or custom kDa, kb, bp ticks) and click any band to interpolate
                    its size.
                  </span>
                </div>
              </li>
              <li>
                <Target className="gc-whatsnew-icon" aria-hidden="true" />
                <div>
                  <strong>Band callouts, + / − matrices &amp; multi-strip blots</strong>
                  <span>
                    Label bands in the right margin or on the gel, toggle treatment rows, link lanes to Stocks, and stack loading-control strips
                    below.
                  </span>
                </div>
              </li>
              <li>
                <BarChart3 className="gc-whatsnew-icon" aria-hidden="true" />
                <div>
                  <strong>Non-destructive adjustments, densitometry &amp; 2× PNG export</strong>
                  <span>
                    Invert, tune contrast &amp; exposure, crop membranes non-destructively, quantify relative lane intensity, and download crisp 2×
                    PNG figures.
                  </span>
                </div>
              </li>
            </ul>
          </>
        )}
      </div>
    </Dialog>
  );
}
