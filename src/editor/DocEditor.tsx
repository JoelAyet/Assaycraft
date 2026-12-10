import { EditorContent, ReactNodeViewRenderer, useEditor, type Editor } from '@tiptap/react';
import { Placeholder } from '@tiptap/extensions';
import { memo, useEffect, useMemo, useRef } from 'react';
import { schemaExtensions } from './schema';
import { SlashCommands } from './slash';
import { Toolbar } from './Toolbar';
import { DocContext, type DocContextValue } from './context';
import { AttachmentView, ImageView, IncludeView, RawView } from './views';
import { SheetView } from '../sheet/SheetView';
import { BufferView } from '../buffer/BufferView';
import { PlateView } from '../plate/PlateView';
import { ResultView } from '../result/ResultView';
import { FlowView } from '../flow/FlowView';
import { blockCommands, type InsertHandlers } from './commands';
import { insertFiles } from './upload';
import { parseMarkdown } from '../markdown/parse';
import { serializeMarkdown } from '../markdown/serialize';
import { parseDelimited } from '../sheet/tsv';
import { normalizeSheet } from '../sheet/model';
import { dirname, extname, isRelativeFileLink, isWebLink, resolveLink, splitFragment, stem } from '../lib/path';
import { CodeBlockView } from './CodeBlockView';
import { AdoptedPasteFix, adoptPastedFiles, markCopiedFiles, replaceAdoptedUrlsInMarkdown, resolvePastedFiles } from './clipboardFiles';
import { cleanOfficeHtml, pasteAsFiles } from './officePaste';
import { CalendarWeekView } from '../calendar/CalendarWeekView';
import { pickFiles } from '../lib/download';
import { currentPath, readDoc, registerOpenDoc, saveBody, setLoadedBody, takeQuietReload, touchDoc } from '../notebook/actions';
import { getState, navigate, toast, useNotebook } from '../notebook/store';
import type { DocMeta } from '../notebook/model';
import { openCitePicker, openEntryLinkPicker, openSubtemplatePicker } from '../ui/pickers';
import { openProtocolPicker } from '../ui/protocols';
import { openStockPicker, stockLinkTarget } from '../stocks/StockPicker';
import { syncSelection, trackEditorFocus } from './insertion';
import { VariableHighlight } from './variables';
import { ReminderView } from '../reminders/ReminderView';
import { ListIndent } from './keys';
import { BlockSelect } from './blockSelect';
import { DateHeading } from './dateHeading';

const stopAllButDrag = ({ event }: { event: Event }) => !event.type.startsWith('drag') && event.type !== 'drop';

function buildExtensions(placeholder: string, commands: () => ReturnType<typeof blockCommands>, docKey: () => string) {
  return [
    ...schemaExtensions({
      codeBlock: () => ReactNodeViewRenderer(CodeBlockView),
      spreadsheet: () => ReactNodeViewRenderer(SheetView, { stopEvent: stopAllButDrag }),
      buffer: () => ReactNodeViewRenderer(BufferView, { stopEvent: stopAllButDrag }),
      plate: () => ReactNodeViewRenderer(PlateView, { stopEvent: stopAllButDrag }),
      result: () => ReactNodeViewRenderer(ResultView, { stopEvent: stopAllButDrag }),
      flow: () => ReactNodeViewRenderer(FlowView, { stopEvent: stopAllButDrag }),
      attachment: () => ReactNodeViewRenderer(AttachmentView),
      image: () => ReactNodeViewRenderer(ImageView),
      include: () => ReactNodeViewRenderer(IncludeView),
      calendarWeek: () => ReactNodeViewRenderer(CalendarWeekView),
      rawBlock: () => ReactNodeViewRenderer(RawView),
      reminder: () => ReactNodeViewRenderer(ReminderView, { as: 'span' }),
    }),
    Placeholder.configure({
      placeholder: ({ node }) => (node.type.name === 'heading' ? `Heading ${node.attrs.level}` : placeholder),
      includeChildren: false,
    }),
    SlashCommands.configure({ commands }),
    AdoptedPasteFix.configure({ docKey }),
    VariableHighlight,
    ListIndent,
    BlockSelect,
    DateHeading,
  ];
}

