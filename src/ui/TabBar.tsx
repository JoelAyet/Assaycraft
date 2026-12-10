import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { Blocks, BookMarked, BookOpen, CheckSquare, FileText, LayoutTemplate, NotebookPen, Plus, X } from 'lucide-react';
import { stem } from '../lib/path';
import type { DocKind, DocMeta } from '../notebook/model';
import { closeAllTabs, closeOtherTabs, closeTab, closeTabsToRight, navigate, reorderTabs, setState, useNotebook } from '../notebook/store';
import { openContextMenu } from './overlay';
import { statusOf } from './status';

function kindIcon(kind: DocKind) {
  switch (kind) {
    case 'protocol':
      return <BookOpen className="gc-tab-kind" />;
    case 'template':
      return <LayoutTemplate className="gc-tab-kind" />;
    case 'subtemplate':
      return <Blocks className="gc-tab-kind" />;
    case 'note':
      return <NotebookPen className="gc-tab-kind" />;
    case 'reference':
      return <BookMarked className="gc-tab-kind" />;
    case 'card':
      return <CheckSquare className="gc-tab-kind" />;
    case 'entry':
      return <NotebookPen className="gc-tab-kind" />;
    default:
      return <FileText className="gc-tab-kind" />;
  }
}

function tabTitle(meta: DocMeta, path: string): string {
  return meta.title?.trim() || stem(path) || 'Untitled';
}

export function TabBar() {
  const openTabs = useNotebook((s) => s.openTabs);
  const docs = useNotebook((s) => s.docs);
  const route = useNotebook((s) => s.route);
  const statuses = useNotebook((s) => s.config.entryStatuses);

  const stripRef = useRef<HTMLDivElement>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dropIdx, setDropIdx] = useState<number | null>(null);

  const tabs = openTabs.filter((p) => !!docs[p]);
  const activePath = route.name === 'doc' ? route.path : null;

  useEffect(() => {
    if (!activePath) return;
    const el = stripRef.current?.querySelector<HTMLElement>('[data-tab-active="true"]');
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activePath, tabs.length]);

  if (tabs.length === 0) return null;

  const focusTab = (index: number) => {
    const items = stripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]');
    items?.[index]?.focus();
  };

  const onTabKeyDown = (e: KeyboardEvent<HTMLDivElement>, path: string, idx: number) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      focusTab((idx + 1) % tabs.length);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      focusTab((idx - 1 + tabs.length) % tabs.length);
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusTab(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusTab(tabs.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      navigate({ name: 'doc', path });
    } else if (e.key === 'Delete') {
      e.preventDefault();
      const nextCount = tabs.length - 1;
      closeTab(path);
      if (nextCount > 0) {
        const nextFocus = Math.min(idx, nextCount - 1);
        requestAnimationFrame(() => focusTab(nextFocus));
      }
    }
  };

  const onTabContextMenu = (e: MouseEvent<HTMLDivElement>, path: string, idx: number) => {
    e.preventDefault();
    openContextMenu(e, [
      { label: 'Close tab', onSelect: () => closeTab(path) },
      { label: 'Close other tabs', disabled: tabs.length <= 1, onSelect: () => closeOtherTabs(path) },
      { label: 'Close tabs to the right', disabled: idx >= tabs.length - 1, onSelect: () => closeTabsToRight(path) },
      'sep',
      { label: 'Close all tabs', onSelect: () => closeAllTabs() },
    ]);
  };

  return (
    <div className="gc-tabbar">
      <div className="gc-tabbar-strip" ref={stripRef} role="tablist" aria-label="Open entries">
        {tabs.map((path, idx) => {
          const meta = docs[path];
          const active = activePath === path;
          const title = tabTitle(meta, path);
          const status = meta.kind === 'entry' ? statusOf(statuses, meta.status) : undefined;
          const rovable = active || (!activePath && idx === 0);
          return (
            <div
              key={path}
              role="tab"
              aria-selected={active}
              data-tab-active={active ? 'true' : undefined}
              tabIndex={rovable ? 0 : -1}
              className={`gc-tab${active ? ' active' : ''}${dragIdx === idx ? ' is-dragging' : ''}${
                dragIdx !== null && dropIdx === idx && dragIdx !== idx ? ' is-drop-target' : ''
              }`}
              title={meta.id ? `${meta.id} ${title}` : title}
              draggable
              onClick={() => navigate({ name: 'doc', path })}
              onMouseDown={(e) => {
                if (e.button === 1) e.preventDefault();
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  closeTab(path);
                }
              }}
              onContextMenu={(e) => onTabContextMenu(e, path, idx)}
              onKeyDown={(e) => onTabKeyDown(e, path, idx)}
              onDragStart={(e: DragEvent<HTMLDivElement>) => {
                setDragIdx(idx);
                setDropIdx(idx);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', path);
              }}
              onDragOver={(e: DragEvent<HTMLDivElement>) => {
                if (dragIdx === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dropIdx !== idx) setDropIdx(idx);
              }}
              onDrop={(e: DragEvent<HTMLDivElement>) => {
                e.preventDefault();
                if (dragIdx !== null && dragIdx !== idx) reorderTabs(dragIdx, idx);
                setDragIdx(null);
                setDropIdx(null);
              }}
              onDragEnd={() => {
                setDragIdx(null);
                setDropIdx(null);
              }}
            >
              {meta.kind === 'entry' ? <span className={`gc-status-dot tone-${status?.color ?? 'gray'}`} aria-hidden="true" /> : kindIcon(meta.kind)}
              {meta.id && <span className="gc-tab-id">{meta.id}</span>}
              <span className="gc-tab-title">{title}</span>
              <button
                type="button"
                className="gc-tab-close icon-btn"
                tabIndex={-1}
                aria-label={`Close ${title}`}
                title="Close tab"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(path);
                }}
              >
                <X />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="gc-tab-add icon-btn"
        title="Open or create document (⌘K)"
        aria-label="Open or create document"
        onClick={() => setState({ paletteOpen: true })}
      >
        <Plus />
      </button>
    </div>
  );
}
