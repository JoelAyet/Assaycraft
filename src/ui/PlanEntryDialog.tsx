import { useEffect, useMemo, useState } from 'react';
import { CalendarPlus, Play } from 'lucide-react';
import { Dialog, openDialog } from './overlay';
import { VariableFields } from './pickers';
import { LAST_FOLDER_KEY, folderLabel } from './NewEntryDialog';
import { getState, navigate, toast, useNotebook } from '../notebook/store';
import { createEntry, currentPath, fillPlannedTemplate, findEntryTemplate, readDoc, startEntry, templateVariables } from '../notebook/actions';
import { LAYOUT, type DocMeta } from '../notebook/model';
import { parseMarkdown } from '../markdown/parse';
import { collectVariables, fillText, type TemplateVariable } from '../templates/engine';
import { localDate } from '../lib/dates';

export interface PlanInitial {
  date?: string;
  end?: string;
  time?: string;
  endTime?: string;
  folder?: string;
  title?: string;
  templatePath?: string | null;
  open?: boolean;
  onCreated?: (path: string) => void;
}

function lastFolder(): string | null {
  try {
    return localStorage.getItem(LAST_FOLDER_KEY);
  } catch {
    return null;
  }
}

function PlanEntryDialog({ close, initial }: { close: () => void; initial: PlanInitial }) {
  const docs = useNotebook((s) => s.docs);
  const folders = useNotebook((s) => s.folders);
  const templates = useMemo(
    () =>
      Object.values(docs)
        .filter((d) => d.kind === 'template')
        .sort((a, b) => a.title.localeCompare(b.title)),
    [docs],
  );
  const allFolders = [LAYOUT.projects, ...folders];
  const defaultFolder = initial.folder ?? (lastFolder() && allFolders.includes(lastFolder()!) ? lastFolder()! : (folders[0] ?? LAYOUT.projects));
  const [title, setTitle] = useState(initial.title ?? '');
  const [date, setDate] = useState(initial.date ?? localDate());
  const [end, setEnd] = useState(initial.end ?? '');
  const [time, setTime] = useState(initial.time ?? '');
  const [endTime, setEndTime] = useState(initial.endTime ?? '');
  const [folder, setFolder] = useState(defaultFolder);
  const [tpl, setTpl] = useState<string>(initial.templatePath ?? '');
  const [notes, setNotes] = useState('');
  const [hasVars, setHasVars] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setHasVars(false);
    if (!tpl) return;
    void templateVariables(tpl)
      .then(({ variables }) => {
        if (!cancelled) setHasVars(variables.length > 0);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tpl]);

  const template = tpl ? docs[tpl] : undefined;

  const submit = async (openAfter: boolean) => {
    setBusy(true);
    try {
      try {
        localStorage.setItem(LAST_FOLDER_KEY, folder);
      } catch {
        /* ignore */
      }
      const chosenTitle = title.trim() || template?.title || 'Planned experiment';
      const path = await createEntry({
        folder,
        title: chosenTitle,
        templatePath: tpl || undefined,
        deferTemplate: !!tpl && hasVars,
        body: notes,
        date: date || localDate(),
        end: end && end >= (date || localDate()) ? end : undefined,
        time: time || undefined,
        endTime: time && endTime ? endTime : undefined,
        status: 'planned',
        open: openAfter,
      });
      initial.onCreated?.(path);
      close();
      if (!openAfter) {
        toast(`Planned “${chosenTitle}” for ${date || localDate()}`, 'success', {
          label: 'Open',
          run: () => navigate({ name: 'doc', path }),
        });
      }
    } catch (err) {
      toast((err as Error).message, 'error');
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Plan experiment"
      icon={<CalendarPlus className="gc-dialog-icon" />}
      onClose={close}
      footer={
        <>
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void submit(true)}>
            Plan & open
          </button>
          <button type="submit" form="plan-entry-form" className="btn btn-primary" disabled={busy}>
            <CalendarPlus /> {busy ? 'Planning…' : 'Plan experiment'}
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: '0 0 12px', fontSize: '13.5px' }}>
        Schedule an experiment ahead without allocating an ID until you click Start.
      </p>
      <form
        id="plan-entry-form"
        className="gc-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(!!initial.open);
        }}
      >
        <div className="field">
          <label htmlFor="plan-title">Experiment title</label>
          <input
            id="plan-title"
            className="input"
            autoFocus
            value={title}
            placeholder={template?.title ?? 'e.g. Western blot — anti-GFP time course'}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="gc-form-row">
          <div className="field">
            <label htmlFor="plan-date">Planned date</label>
            <input id="plan-date" type="date" className="input" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="plan-end">End date (optional)</label>
            <input id="plan-end" type="date" className="input" min={date} value={end} onChange={(e) => setEnd(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="plan-time">Time (optional)</label>
            <input id="plan-time" type="time" className="input" value={time} step={300} onChange={(e) => setTime(e.target.value)} />
          </div>
          {time && (
            <div className="field">
              <label htmlFor="plan-end-time">End time</label>
              <input id="plan-end-time" type="time" className="input" value={endTime} step={300} onChange={(e) => setEndTime(e.target.value)} />
            </div>
          )}
        </div>
        <div className="gc-form-row">
          <div className="field">
            <label htmlFor="plan-folder">Project / folder</label>
            <select id="plan-folder" className="select" value={folder} onChange={(e) => setFolder(e.target.value)}>
              {allFolders.map((f) => (
                <option key={f} value={f}>
                  {folderLabel(f)}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="plan-template">Template (optional)</label>
            <select id="plan-template" className="select" value={tpl} onChange={(e) => setTpl(e.target.value)}>
              <option value="">Blank plan</option>
              {templates.map((t) => (
                <option key={t.path} value={t.path}>
                  {t.title}
                </option>
              ))}
            </select>
          </div>
        </div>
        {tpl && hasVars && (
          <p className="field-hint">Template variables will be filled when you start this experiment (your planning notes below stay intact).</p>
        )}
        <div className="field">
          <label htmlFor="plan-notes">Planning notes (optional)</label>
          <textarea
            id="plan-notes"
            className="textarea"
            rows={3}
            value={notes}
            placeholder="Samples to prep, reagents to check, goals…"
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
      </form>
    </Dialog>
  );
}

interface StartPromptProps {
  mode: 'start' | 'fill';
  meta: DocMeta;
  variables: TemplateVariable[];
  titlePattern: string;
  status?: string;
  open?: boolean;
  close: (result: string | null) => void;
}

function StartVariablesDialog({ mode, meta, variables, titlePattern, status, open, close }: StartPromptProps) {
  const [title, setTitle] = useState(meta.title);
  const [titleTouched, setTitleTouched] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const suggested = useMemo(() => {
    if (!titlePattern || titlePattern === '{{title}}') return '';
    const filled = fillText(titlePattern, values);
    return filled.includes('{{') ? '' : filled;
  }, [titlePattern, values]);

  const defaultGeneric = /^Planned experiment|^Untitled experiment/i.test(meta.title) || (meta.template && meta.title === meta.template);
  const shownTitle = titleTouched ? title : suggested && defaultGeneric ? suggested : title;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const nextTitle = shownTitle.trim() || meta.title;
      const finalPath =
        mode === 'start'
          ? await startEntry(meta.path, { status, values, title: nextTitle, open })
          : await fillPlannedTemplate(meta.path, { values, title: nextTitle });
      if (mode === 'start') {
        const started = getState().docs[finalPath];
        toast(`Started ${started?.id || 'experiment'}: ${started?.title ?? nextTitle}`, 'success');
      } else {
        toast('Template filled in. This experiment stays unnumbered until you click Start.', 'success');
      }
      close(finalPath);
    } catch (err) {
      toast((err as Error).message, 'error');
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={mode === 'start' ? 'Start experiment' : 'Fill template variables'}
      icon={<Play className="gc-dialog-icon" />}
      onClose={() => close(null)}
      footer={
        <>
          <button type="button" className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button type="submit" form="start-plan-form" className="btn btn-primary" disabled={busy}>
            <Play /> {busy ? (mode === 'start' ? 'Starting…' : 'Filling…') : mode === 'start' ? 'Start experiment' : 'Fill template'}
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: '0 0 12px', fontSize: '13.5px' }}>
        {mode === 'start'
          ? `Assign an experiment ID to “${meta.title}” and prepare its sections.`
          : `Fill in “${meta.template ?? 'Template'}” without starting or numbering this experiment yet.`}
      </p>
      <form id="start-plan-form" className="gc-form" onSubmit={(e) => void submit(e)}>
        <div className="field">
          <label htmlFor="sp-title">Title</label>
          <input
            id="sp-title"
            className="input"
            value={shownTitle}
            onChange={(e) => {
              setTitle(e.target.value);
              setTitleTouched(true);
            }}
          />
        </div>
        <VariableFields variables={variables} values={values} onChange={setValues} />
      </form>
    </Dialog>
  );
}

/** Collect any custom variables needed before starting/filling a planned entry (excluding built-ins like {{id}}). */
async function pendingCustomVariables(meta: DocMeta): Promise<{ variables: TemplateVariable[]; titlePattern: string }> {
  const tpl = meta.extra?.deferredTemplate ? findEntryTemplate(meta) : undefined;
  if (tpl) {
    const info = await templateVariables(tpl.path);
    return { variables: info.variables, titlePattern: info.titlePattern };
  }
  try {
    const { body } = await readDoc(meta.path);
    const json = parseMarkdown(body).toJSON();
    return { variables: collectVariables(json), titlePattern: '' };
  } catch {
    return { variables: [], titlePattern: '' };
  }
}

export function openPlanDialog(initial: PlanInitial = {}) {
  openDialog((close) => <PlanEntryDialog close={close} initial={initial} />);
}

/**
 * 1-click Start for a planned experiment: runs immediately if no custom template variables need
 * prompting, or opens the lightweight variable dialog first.
 */
export async function startPlannedExperiment(stalePath: string, opts: { status?: string; open?: boolean } = {}): Promise<string | null> {
  const path = currentPath(stalePath);
  const meta = getState().docs[path];
  if (!meta || meta.kind !== 'entry') return null;
  const { variables, titlePattern } = await pendingCustomVariables(meta);
  if (variables.length > 0) {
    return new Promise<string | null>((resolve) => {
      openDialog((close) => (
        <StartVariablesDialog
          mode="start"
          meta={meta}
          variables={variables}
          titlePattern={titlePattern}
          status={opts.status}
          open={opts.open}
          close={(res) => {
            close();
            resolve(res);
          }}
        />
      ));
    });
  }
  const finalPath = await startEntry(path, opts);
  const started = getState().docs[finalPath];
  toast(`Started ${started?.id || 'experiment'}: ${started?.title ?? meta.title}`, 'success');
  return finalPath;
}

/** Prepare a planned entry's deferred template early while keeping it unnumbered and `planned`. */
export async function prepPlannedTemplate(stalePath: string): Promise<string | null> {
  const path = currentPath(stalePath);
  const meta = getState().docs[path];
  if (!meta || meta.kind !== 'entry') return null;
  const { variables, titlePattern } = await pendingCustomVariables(meta);
  if (variables.length > 0) {
    return new Promise<string | null>((resolve) => {
      openDialog((close) => (
        <StartVariablesDialog
          mode="fill"
          meta={meta}
          variables={variables}
          titlePattern={titlePattern}
          close={(res) => {
            close();
            resolve(res);
          }}
        />
      ));
    });
  }
  const finalPath = await fillPlannedTemplate(path);
  toast('Template filled in. This experiment stays unnumbered until you click Start.', 'success');
  return finalPath;
}
