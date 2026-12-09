import { Extension, type Editor } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { AllSelection, TextSelection } from '@tiptap/pm/state';
import { wrapRangeInList } from '@tiptap/pm/schema-list';
import { canJoin, liftTarget } from '@tiptap/pm/transform';
import { expandBlockSelection } from './blockSelect';

export type ListKind = 'bulletList' | 'orderedList' | 'taskList';

const LIST_NAMES = new Set<string>(['bulletList', 'orderedList', 'taskList']);

function innermostListName($pos: ResolvedPos): ListKind | null {
  for (let d = $pos.depth; d > 0; d--) {
    const name = $pos.node(d).type.name;
    if (LIST_NAMES.has(name)) return name as ListKind;
  }
  return null;
}

/**
 * Toggle bullet, numbered or checklist formatting for the current selection — expanding any active
 * marquee block selection first, and ensuring multi-block or mixed selections (headings, quotes,
 * lists, separated by dividers) convert every selected textblock rather than only the first.
 */
export function toggleListSelection(editor: Editor, listName: ListKind, opts?: { focus?: boolean }): boolean {
  expandBlockSelection(editor.view);

  const runBuiltin = () => {
    const chain = opts?.focus ? editor.chain().focus() : editor.chain();
    if (listName === 'bulletList') return chain.toggleBulletList().run();
    if (listName === 'orderedList') return chain.toggleOrderedList().run();
    return chain.toggleTaskList().run();
  };

  const { state } = editor;
  const { selection, schema } = state;
  const { $from, $to } = selection;
  const range = $from.blockRange($to);
  const listType = schema.nodes[listName];
  const itemType = schema.nodes[listName === 'taskList' ? 'taskItem' : 'listItem'];
  const paragraphType = schema.nodes.paragraph;

  if (!listType || !itemType || !paragraphType || !range || selection.empty || ($from.parent.isTextblock && $from.sameParent($to))) {
    return runBuiltin();
  }

  let insideSingleList = false;
  for (let d = range.depth; d >= 1; d--) {
    if (LIST_NAMES.has($from.node(d).type.name)) {
      insideSingleList = range.depth - d <= 1;
      break;
    }
  }
  if (insideSingleList) return runBuiltin();

  const eligible: {
    from: number;
    to: number;
    inList: ListKind | null;
    empty: boolean;
    topLevelParagraph: boolean;
  }[] = [];
  state.doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (node.isTextblock) {
      if (node.type.name !== 'codeBlock') {
        const $p = state.doc.resolve(pos + 1);
        eligible.push({
          from: pos,
          to: pos + node.nodeSize,
          inList: innermostListName($p),
          empty: node.content.size === 0,
          topLevelParagraph: node.type === paragraphType && $p.depth === 1,
        });
      }
      return false;
    }
    return true;
  });

  if (eligible.length > 1) {
    const last = eligible[eligible.length - 1];
    const prevTop = state.doc.childCount >= 2 ? state.doc.child(state.doc.childCount - 2) : null;
    if (
      last.topLevelParagraph &&
      last.empty &&
      last.to === state.doc.content.size &&
      (selection instanceof AllSelection || (prevTop !== null && prevTop.type !== paragraphType))
    ) {
      eligible.pop();
    }
  }
  if (eligible.length === 0) return false;

  const allAlreadyTarget = eligible.every((b) => b.inList === listName);
  const chain = opts?.focus ? editor.chain().focus() : editor.chain();

  return chain
    .command(({ tr, dispatch }) => {
      if (!dispatch) return true;
      const origFrom = tr.selection.from;
      const origTo = tr.selection.to;

      if (allAlreadyTarget) {
        for (const b of eligible) {
          for (let guard = 0; guard < 16; guard++) {
            const curPos = tr.mapping.map(b.from + 1);
            const $a = tr.doc.resolve(curPos);
            if (innermostListName($a) !== listName) break;
            const $b = tr.doc.resolve(Math.max(curPos, tr.mapping.map(b.to - 1)));
            const nr = $a.blockRange($b);
            if (!nr) break;
            const target = liftTarget(nr);
            if (target == null) break;
            tr.lift(nr, target);
          }
        }
      } else {
        // Phase 1: normalize every selected textblock to a top-level paragraph.
        for (const b of eligible) {
          const curPos = tr.mapping.map(b.from + 1);
          const $p = tr.doc.resolve(curPos);
          let tbDepth = -1;
          for (let d = $p.depth; d >= 1; d--) {
            if ($p.node(d).isTextblock) {
              tbDepth = d;
              break;
            }
          }
          if (tbDepth >= 1 && $p.node(tbDepth).type !== paragraphType) {
            tr.setNodeMarkup($p.before(tbDepth), paragraphType);
          }
          for (let guard = 0; guard < 16; guard++) {
            const pNow = tr.mapping.map(b.from + 1);
            const $a = tr.doc.resolve(pNow);
            const $b = tr.doc.resolve(Math.max(pNow, tr.mapping.map(b.to - 1)));
            const nr = $a.blockRange($b);
            if (!nr || nr.depth === 0) break;
            const target = liftTarget(nr);
            if (target == null) break;
            tr.lift(nr, target);
          }
        }

        // Phase 2: group contiguous selected top-level paragraphs and wrap each segment right-to-left.
        const targetOffsets = new Set<number>();
        for (const b of eligible) {
          const $p = tr.doc.resolve(tr.mapping.map(b.from + 1));
          if ($p.depth >= 1 && $p.node(1).type === paragraphType) {
            targetOffsets.add($p.before(1));
          }
        }

        const segments: { startPos: number; endPos: number }[] = [];
        let curSeg: { startPos: number; endPos: number } | null = null;
        tr.doc.forEach((node, offset) => {
          if (node.type === paragraphType && targetOffsets.has(offset)) {
            const end = offset + node.nodeSize;
            if (curSeg && curSeg.endPos === offset) {
              curSeg.endPos = end;
            } else {
              curSeg = { startPos: offset, endPos: end };
              segments.push(curSeg);
            }
          } else {
            curSeg = null;
          }
        });

        for (let s = segments.length - 1; s >= 0; s--) {
          const seg = segments[s];
          const segRange = tr.doc.resolve(seg.startPos + 1).blockRange(tr.doc.resolve(seg.endPos - 1));
          if (!segRange) continue;
          if (!wrapRangeInList(tr, segRange, listType)) continue;

          const wrapped = tr.doc.nodeAt(seg.startPos);
          if (wrapped?.type === listType) {
            const afterPos = seg.startPos + wrapped.nodeSize;
            if (tr.doc.nodeAt(afterPos)?.type === listType && canJoin(tr.doc, afterPos)) {
              tr.join(afterPos);
            }
          }
          if (seg.startPos > 0 && tr.doc.resolve(seg.startPos).nodeBefore?.type === listType && canJoin(tr.doc, seg.startPos)) {
            tr.join(seg.startPos);
          }
        }
      }

      const nextFrom = Math.min(tr.doc.content.size, Math.max(0, tr.mapping.map(origFrom, 1)));
      const nextTo = Math.min(tr.doc.content.size, Math.max(nextFrom, tr.mapping.map(origTo, -1)));
      tr.setSelection(TextSelection.between(tr.doc.resolve(nextFrom), tr.doc.resolve(nextTo)));
      tr.scrollIntoView();
      return true;
    })
    .run();
}