/** Follow a link inside the editor: notebook entries open in Assaycraft, URLs in a new tab. */
function openLink(href: string, folder: string) {
  if (isRelativeFileLink(href)) {
    const [file, fragment] = splitFragment(href);
    const target = currentPath(resolveLink(folder, file));
    const docs = getState().docs;
    // A stock: its collection's table, with that stock picked out.
    const stock = /(^|\/)Stocks\/[^/]+\.md$/.test(target) || docs[target]?.kind === 'stocks' ? stockLinkTarget(target, fragment, docs) : null;
    if (stock) return navigate({ name: 'stocks', ...stock });
    if (docs[target]) return navigate({ name: 'doc', path: target });
    if (extname(target) === '.md') {
      // Renamed since the link was made? Docs are saved as "<id> <title>.md", so look the id up.
      const id = stem(target).split(' ')[0];
      const all = Object.values(docs).filter((d) => d.kind !== 'board');
      const byId = id && all.find((d) => d.id === id);
      if (byId) return navigate({ name: 'doc', path: byId.path });
      const targetDir = dirname(target);
      const targetStem = stem(target).toLowerCase();
      const byTitle = all.filter(
        (d) =>
          dirname(d.path) === targetDir &&
          (d.title.toLowerCase() === targetStem || (d.id && stem(d.path).toLowerCase() === `${d.id.toLowerCase()} ${targetStem}`)),
      );
      if (byTitle.length === 1) return navigate({ name: 'doc', path: byTitle[0].path });
      return toast('That page could not be found (it may have been deleted).', 'error');
    }
    return;
  }
  if (isWebLink(href)) window.open(href, '_blank', 'noopener,noreferrer');
}

/**
 * A click below the end of the page writes on its last line, a new one if the page ends with a
 * table, a picture or a line with text, as in Notion. It did nothing before (audit of 21 November).
 */
function writeAtEnd(editor: Editor, e: React.MouseEvent) {
  if (e.button !== 0 || !editor.isEditable) return;
  e.preventDefault();
  const { doc } = editor.state;
  const last = doc.lastChild;
  if (last && last.type.name === 'paragraph' && last.content.size === 0) {
    editor.chain().focus('end').scrollIntoView().run();
    return;
  }
  editor.chain().insertContentAt(doc.content.size, { type: 'paragraph' }).focus('end').scrollIntoView().run();
}

/** What the text of a page is called, for screen readers. */
function contentLabel(kind: DocMeta['kind']): string {
  switch (kind) {
    case 'protocol':
      return 'Protocol content';
    case 'note':
      return 'Note';
    case 'card':
      return 'Task notes';
    case 'reference':
      return 'Reading notes';
    case 'template':
    case 'subtemplate':
      return 'Template content';
    default:
      return 'Entry content';
  }
}

export interface DocEditorProps {
  path: string;
  meta: DocMeta;
  initialBody: string;
  readOnly: boolean;
  placeholder?: string;
  compact?: boolean;
  onEditor?: (editor: Editor | null) => void;
}

/**
 * The editor is drawn again only when what it uses changes: not each time the page's metadata does,
 * which is at every save while typing.
 */
export const DocEditor = memo(
  DocEditorInner,
  (a, b) =>
    a.path === b.path &&
    a.meta.id === b.meta.id &&
    a.meta.kind === b.meta.kind &&
    a.initialBody === b.initialBody &&
    a.readOnly === b.readOnly &&
    a.placeholder === b.placeholder &&
    a.compact === b.compact &&
    a.onEditor === b.onEditor,
);

