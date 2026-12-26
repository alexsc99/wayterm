import React, { useEffect, useId, useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { useVirtualRows } from '../../hooks/useVirtualRows';
import { columnsFor, columnTemplate, type FileColumn, type FileItem } from '../../utils/fileList';
import { activeOnly, clearSelected, extendTo, rowForKey, selectAll, selectOnly, toggleSelected } from '../../utils/fileSelection';
import { FileRow, type PaneAccent } from './FileRow';
import type { FileViewState } from './useFileView';
import { IS_WINDOWS } from '../../utils/platform';
import { hasCommandKey } from '../../utils/shortcuts';

const COLUMN_TITLES: Readonly<Record<FileColumn, string>> = {
  name: 'Name',
  size: 'Größe',
  modified: 'Geändert',
  permissions: 'Rechte',
};

const HEADER_HEIGHT = 26;

interface FileListProps<T extends FileItem> {
  listRef: RefObject<HTMLDivElement>;
  label: string;
  accent: PaneAccent;
  state: FileViewState<T>;
  hasPermissions: boolean;
  isLoading: boolean;
  /** Double click or Return. */
  onOpen: (file: T) => void;
  onGoUp: () => void;
  /** Leads to the filter. */
  onFind: () => void;
  onDelete?: () => void;
  onRename?: () => void;
  onDragStart: (event: React.DragEvent, files: T[]) => void;
}

/** Entry an event happened on. */
const rowIndexAt = (target: EventTarget): number =>
  Number((target as HTMLElement).closest<HTMLElement>('[data-index]')?.dataset.index ?? -1);

function useWidth(ref: RefObject<HTMLElement>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    // A hidden list has no width and keeps its columns.
    const measure = () => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** Files of one folder. The list has the focus as a whole, and tells which entry the keyboard is at. */
export function FileList<T extends FileItem>({
  listRef,
  label,
  accent,
  state,
  hasPermissions,
  isLoading,
  onOpen,
  onGoUp,
  onFind,
  onDelete,
  onRename,
  onDragStart,
}: FileListProps<T>): React.ReactElement {
  const { folder, rows, order, total, view: { sort }, filter, selection, setSelection, selected } = state;
  const listId = useId();
  const width = useWidth(listRef);
  const columns = useMemo(() => columnsFor(width, hasPermissions, sort.column), [width, hasPermissions, sort.column]);
  // A stable list keeps the rows from rendering again while the window changes its size.
  const [shownColumns, setShownColumns] = useState(columns);
  if (shownColumns.join() !== columns.join()) setShownColumns(columns);
  const template = columnTemplate(shownColumns);
  const virtual = useVirtualRows(listRef, rows.length, { rowGap: 2, headerHeight: HEADER_HEIGHT, padding: 4 });
  const { scrollToRow } = virtual;
  const activeIndex = selection.active === null ? -1 : order.indexOf(selection.active);
  const isActiveRendered = activeIndex >= virtual.start && activeIndex < virtual.end;

  // Another folder starts at its top, or at the entry one has come from.
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
    if (activeIndex >= 0) scrollToRow(activeIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- not when the keyboard moves on
  }, [folder.path, folder.hostId]);

  // The place of an error message or of a login button, whose focus would be lost otherwise.
  useEffect(() => {
    if (document.activeElement === document.body && listRef.current?.offsetParent) listRef.current.focus();
  }, [listRef]);

  const goTo = (index: number, event: React.KeyboardEvent) => {
    const path = order[index];
    if (event.shiftKey) setSelection(extendTo(selection, order, path));
    else if (event.altKey) setSelection({ ...activeOnly(path), selected: selection.selected });
    else setSelection(selectOnly(path));
    scrollToRow(index);
  };

  const handleCommandKey = (event: React.KeyboardEvent) => {
    if (event.shiftKey || event.altKey || (!IS_WINDOWS && event.ctrlKey)) return;
    if (event.key === 'ArrowUp') onGoUp();
    else if (event.key.toLowerCase() === 'a') setSelection(selectAll(selection, order));
    else if (event.key.toLowerCase() === 'f') onFind();
    else if (event.key === 'Backspace' && onDelete) onDelete();
    else return;
    event.preventDefault();
  };

  /** Like in the Explorer. */
  const handleWindowsKey = (event: React.KeyboardEvent): boolean => {
    if (event.key === 'Delete' && !event.altKey && !event.shiftKey && onDelete) onDelete();
    else if (event.key === 'ArrowUp' && event.altKey && !event.shiftKey) onGoUp();
    else return false;
    event.preventDefault();
    return true;
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    // The buttons of the header are inside of the list.
    if (event.target !== event.currentTarget) return;
    if (hasCommandKey(event)) return handleCommandKey(event);
    if (event.ctrlKey || (IS_WINDOWS && handleWindowsKey(event))) return;
    const next = rowForKey(event.key, activeIndex, rows.length, virtual.pageSize);
    if (next !== null) goTo(next, event);
    else if (event.key === 'Enter' && activeIndex >= 0 && !event.repeat) onOpen(rows[activeIndex]);
    else if (event.key === ' ' && activeIndex >= 0) setSelection(toggleSelected(selection, order[activeIndex]));
    else if (event.key === 'F2' && onRename) onRename();
    else if (event.key === 'Escape' && selection.selected.size > 0) setSelection(clearSelected(selection));
    else return;
    event.preventDefault();
  };

  const handleClick = (event: React.MouseEvent) => {
    listRef.current?.focus({ preventScroll: true });
    const path = order[rowIndexAt(event.target)];
    if (path === undefined) setSelection(clearSelected(selection));
    else if (event.shiftKey) setSelection(extendTo(selection, order, path, hasCommandKey(event)));
    else if (hasCommandKey(event)) setSelection(toggleSelected(selection, path));
    else setSelection(selectOnly(path));
  };

  const handleDoubleClick = (event: React.MouseEvent) => {
    const file = rows[rowIndexAt(event.target)];
    if (file && !event.shiftKey && !hasCommandKey(event)) onOpen(file);
  };

  const handleDragStart = (event: React.DragEvent) => {
    const file = rows[rowIndexAt(event.target)];
    if (!file) return event.preventDefault();
    if (selection.selected.has(file.path)) return onDragStart(event, selected);
    setSelection(selectOnly(file.path));
    onDragStart(event, [file]);
  };

  const emptyText = () => {
    if (isLoading) return 'Der Ordner wird geladen …';
    if (filter.trim()) return `Nichts passt zu „${filter.trim()}“.`;
    return folder.files.length > total ? 'Hier gibt es nur versteckte Dateien.' : 'Verzeichnis ist leer.';
  };

  return (
    <div
      ref={listRef}
      role="grid"
      aria-label={label}
      aria-multiselectable
      aria-rowcount={rows.length + 1}
      aria-busy={isLoading}
      aria-activedescendant={isActiveRendered ? `${listId}-${activeIndex}` : undefined}
      tabIndex={0}
      onScroll={virtual.onScroll}
      onKeyDown={handleKeyDown}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onDragStart={handleDragStart}
      className="group/files flex-1 min-h-0 overflow-y-auto overflow-x-hidden focus-visible:[outline-offset:-2px]"
    >
      <div
        role="row"
        aria-rowindex={1}
        style={{ gridTemplateColumns: template, height: HEADER_HEIGHT }}
        className="sticky top-0 z-10 grid items-center gap-2 px-3 border-b border-zinc-800 bg-zinc-900 text-[11px] text-zinc-400"
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {shownColumns.map((column) => {
          const isSorted = sort.column === column;
          const Arrow = sort.isDescending ? ArrowDown : ArrowUp;
          return (
            <div
              key={column}
              role="columnheader"
              aria-sort={isSorted ? (sort.isDescending ? 'descending' : 'ascending') : 'none'}
              className={`min-w-0 flex ${column === 'name' ? '' : 'justify-end'}`}
            >
              <button
                type="button"
                onClick={() => state.sortBy(column)}
                title={`Nach „${COLUMN_TITLES[column]}“ sortieren`}
                className={`flex items-center gap-0.5 rounded whitespace-nowrap hover:text-zinc-200 transition-colors focus-visible:[outline-offset:0px] ${
                  isSorted ? 'text-zinc-200 font-medium' : ''
                }`}
              >
                {COLUMN_TITLES[column]}
                {isSorted && <Arrow aria-hidden className="w-3 h-3 shrink-0" />}
              </button>
            </div>
          );
        })}
      </div>

      {rows.length === 0 ? (
        <div role="row" className="px-4 py-8 text-center text-xs text-zinc-500">
          <div role="gridcell" className="break-words">{emptyText()}</div>
        </div>
      ) : (
        <div role="rowgroup" className="p-1 space-y-0.5">
          {virtual.padTop > 0 && <div aria-hidden style={{ height: virtual.padTop }} />}
          {rows.slice(virtual.start, virtual.end).map((file, offset) => {
            const index = virtual.start + offset;
            return (
              <FileRow
                key={file.path}
                id={`${listId}-${index}`}
                index={index}
                file={file}
                columns={shownColumns}
                template={template}
                accent={accent}
                isSelected={selection.selected.has(file.path)}
                isActive={index === activeIndex}
              />
            );
          })}
          {virtual.padBottom > 0 && <div aria-hidden style={{ height: virtual.padBottom }} />}
        </div>
      )}
    </div>
  );
}
