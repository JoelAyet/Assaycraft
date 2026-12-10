import { useMemo, type CSSProperties } from 'react';
import {
  ArrowRight,
  BookOpen,
  CalendarDays,
  CalendarPlus,
  CheckSquare,
  FilePlus2,
  FileUp,
  FlaskConical,
  LayoutTemplate,
  ListTodo,
  Play,
  Plus,
  Blocks,
} from 'lucide-react';
import { PhoneBar } from './PageHeader';
import { Logo } from './Sidebar';
import { ActivityGraph } from './ActivityGraph';
import { ABOUT } from '../lib/about';
import { navigate, openPeek, useNotebook } from '../notebook/store';
import { boardCards, docSpan, isExample, isPlannedEntry, isTask, LAYOUT, unnumberedEntryLabel, type DocMeta } from '../notebook/model';
import { createCard } from '../notebook/actions';
import { excerpt, previewText } from '../notebook/text';
import { openNewEntryDialog } from './NewEntryDialog';
import { openPlanDialog, startPlannedExperiment } from './PlanEntryDialog';
import { openNewProtocolDialog, pickAndImportPdfs } from './protocols';
import { StatusPill, statusOf } from './status';
import { dirname, join } from '../lib/path';
import { formatRelative, formatTime, localDate, longDate, LOCALE } from '../lib/dates';

function greeting(name: string) {
  const h = new Date().getHours();
  const part = h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  return name ? `${part}, ${name.split(' ')[0]}` : part;
}

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

