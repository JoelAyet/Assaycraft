import { Snowflake, Sparkles, TestTube } from 'lucide-react';
import { ABOUT } from '../lib/about';
import { navigate, useNotebook } from '../notebook/store';
import { freezerPath } from '../stocks/freezerActions';
import { FreezerDimsIcon, FreezerRackIcon } from '../stocks/VirtualFreezer3D';
import { Dialog, openDialog } from './overlay';
import freezerShowcase from './whats-new-freezer.webp';

export const WHATS_NEW_KEY = 'assaycraft:whatsNewSeen';
export const WHATS_NEW_ID = '1.2';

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

  const openFreezers = () => {
    onClose();
    navigate({ name: 'stocks', path: freezerPath('') });
  };

  return (
    <Dialog
      title={`What’s new in Assaycraft ${ABOUT.version}`}
      icon={<Sparkles className="gc-dialog-icon" />}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="muted gc-footer-hint">v{ABOUT.version} · Shown once</span>
          {vault ? (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Don’t show again
              </button>
              <button type="button" className="btn btn-primary" onClick={openFreezers}>
                <Snowflake /> Open 3D Freezers
              </button>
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
          <p className="muted">
            Navigate your lab’s −80 °C and −20 °C freezers in 3D — just like opening the door at the bench.
          </p>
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
      </div>
    </Dialog>
  );
}