function DocEditorInner({ path, meta, initialBody, readOnly, placeholder, compact, onEditor }: DocEditorProps) {
  const vault = useNotebook((s) => s.vault)!;
  const pathRef = useRef(path);
  pathRef.current = path;
  const folder = dirname(path);
  const ctx = useMemo<DocContextValue>(
    () => ({ vault, path, folder, docId: meta.id || stem(path), kind: meta.kind, readOnly }),
    [vault, path, folder, meta.id, meta.kind, readOnly],
  );
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const editorRef = useRef<Editor | null>(null);
  const inTemplate = meta.kind === 'template' || meta.kind === 'subtemplate';

  const handlers = useMemo<InsertHandlers>(
    () => ({
      attachFiles: (accept) => {
        void pickFiles({ accept }).then((files) => {
          const ed = editorRef.current;
          if (ed && files.length) void insertFiles(ed, files, ctxRef.current);
        });
      },
      insertSubtemplate: () => editorRef.current && openSubtemplatePicker(editorRef.current, ctxRef.current),
      insertProtocol: () => editorRef.current && openProtocolPicker(editorRef.current, ctxRef.current),
      linkEntry: () => editorRef.current && openEntryLinkPicker(editorRef.current, ctxRef.current),
      linkStock: () => editorRef.current && openStockPicker(editorRef.current, ctxRef.current),
      cite: () => editorRef.current && openCitePicker(editorRef.current, ctxRef.current),
    }),
    [],
  );

  const extensions = useMemo(
    () =>
      buildExtensions(
        placeholder ??
          (inTemplate
            ? "Write the template. Use {{Variable}} for values to fill in, '/' for blocks…"
            : meta.kind === 'protocol'
              ? "Write the protocol: purpose, materials, numbered steps… Type '/' for tables and files."
              : meta.kind === 'reference'
                ? 'Your reading notes: key findings, methods worth trying, figures to remember…'
                : "Write, or type '/' for tables, files, sequences, protocols…"),
        () => blockCommands(handlers, { inTemplate }),
        () => `${ctxRef.current.vault.id}:${ctxRef.current.path}`,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const initialContent = useMemo(() => parseMarkdown(initialBody).toJSON(), [initialBody]);

  const editor = useEditor({
    extensions,
    content: initialContent,
    editable: !readOnly,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: {
      // Named, so screen readers say what the text is (audit of 21 November).
      attributes: {
        class: `gc-prose ${compact ? 'is-compact' : ''}`,
        spellcheck: 'true',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': contentLabel(meta.kind),
      },
      // Files in copied blocks follow them into another entry (see clipboardFiles).
      transformCopied: (slice) => markCopiedFiles(slice, ctxRef.current),
      transformPastedHTML: (html) => cleanOfficeHtml(html),
      transformPasted: (slice, view) => {
        const ctx = ctxRef.current;
        const { slice: out, copies } = resolvePastedFiles(slice, ctx);
        if (copies.length && view.editable)
          setTimeout(
            () =>
              void adoptPastedFiles(view, ctx, copies, async (moved) => {
                if (!getState().vault) return;
                const cur = currentPath(ctx.path);
                const { body } = await readDoc(cur);
                const next = replaceAdoptedUrlsInMarkdown(body, moved);
                if (next !== body) await saveBody(cur, next);
              }).then((lost) => {
                if (lost)
                  toast(
                    lost === 1
                      ? 'A file pasted from another notebook could not be copied here. Attach it again.'
                      : `${lost} files pasted from another notebook could not be copied here. Attach them again.`,
                    'error',
                  );
              }),
          );
        return out;
      },
      handleDrop: (view, event, _slice, moved) => {
        if (moved || !view.editable) return false;
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (!files.length || !editorRef.current) return false;
        event.preventDefault();
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        void insertFiles(editorRef.current, files, ctxRef.current, pos);
        return true;
      },
      handlePaste: (view, event) => {
        // A paste just after a click goes where the click put the cursor, even if the browser has
        // not yet told the editor (it does so a moment later): read it now (audit of 9 November).
        syncSelection(view);
        const cd = event.clipboardData;
        if (!cd || !view.editable || !editorRef.current) return false;
        const html = cd.getData('text/html');
        const text = cd.getData('text/plain');
        const files = Array.from(cd.files ?? []);
        if (pasteAsFiles(files.length, html, text)) {
          event.preventDefault();
          void insertFiles(editorRef.current, files, ctxRef.current);
          return true;
        }
        if (!html && text.includes('\t') && text.trim().includes('\n')) {
          const rows = parseDelimited(text);
          if (rows.length > 1 && rows[0].length > 1) {
            editorRef.current
              .chain()
              .focus()
              .insertContent({ type: 'spreadsheet', attrs: { data: normalizeSheet({ rows }) } })
              .run();
            return true;
          }
        }
        return false;
      },
      handleClick: (view, _pos, event) => {
        const a = (event.target as HTMLElement).closest('a');
        if (!a || !view.dom.contains(a) || a.closest('[data-node-view-wrapper]')) return false;
        const href = a.getAttribute('href');
        if (!href) return false;
        // Links to a stock or a paper open with a plain click (other links need Ctrl/⌘ while editing, so the text can be edited).
        const stock = isRelativeFileLink(href) && /(^|\/)(Stocks|Literature)\//.test(href);
        if (!view.editable || event.metaKey || event.ctrlKey || stock) {
          event.preventDefault();
          openLink(href, ctxRef.current.folder);
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ transaction }) => {
      if (transaction.docChanged) touchDoc(pathRef.current);
    },
  });
  editorRef.current = editor;

  // The normalized form of what was loaded: saving skips the write while nothing differs from it,
  // so opening a file never rewrites it.
  const loadedBody = useMemo(() => serializeMarkdown(parseMarkdown(initialBody)), [initialBody]);

  useEffect(() => {
    onEditor?.(editor);
    const untrack = editor ? trackEditorFocus(editor) : undefined;
    return () => {
      untrack?.();
      onEditor?.(null);
    };
  }, [editor, onEditor]);

  useEffect(() => {
    if (editor && editor.isEditable === readOnly) editor.setEditable(!readOnly);
  }, [editor, readOnly]);

  const bodyRegisteredRef = useRef(false);
  useEffect(() => {
    if (!editor) return;
    const initial = bodyRegisteredRef.current ? undefined : loadedBody;
    bodyRegisteredRef.current = true;
    return registerOpenDoc(
      path,
      () => serializeMarkdown(editor.state.doc),
      () => {
        const cur = currentPath(pathRef.current);
        void readDoc(cur).then(({ body }) => {
          if (editor.isDestroyed) return;
          editor.commands.setContent(parseMarkdown(body).toJSON(), { emitUpdate: false });
          setLoadedBody(cur, serializeMarkdown(editor.state.doc));
          if (!takeQuietReload(cur)) toast('Reloaded changes made outside Assaycraft');
        });
      },
      initial,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, path]);

  // Save immediately when leaving the doc, so no edit waits on a timer after the editor is gone.
  useEffect(
    () => () => {
      const ed = editorRef.current;
      if (ed && !ed.isDestroyed) void saveBody(pathRef.current, serializeMarkdown(ed.state.doc));
    },
    [],
  );

  if (!editor) return null;
  return (
    <DocContext.Provider value={ctx}>
      {!readOnly && (
        <div className={`gc-toolbar-wrap ${compact ? 'is-compact' : ''}`}>
          <Toolbar editor={editor} handlers={handlers} inTemplate={inTemplate} />
        </div>
      )}
      <EditorContent editor={editor} className="gc-editor" />
      {!readOnly && <div className={`gc-editor-tail ${compact ? 'is-compact' : ''}`} aria-hidden="true" onMouseDown={(e) => writeAtEnd(editor, e)} />}
    </DocContext.Provider>
  );
}