/** The list item the cursor is in, the innermost one (a bulleted item inside a checklist item, say). */
function listItemType($pos: ResolvedPos): string | null {
  for (let d = $pos.depth; d > 0; d--) {
    const name = $pos.node(d).type.name;
    if (name === 'listItem' || name === 'taskItem') return name;
  }
  return null;
}

/**
 * Tab and Shift+Tab in lists always nest and un-nest the item the cursor is in, whatever kind of
 * list it is. Where it cannot (the first item of a list has nothing to nest under), Tab does nothing
 * rather than moving the focus out of the page.
 */
export const ListIndent = Extension.create({
  name: 'listIndent',
  priority: 200,
  addKeyboardShortcuts() {
    return {
      Tab: () => {
        const type = listItemType(this.editor.state.selection.$from);
        if (!type) return false;
        this.editor.commands.sinkListItem(type);
        return true;
      },
      'Shift-Tab': () => {
        const type = listItemType(this.editor.state.selection.$from);
        if (!type) return false;
        this.editor.commands.liftListItem(type);
        return true;
      },
      'Mod-Shift-8': () => toggleListSelection(this.editor, 'bulletList'),
      'Mod-Shift-7': () => toggleListSelection(this.editor, 'orderedList'),
      'Mod-Shift-9': () => toggleListSelection(this.editor, 'taskList'),
    };
  },
});
