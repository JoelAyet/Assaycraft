import { Editor } from '@tiptap/core';
import { AllSelection, TextSelection } from '@tiptap/pm/state';
import React, { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BlockSelect, blockSelectKey, expandBlockSelection, selectBlocks } from '../../src/editor/blockSelect';
import { ListIndent, toggleListSelection } from '../../src/editor/keys';
import { NodeInput, NodeTextarea } from '../../src/editor/NodeInput';
import { schemaExtensions } from '../../src/editor/schema';
import { parseMarkdown } from '../../src/markdown/parse';
import { serializeMarkdown } from '../../src/markdown/serialize';
import { newResult, normalizeResult } from '../../src/result/model';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];

beforeAll(() => {
  if (typeof Range !== 'undefined') {
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    }
  }
  if (!document.elementFromPoint) {
    document.elementFromPoint = () => null;
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function mountEditor(md: string): { editor: Editor; host: HTMLElement } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [...schemaExtensions(), BlockSelect, ListIndent],
    content: parseMarkdown(md).toJSON(),
  });
  cleanups.push(() => {
    editor.destroy();
    host.remove();
  });
  return { editor, host };
}

function collectHighlightedText(editor: Editor): Array<{ text: string; color: string | null }> {
  const out: Array<{ text: string; color: string | null }> = [];
  editor.state.doc.descendants((node) => {
    if (!node.isText || !node.text) return;
    const hl = node.marks.find((m) => m.type.name === 'highlight');
    if (hl) out.push({ text: node.text, color: (hl.attrs.color as string | null) ?? null });
  });
  return out;
}

describe('multi-block list formatting', () => {
  it('bullets, numbers and checklists every selected paragraph and toggles them all back off', () => {
    const { editor } = mountEditor('one\n\ntwo\n\nthree\n');
    const selectFirstToThird = () => {
      const positions: number[] = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.isTextblock && node.content.size > 0) {
          positions.push(pos + 1, pos + node.nodeSize - 1);
          return false;
        }
        return true;
      });
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, positions[0], positions[positions.length - 1])));
    };

    selectFirstToThird();
    expect(toggleListSelection(editor, 'bulletList')).toBe(true);
    expect(serializeMarkdown(editor.state.doc).trim()).toBe('- one\n- two\n- three');

    selectFirstToThird();
    expect(toggleListSelection(editor, 'bulletList')).toBe(true);
    expect(serializeMarkdown(editor.state.doc).trim()).toBe('one\n\ntwo\n\nthree');

    // Also test Ctrl+A (AllSelection) toggling bullets on and back off cleanly with TrailingNode present.
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    expect(toggleListSelection(editor, 'bulletList')).toBe(true);
    expect(serializeMarkdown(editor.state.doc).trim()).toBe('- one\n- two\n- three');

    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    expect(toggleListSelection(editor, 'bulletList')).toBe(true);
    expect(serializeMarkdown(editor.state.doc).trim()).toBe('one\n\ntwo\n\nthree');

    selectFirstToThird();
    expect(toggleListSelection(editor, 'orderedList')).toBe(true);
    expect(serializeMarkdown(editor.state.doc).trim()).toBe('1. one\n2. two\n3. three');

    selectFirstToThird();
    expect(toggleListSelection(editor, 'orderedList')).toBe(true);
    expect(serializeMarkdown(editor.state.doc).trim()).toBe('one\n\ntwo\n\nthree');

    selectFirstToThird();
    expect(toggleListSelection(editor, 'taskList')).toBe(true);
    expect(serializeMarkdown(editor.state.doc).trim()).toBe('- [ ] one\n- [ ] two\n- [ ] three');
  });

  it('expands marquee-selected blocks (blockSelectKey) so all selected blocks become bullets', () => {
    const { editor } = mountEditor('alpha\n\nbeta\n\ngamma\n');
    selectBlocks(editor, { from: 0, to: editor.state.doc.content.size });
    expect(blockSelectKey.getState(editor.state)).not.toBeNull();
    expect(editor.state.selection.empty).toBe(true);

    expect(toggleListSelection(editor, 'bulletList')).toBe(true);
    expect(blockSelectKey.getState(editor.state)).toBeNull();
    expect(serializeMarkdown(editor.state.doc).trim()).toBe('- alpha\n- beta\n- gamma');
  });

  it('bullets every textblock in mixed selections (headings, quotes, existing lists, dividers, AllSelection)', () => {
    // Paragraph + Heading + Blockquote
    {
      const { editor } = mountEditor('First\n\n## Second\n\n> Third\n');
      const { doc } = editor.state;
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, 2, doc.content.size - 3)));
      expect(toggleListSelection(editor, 'bulletList')).toBe(true);
      expect(serializeMarkdown(editor.state.doc).trim()).toBe('- First\n- Second\n- Third');
    }

    // Existing bullet item + plain paragraph
    {
      const { editor } = mountEditor('- First\n\nSecond\n');
      const { doc } = editor.state;
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, 4, doc.content.size - 2)));
      expect(toggleListSelection(editor, 'bulletList')).toBe(true);
      expect(serializeMarkdown(editor.state.doc).trim()).toBe('- First\n- Second');
    }

    // Paragraphs separated by a horizontal divider
    {
      const { editor } = mountEditor('Before\n\n---\n\nAfter\n');
      const { doc } = editor.state;
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, 2, doc.content.size - 2)));
      expect(toggleListSelection(editor, 'bulletList')).toBe(true);
      expect(serializeMarkdown(editor.state.doc).trim()).toBe('- Before\n\n---\n\n- After');
    }

    // AllSelection (Ctrl+A) over mixed paragraph + heading
    {
      const { editor } = mountEditor('First\n\n## Second\n');
      editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
      expect(toggleListSelection(editor, 'bulletList')).toBe(true);
      expect(serializeMarkdown(editor.state.doc).trim()).toBe('- First\n- Second');
    }
  });
});

