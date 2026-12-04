/** Gel & Western-blot result figures (/result): ladder interpolation, Markdown round-trip, assets, and backlinks. */
import { describe, expect, it } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import { parseMarkdown } from '../../src/markdown/parse';
import { resultToMarkdown, serializeMarkdown } from '../../src/markdown/serialize';
import { docSchema } from '../../src/editor/schema';
import { collectVariables, fillVariables, markAssets, relocateAssets } from '../../src/templates/engine';
import { bodyFacts, toPlainText } from '../../src/notebook/text';
import {
  LADDER_PRESETS,
  buildLadderMarks,
  estimateBandSize,
  formatSize,
  laneX,
  nearestLaneIndex,
  newResult,
  normalizeResult,
  resultFromTable,
  resultRefs,
  resultTable,
  type ResultData,
} from '../../src/result/model';

const roundTrip = (md: string) => serializeMarkdown(parseMarkdown(md));
const resultNode = (md: string) => (parseMarkdown(md).toJSON() as JSONContent).content!.find((n) => n.type === 'result')!;

function sampleBlot(): ResultData {
  return normalizeResult({
    title: 'α-GFP expression check',
    kind: 'blot',
    unit: 'kDa',
    laneAngle: 45,
    conditionRows: ['IPTG'],
    lanes: [
      { id: 'l1', name: 'PageRuler', isLadder: true },
      { id: 'l2', name: 'WT', ref: 'GS-0001', conditions: { IPTG: '−' } },
      { id: 'l3', name: 'GFP-Cas9', ref: 'PL-0004', conditions: { IPTG: '+' } },
    ],
    strips: [
      {
        id: 's1',
        src: 'attachments/SL-001/blot-gfp.png',
        label: 'IB: α-GFP',
        invert: true,
        contrast: 20,
        quantify: true,
        ladder: [
          { id: 'm1', size: 250, y: 0.1 },
          { id: 'm2', size: 130, y: 0.3 },
          { id: 'm3', size: 70, y: 0.55 },
          { id: 'm4', size: 35, y: 0.8 },
        ],
        bands: [
          { id: 'b1', x: 0.8333, y: 0.24, label: 'GFP-Cas9', mw: '160 kDa' },
        ],
      },
      {
        id: 's2',
        src: 'attachments/SL-001/blot-gapdh.png',
        label: 'IB: GAPDH',
        ladder: [],
        bands: [
          { id: 'b2', x: 0.5, y: 0.52, label: 'GAPDH', mw: '37 kDa', style: 'inline' },
        ],
      },
    ],
    caption: '10% SDS-PAGE, 20 µg lysate/lane',
  });
}

