import type { ReactNode } from 'react';
import { CircleDashed, Dna, Microscope, Package, Sprout, Target, TestTube } from 'lucide-react';

/** Custom 24×24 icon for /result (gel / Western blot lanes & bands). */
export function ResultGelIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2.5" />
      <path d="M6.5 7.5h2.5M6.5 11.5h2.5M6.5 15.5h2.5" />
      <path d="M11.5 9.5h3M11.5 14.5h3" />
      <path d="M16.5 9.5h2M16.5 16.5h2" />
    </svg>
  );
}

/** 3D cube with orbit arc — distinct from Box (2D cryo box) and Blocks (sub-templates). */
export function View3DIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M12 3.5 17.5 6.7v6.4L12 16.3 6.5 13.1V6.7Z" />
      <path d="M6.5 6.7 12 9.9l5.5-3.2" />
      <path d="M12 9.9v6.4" />
      <path d="M3.8 14.8C2.6 15.6 2 16.6 2 17.7 2 20.1 6.5 22 12 22c4.4 0 8.2-1.2 9.5-2.9" />
      <path d="m19.2 17.2 2.6 1.9-2.9 1.3" />
    </svg>
  );
}

/** Tall 3-drawer freezer rack icon — distinct from 3D view and sub-templates. */
export function FreezerRackIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="5" y="2.5" width="14" height="19" rx="2" />
      <path d="M5 9h14" />
      <path d="M5 15.2h14" />
      <path d="M10 5.8h4" />
      <path d="M10 12.1h4" />
      <path d="M10 18.4h4" />
    </svg>
  );
}

/** 3-slider layout icon for custom racks, drawers & boxes per drawer. */
export function FreezerDimsIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M4 6h10M18 6h2" />
      <circle cx="16" cy="6" r="2" />
      <path d="M4 12h4M12 12h8" />
      <circle cx="10" cy="12" r="2" />
      <path d="M4 18h12" />
      <circle cx="18" cy="18" r="2" />
    </svg>
  );
}

const TYPE_ICONS: Record<string, ReactNode> = {
  primer: <Dna />,
  plasmid: <CircleDashed />,
  glycerol: <TestTube />,
  seed: <Sprout />,
  antibody: <Target />,
  'cell-line': <Microscope />,
  other: <Package />,
};

export const stockIcon = (type?: unknown) => TYPE_ICONS[String(type ?? 'other')] ?? <Package />;