export function HomePage() {
  const docs = useNotebook((s) => s.docs);
  const config = useNotebook((s) => s.config);
  const all = useMemo(() => Object.values(docs), [docs]);
  const entries = useMemo(() => all.filter((d) => d.kind === 'entry'), [all]);
  const templates = useMemo(() => all.filter((d) => d.kind === 'template').sort((a, b) => a.title.localeCompare(b.title)), [all]);
  const subtemplates = all.filter((d) => d.kind === 'subtemplate').length;
  // Home's tasks come from task boards; boards that track things (constructs, samples…) stay on their own pages.
  const boards = all.filter((d) => d.kind === 'board' && boardCards(d) === 'tasks');
  const protocols = useMemo(() => all.filter((d) => d.kind === 'protocol'), [all]);
  const protocolUse = useMemo(() => {
    const counts = new Map<string, number>();
    const idsByPath = new Map<string, string>();
    for (const p of protocols) if (p.id) idsByPath.set(p.path, p.id);
    for (const d of all) {
      if (d.kind === 'board') continue;
      const seen = new Set<string>();
      for (const id of [...(d.protocols ?? []), ...(d.links ?? []), ...(d.refs ?? [])]) {
        if (!id || seen.has(id) || idsByPath.get(d.path) === id) continue;
        seen.add(id);
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    return new Map(protocols.map((p) => [p.path, p.id ? (counts.get(p.id) ?? 0) : 0]));
  }, [protocols, all]);
  const topProtocols = [...protocols]
    .sort((a, b) => (protocolUse.get(b.path) ?? 0) - (protocolUse.get(a.path) ?? 0) || (b.modified ?? '').localeCompare(a.modified ?? ''))
    .slice(0, 6);
  // The seeded examples are not plans: Home's tasks and next 7 days are yours alone.
  const cards = all.filter((d) => isTask(d, docs) && !isExample(d));
  const today = localDate();
  const wk = new Date();
  wk.setDate(wk.getDate() + 6);
  const weekEnd = localDate(wk);

  const isDoneCard = (c: DocMeta) => {
    const cols = docs[join(dirname(c.path), LAYOUT.boardFile)]?.columns ?? [];
    return !!cols.length && cols[cols.length - 1].id === c.status;
  };
  const openCards = cards.filter((c) => !isDoneCard(c));
  const overdue = openCards.filter((c) => c.due && c.due < today);

  const plannedEntries = entries.filter((d) => isPlannedEntry(d) && !isExample(d) && docSpan(d));
  const overduePlans = plannedEntries
    .filter((d) => docSpan(d)!.end < today)
    .sort((a, b) => docSpan(a)!.start.localeCompare(docSpan(b)!.start) || a.title.localeCompare(b.title));
  const readyPlanCount = plannedEntries.filter((d) => docSpan(d)!.start <= today).length;

  const recent = [...entries].sort((a, b) => (b.modified ?? '').localeCompare(a.modified ?? '')).slice(0, 4);
  const { tplByKey, subById } = useMemo(() => {
    const tplByKey = new Map<string, DocMeta>();
    const subById = new Map<string, DocMeta>();
    for (const t of all) {
      if (t.kind === 'template') {
        tplByKey.set(t.title, t);
        if (t.id) tplByKey.set(t.id, t);
      } else if (t.kind === 'subtemplate' && t.id) {
        subById.set(t.id, t);
      }
    }
    return { tplByKey, subById };
  }, [all]);
  // An entry's preview in its own words: what it repeats of its template is left out.
  // (Its template's sub-templates count too: their blocks were copied into the entry.)
  const own = (d: DocMeta) => {
    const tpl = d.template ? tplByKey.get(d.template) : undefined;
    if (!tpl) return previewText(d.preview);
    const boiler = [...(tpl.preview ?? [])];
    const seen = new Set<string>();
    const add = (ids: readonly string[] | undefined) => {
      for (const id of ids ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        const sub = subById.get(id);
        boiler.push(...(sub?.preview ?? []));
        add(sub?.includes);
      }
    };
    add(tpl.includes);
    return previewText(d.preview, boiler);
  };
  const upcoming = all
    .filter((d) => (d.kind === 'entry' || (isTask(d, docs) && !isDoneCard(d))) && !isExample(d) && docSpan(d))
    .map((d) => ({ d, span: docSpan(d)! }))
    .filter(({ span }) => span.end >= today && span.start <= weekEnd)
    .sort((a, b) => a.span.start.localeCompare(b.span.start) || (a.d.time ?? '').localeCompare(b.d.time ?? ''))
    .slice(0, 8);

  // No counts: only what needs doing. Overdue tasks and due/overdue planned experiments are named here.
  const ledeParts: string[] = [];
  if (readyPlanCount) ledeParts.push(`${plural(readyPlanCount, 'planned experiment')} ready to start`);
  if (overdue.length) ledeParts.push(`${plural(overdue.length, 'task')} overdue`);
  const lede = !entries.length
    ? 'A fresh notebook. Start with an entry, or set up the protocols and templates you use most.'
    : ledeParts.length
      ? `${ledeParts.join(' · ')}.`
      : null;

  return (
    <div className="gc-page gc-home">
      <PhoneBar>
        <button className="icon-btn" aria-label="New entry" title="New entry" onClick={() => openNewEntryDialog({})}>
          <Plus />
        </button>
      </PhoneBar>
      <div className="gc-page-inner gc-home-inner">
        <header className="gc-home-hero">
          <div>
            <h1 className="gc-page-title">{greeting(config.author)}</h1>
            <p className="gc-home-date">{longDate()}</p>
            {lede && <p className="gc-lede">{lede}</p>}
          </div>
          <div className="gc-home-actions">
            <button className="btn" onClick={() => openPlanDialog({})}>
              <CalendarPlus /> Plan experiment
            </button>
            {boards[0] && (
              <button className="btn" onClick={() => void createCard(dirname(boards[0].path), { open: true })}>
                <ListTodo /> New task
              </button>
            )}
            <button className="btn btn-primary" onClick={() => openNewEntryDialog({})}>
              <Plus /> New entry
            </button>
          </div>
        </header>

        {/* Tiles of different sizes that fill the width: the latest entry large, the week and the activity beside it. */}
        <div className="gc-home-bento">
          <section className="gc-panel gc-home-tile gc-home-continue">
            <header className="gc-panel-head">
              <h2>Continue</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate({ name: 'folder', path: LAYOUT.projects })}>
                All entries <ArrowRight />
              </button>
            </header>
            {recent.length === 0 ? (
              <div className="empty-state">
                <FlaskConical />
                <h3>No entries yet</h3>
                <p>Create your first entry, blank or from a template.</p>
                <button className="btn btn-primary" onClick={() => openNewEntryDialog({})}>
                  <FilePlus2 /> New entry
                </button>
              </div>
            ) : (
              <>
                {recent.slice(0, 1).map((d) => {
                  const st = statusOf(config.entryStatuses, d.status);
                  return (
                    <button
                      key={d.path}
                      className="gc-home-lead"
                      style={{ '--card-tone': `var(--c-${st?.color ?? 'gray'})` } as CSSProperties}
                      onClick={() => navigate({ name: 'doc', path: d.path })}
                    >
                      <span className="gc-home-icon">
                        <FlaskConical />
                      </span>
                      <span className="gc-home-lead-body">
                        <span className="gc-home-lead-title">{d.title}</span>
                        {own(d) && <span className="gc-home-lead-excerpt">{excerpt(own(d), 180)}</span>}
                        <span className="gc-home-lead-foot">
                          {d.id ? <span className="id-chip">{d.id}</span> : <span className="id-chip is-planned">{unnumberedEntryLabel(d)}</span>}
                          <StatusPill status={st} />
                          <span className="gc-home-when">edited {formatRelative(d.modified)}</span>
                        </span>
                      </span>
                    </button>
                  );
                })}
                {recent.length > 1 ? (
                  <ul className="gc-list">
                    {recent.slice(1).map((d) => {
                      const st = statusOf(config.entryStatuses, d.status);
                      return (
                        <li key={d.path}>
                          <button
                            className="gc-list-row gc-home-row"
                            style={{ '--card-tone': `var(--c-${st?.color ?? 'gray'})` } as CSSProperties}
                            onClick={() => navigate({ name: 'doc', path: d.path })}
                          >
                            <span className="gc-home-icon">
                              <FlaskConical />
                            </span>
                            <span className="gc-home-row-text">
                              <span className="gc-list-title">{d.title}</span>
                              {own(d) && <span className="gc-home-row-excerpt">{excerpt(own(d), 90)}</span>}
                            </span>
                            {d.id ? <span className="id-chip">{d.id}</span> : <span className="id-chip is-planned">{unnumberedEntryLabel(d)}</span>}
                            <StatusPill status={st} />
                            <span className="gc-list-when">{formatRelative(d.modified)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="gc-home-hint">Your next entries line up here.</p>
                )}
              </>
            )}
          </section>

          <section className="gc-panel gc-home-tile gc-home-week">
            <header className="gc-panel-head">
              <h2>This week</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate({ name: 'calendar' })}>
                Calendar <ArrowRight />
              </button>
            </header>
            {upcoming.length === 0 && overdue.length === 0 && overduePlans.length === 0 ? (
              <div className="empty-state">
                <CalendarDays />
                <p>Nothing scheduled this week.</p>
                <div className="gc-empty-actions">
                  <button className="btn btn-sm" onClick={() => openPlanDialog({})}>
                    <CalendarPlus /> Plan experiment
                  </button>
                  {boards[0] && (
                    <button className="btn btn-sm" onClick={() => void createCard(dirname(boards[0].path), { open: true })}>
                      <ListTodo /> Plan a task
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <ul className="gc-list">
                {overduePlans.map((d) => (
                  <li key={'p' + d.path} className="gc-list-action-row is-ready">
                    <button className="gc-list-row" onClick={() => navigate({ name: 'doc', path: d.path })}>
                      <FlaskConical className="gc-list-icon" />
                      <span className="gc-list-title">{d.title}</span>
                      <span className="pill pill-sq tone-blue">ready</span>
                    </button>
                    <button
                      className="btn btn-sm btn-primary gc-start-chip"
                      title="Assign an experiment ID and start now"
                      onClick={() => void startPlannedExperiment(d.path, { open: true })}
                    >
                      <Play /> Start
                    </button>
                  </li>
                ))}
                {overdue.map((d) => (
                  <li key={'o' + d.path}>
                    <button className="gc-list-row" onClick={() => openPeek(d.path)}>
                      <CheckSquare className="gc-list-icon" />
                      <span className="gc-list-title">{d.title}</span>
                      <span className="pill pill-sq tone-red">overdue</span>
                    </button>
                  </li>
                ))}
                {upcoming.map(({ d, span }) => {
                  const planned = d.kind === 'entry' && isPlannedEntry(d);
                  const ready = planned && span.start <= today;
                  if (planned) {
                    return (
                      <li key={d.path} className={`gc-list-action-row is-planned ${ready ? 'is-ready' : ''}`}>
                        <button className="gc-list-row" onClick={() => navigate({ name: 'doc', path: d.path })}>
                          <FlaskConical className="gc-list-icon" />
                          <span className="gc-list-title">{d.title}</span>
                          {ready && <span className="pill pill-sq tone-blue">ready</span>}
                          <span className="gc-list-when">
                            {span.start <= today
                              ? 'Today'
                              : new Date(span.start + 'T00:00:00').toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric' })}
                            {d.time && span.start >= today && ` · ${formatTime(d.time)}`}
                          </span>
                        </button>
                        <button
                          className={`btn btn-sm ${ready ? 'btn-primary' : ''} gc-start-chip`}
                          title="Assign an experiment ID and start now"
                          onClick={() => void startPlannedExperiment(d.path, { open: true })}
                        >
                          <Play /> Start
                        </button>
                      </li>
                    );
                  }
                  return (
                    <li key={d.path}>
                      <button
                        className="gc-list-row"
                        onClick={() => (d.kind === 'card' ? openPeek(d.path) : navigate({ name: 'doc', path: d.path }))}
                      >
                        {d.kind === 'card' ? <CheckSquare className="gc-list-icon" /> : <FlaskConical className="gc-list-icon" />}
                        <span className="gc-list-title">{d.title}</span>
                        <span className="gc-list-when">
                          {span.start <= today
                            ? 'Today'
                            : new Date(span.start + 'T00:00:00').toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric' })}
                          {d.kind === 'entry' && d.time && span.start >= today && ` · ${formatTime(d.time)}`}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="gc-panel gc-home-tile gc-home-activity">
            <header className="gc-panel-head">
              <h2>Activity</h2>
            </header>
            <ActivityGraph />
            <div className="gc-home-stats">
              <button onClick={() => navigate({ name: 'folder', path: LAYOUT.projects })}>
                <b>{entries.length}</b>
                <span>{entries.length === 1 ? 'entry' : 'entries'}</span>
              </button>
              <button onClick={() => navigate({ name: 'protocols' })}>
                <b>{protocols.length}</b>
                <span>{protocols.length === 1 ? 'protocol' : 'protocols'}</span>
              </button>
              <button onClick={() => navigate({ name: 'templates' })}>
                <b>{templates.length}</b>
                <span>{templates.length === 1 ? 'template' : 'templates'}</span>
              </button>
            </div>
          </section>

          <section className="gc-panel gc-home-tile gc-home-protocols">
            <header className="gc-panel-head">
              <h2>Protocols</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate({ name: 'protocols' })}>
                {plural(protocols.length, 'protocol')} <ArrowRight />
              </button>
            </header>
            {protocols.length === 0 ? (
              <div className="empty-state">
                <BookOpen />
                <p>Write your lab’s methods once and link them from every entry that uses them.</p>
                <div className="gc-empty-actions">
                  <button className="btn" onClick={() => openNewProtocolDialog()}>
                    <Plus /> New protocol
                  </button>
                  <button className="btn btn-ghost" onClick={() => void pickAndImportPdfs()}>
                    <FileUp /> Import PDF
                  </button>
                </div>
              </div>
            ) : (
              <ul className="gc-list">
                {topProtocols.map((d) => {
                  const used = protocolUse.get(d.path) ?? 0;
                  return (
                    <li key={d.path}>
                      <button className="gc-list-row" onClick={() => navigate({ name: 'doc', path: d.path })}>
                        <span className="id-chip">{d.id}</span>
                        <span className="gc-list-title">{d.title}</span>
                        {d.version && <span className="gc-list-sub mono">v{d.version}</span>}
                        <span className="gc-list-when">{used ? `linked ${used}×` : 'not linked yet'}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="gc-panel gc-home-tile gc-home-templates">
            <header className="gc-panel-head">
              <h2>Start from a template</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate({ name: 'templates' })}>
                {plural(templates.length, 'template')} · {plural(subtemplates, 'sub-template')} <ArrowRight />
              </button>
            </header>
            <div className="gc-template-chips">
              {templates.slice(0, 8).map((t) => (
                <button
                  key={t.path}
                  className="gc-template-chip"
                  title={t.description || undefined}
                  onClick={() => openNewEntryDialog({ templatePath: t.path })}
                >
                  <span className="gc-template-chip-icon">
                    <LayoutTemplate />
                  </span>
                  {t.title}
                  {(t.includes?.length ?? 0) > 0 && (
                    <span className="gc-template-uses" title={plural(t.includes!.length, 'sub-template')}>
                      <Blocks /> {t.includes!.length}
                    </span>
                  )}
                </button>
              ))}
              <button className="gc-template-chip is-blank" onClick={() => openNewEntryDialog({})}>
                <Plus /> Blank entry
              </button>
            </div>
          </section>
        </div>

        <footer className="gc-home-foot">
          <Logo size={18} />
          <span>
            {ABOUT.name} · created by <strong>{ABOUT.author}</strong>
          </span>
        </footer>
      </div>
    </div>
  );
}