describe('result figures (/result)', () => {
  it('spaces ladder marks logarithmically and interpolates molecular weight across ticks', () => {
    const preset = LADDER_PRESETS.find((p) => p.id === 'pageruler-plus')!;
    const marks = buildLadderMarks(preset.sizes);
    expect(marks[0].size).toBe(250);
    expect(marks[marks.length - 1].size).toBe(10);
    expect(marks[0].y).toBeCloseTo(0.1, 3);
    expect(marks[marks.length - 1].y).toBeCloseTo(0.88, 3);

    // Exact match on a tick returns that tick's size; midpoint between 100 and 10 on log scale is ~31.6.
    const twoTick = [
      { id: 'a', size: 100, y: 0.2 },
      { id: 'b', size: 10, y: 0.8 },
    ];
    expect(estimateBandSize(twoTick, 0.2)).toBeCloseTo(100, 3);
    expect(estimateBandSize(twoTick, 0.8)).toBeCloseTo(10, 3);
    expect(estimateBandSize(twoTick, 0.5)!).toBeCloseTo(Math.sqrt(1000), 2);
    expect(formatSize(54.2, 'kDa')).toBe('54 kDa');
    expect(formatSize(1486, 'bp')).toBe('1490 bp');
    expect(formatSize(1.52, 'kb')).toBe('1.5 kb');
  });

  it('computes lane horizontal positions and maps band x to nearest lane', () => {
    const d = newResult('gel');
    expect(d.unit).toBe('kb');
    expect(laneX(d.lanes, 0)).toBeCloseTo(0.125, 4);
    expect(laneX(d.lanes, 3)).toBeCloseTo(0.875, 4);
    expect(nearestLaneIndex(d.lanes, 0.86)).toBe(3);
  });

  it('round-trips a multi-strip blot with ladder, bands, conditions, and images through GFM Markdown', () => {
    const blot = sampleBlot();
    const md = resultToMarkdown(blot);
    expect(md).toContain('<!-- gc:result ');
    expect(md).toContain('![IB: α-GFP](attachments/SL-001/blot-gfp.png)');
    expect(md).toContain('![IB: GAPDH](attachments/SL-001/blot-gapdh.png)');
    expect(md).toContain('| Lane | Sample | IPTG | Annotated bands |');
    expect(md).toContain('| 3 | GFP-Cas9 (PL-0004) | + | IB: α-GFP: GFP-Cas9 (160 kDa) |');

    const docMd = `## Expression check\n\n${md}\n\nVerified full-length fusion.\n`;
    expect(roundTrip(docMd)).toBe(docMd);
    expect(resultNode(docMd).attrs!.data).toEqual(blot);
  });

  it('preserves hand-edited lane names in the Markdown summary table without losing stock refs', () => {
    const blot = sampleBlot();
    const rows = resultTable(blot);
    rows[2][1] = 'Wild-type parent (GS-0001)';
    const updated = resultFromTable(rows, blot as unknown as Record<string, unknown>);
    expect(updated.lanes[1].name).toBe('Wild-type parent');
    expect(updated.lanes[1].ref).toBe('GS-0001');
  });

  it('indexes stock backlinks, search summaries, asset relocation, and template {{variables}}', () => {
    const blot = sampleBlot();
    const body = `Clones from yesterday.\n\n${resultToMarkdown(blot)}\n`;
    expect(resultRefs(body)).toEqual(['GS-0001', 'PL-0004']);
    expect(bodyFacts(body).refs).toEqual(['GS-0001', 'PL-0004']);
    expect(toPlainText(body)).toContain('α-GFP expression check, Western blot: WT, GFP-Cas9 — GFP-Cas9 (160 kDa), GAPDH (37 kDa)');

    // Relocate strip images when duplicating an entry or instantiating a template.
    const json = parseMarkdown(body).toJSON() as JSONContent;
    const marked = markAssets(json, 'Projects/Cas9/Entries');
    const { json: moved, copies } = relocateAssets(marked, 'Projects/Cas9/Entries', 'SL-099');
    expect(copies).toEqual([
      { from: 'Projects/Cas9/Entries/attachments/SL-001/blot-gfp.png', to: 'Projects/Cas9/Entries/attachments/SL-099/blot-gfp.png' },
      { from: 'Projects/Cas9/Entries/attachments/SL-001/blot-gapdh.png', to: 'Projects/Cas9/Entries/attachments/SL-099/blot-gapdh.png' },
    ]);
    const movedResult = moved.content!.find((n) => n.type === 'result')!.attrs!.data as ResultData;
    expect(movedResult.strips.map((s) => s.src)).toEqual([
      'attachments/SL-099/blot-gfp.png',
      'attachments/SL-099/blot-gapdh.png',
    ]);

    // Template {{variables}} inside /result blocks.
    const tmpl = normalizeResult({
      ...newResult('blot'),
      title: 'α-{{Target}} blot',
      lanes: [
        { id: 'l1', name: 'Ladder', isLadder: true },
        { id: 'l2', name: '{{Construct}}' },
      ],
    });
    const tmplJson = parseMarkdown(`${resultToMarkdown(tmpl)}\n`).toJSON() as JSONContent;
    expect(collectVariables(tmplJson).map((v) => v.name)).toEqual(['Target', 'Construct']);
    const filled = fillVariables(tmplJson, { target: 'HA', construct: 'pJA-42' });
    const outMd = serializeMarkdown(docSchema().nodeFromJSON(filled));
    expect(outMd).toContain('"title":"α-HA blot"');
    expect(outMd).toContain('| 2 | pJA-42 |');
  });
});