describe('continuous cross-block text selection & highlighting', () => {
  it('does not hijack drags inside text into block selection', () => {
    const { editor, host } = mountEditor('first block\n\nsecond block\n');
    const paragraphs = host.querySelectorAll('p');
    const first = paragraphs[0];
    const second = paragraphs[1];

    first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true }));
    second.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));

    expect(blockSelectKey.getState(editor.state)).toBeNull();
    expect(editor.view.dom.classList.contains('is-block-dragging')).toBe(false);
  });

  it('highlights across two blocks in a single selection and across expanded block selection', () => {
    const { editor } = mountEditor('alpha beta\n\ngamma delta\n');
    const { doc } = editor.state;
    // Paragraph 1 is at 0..12 ("alpha beta" at 1..11); "beta" starts at 7.
    // Paragraph 2 is at 12..25 ("gamma delta" at 13..24); "gamma" ends at 18.
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, 7, 18)));
    expect(editor.chain().setMark('highlight', { color: 'blue' }).run()).toBe(true);

    expect(collectHighlightedText(editor)).toEqual([
      { text: 'beta', color: 'blue' },
      { text: 'gamma', color: 'blue' },
    ]);

    // Marquee block selection expands so highlight covers every selected block.
    selectBlocks(editor, { from: 0, to: editor.state.doc.content.size });
    expect(expandBlockSelection(editor.view)).toBe(true);
    expect(editor.chain().setMark('highlight', { color: 'pink' }).run()).toBe(true);
    expect(collectHighlightedText(editor)).toEqual([
      { text: 'alpha beta', color: 'pink' },
      { text: 'gamma delta', color: 'pink' },
    ]);
  });
});

describe('caption cursor stability in ReactNodeView inputs', () => {
  function mountMicrotaskControlledInput(initial: string, kind: 'input' | 'textarea' = 'input') {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    let setExternalValue!: (v: string) => void;

    function Harness() {
      const [val, setVal] = useState(initial);
      setExternalValue = setVal;
      const Comp = kind === 'input' ? NodeInput : NodeTextarea;
      return createElement(Comp as React.ElementType, {
        className: 'gc-caption',
        value: val,
        onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
          const next = e.target.value;
          // Match @tiptap/react EditorContent microtask portal flush.
          queueMicrotask(() => setVal(next));
        },
      });
    }

    act(() => {
      root.render(createElement(Harness));
    });

    cleanups.push(() => {
      act(() => {
        root.unmount();
      });
      container.remove();
    });

    return {
      el: container.querySelector(kind)! as HTMLInputElement | HTMLTextAreaElement,
      setExternal: (v: string) => {
        act(() => {
          setExternalValue(v);
        });
      },
    };
  }

  it('keeps caret position when editing the middle of a caption despite microtask portal updates', async () => {
    const { el: input, setExternal } = mountMicrotaskControlledInput('Photo day 3');
    input.focus();
    input.setSelectionRange(5, 5);

    const proto = HTMLInputElement.prototype;
    const valueSetter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;

    await act(async () => {
      valueSetter.call(input, 'Photo from day 3');
      input.setSelectionRange(10, 10);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      // Flush microtasks (simulating TipTap ReactNodeView portal update).
      await Promise.resolve();
    });

    expect(input.value).toBe('Photo from day 3');
    expect(input.selectionStart).toBe(10);
    expect(input.selectionEnd).toBe(10);

    // Subsequent edit with trailing space is preserved cleanly without jumping caret to end.
    await act(async () => {
      valueSetter.call(input, 'Photo 12 from day 3');
      input.setSelectionRange(8, 8);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    expect(input.value).toBe('Photo 12 from day 3');
    expect(input.selectionStart).toBe(8);
    expect(input.selectionEnd).toBe(8);

    // External update (e.g. Undo) syncs cleanly back into the input.
    setExternal('Photo day 3');
    expect(input.value).toBe('Photo day 3');
  });

  it('keeps caret position in NodeTextarea on mid-string edits too', async () => {
    const { el: ta } = mountMicrotaskControlledInput('<div>hello</div>', 'textarea');
    ta.focus();
    ta.setSelectionRange(5, 5);

    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      valueSetter.call(ta, '<div>world hello</div>');
      ta.setSelectionRange(11, 11);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    expect(ta.value).toBe('<div>world hello</div>');
    expect(ta.selectionStart).toBe(11);
    expect(ta.selectionEnd).toBe(11);
  });

  it('preserves trailing spaces while typing captions and band MWs in normalizeResult', () => {
    const base = newResult('blot');
    const withSpace = normalizeResult({
      ...base,
      caption: '10% SDS-PAGE ',
      strips: [
        {
          ...base.strips[0],
          bands: [{ id: 'b1', x: 0.5, y: 0.4, label: 'GFP', mw: '54 ' }],
        },
      ],
    });
    expect(withSpace.caption).toBe('10% SDS-PAGE ');
    expect(withSpace.strips[0].bands[0].mw).toBe('54 ');

    const blankOnly = normalizeResult({ ...base, caption: '   ' });
    expect(blankOnly.caption).toBeUndefined();
  });
});
