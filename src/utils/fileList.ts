import type { LocalFileItem, RemoteFileItem } from '../types';

/** Entry in one of the two lists of the file manager. Only servers tell the permissions. */
export type FileItem = LocalFileItem & Partial<Pick<RemoteFileItem, 'permissions'>>;

export type FilePaneSide = 'local' | 'remote';

export type FileColumn = 'name' | 'size' | 'modified' | 'permissions';

export interface FileSort {
  column: FileColumn;
  isDescending: boolean;
}

/** How a list is shown, remembered for each side. */
export interface FileView {
  sort: FileSort;
  showHidden: boolean;
}

export const DEFAULT_FILE_VIEW: FileView = { sort: { column: 'name', isDescending: false }, showHidden: true };

const COLUMNS: readonly FileColumn[] = ['name', 'size', 'modified', 'permissions'];

// ── Order and filter ───────────────────────────────────────────────────

const collator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });

/** `file2` before `file10`. Names that only differ in upper and lower case keep a fixed order. */
const compareNames = (a: FileItem, b: FileItem): number =>
  collator.compare(a.name, b.name) || Number(a.name > b.name) - Number(a.name < b.name);

const COMPARE: Readonly<Record<FileColumn, (a: FileItem, b: FileItem) => number>> = {
  name: compareNames,
  // The size of a folder is not that of its content.
  size: (a, b) => (a.isDirectory ? 0 : a.size - b.size),
  modified: (a, b) => a.modifyTime - b.modifyTime,
  permissions: (a, b) => parseInt(a.permissions ?? '0', 8) - parseInt(b.permissions ?? '0', 8),
};

/** Folders always come first, and equal entries are sorted by name. */
export function sortFiles<T extends FileItem>(files: readonly T[], { column, isDescending }: FileSort): T[] {
  const direction = isDescending ? -1 : 1;
  return [...files].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return COMPARE[column](a, b) * direction || compareNames(a, b);
  });
}

/** After a click on the header: the same column turns round, sizes and dates start with the largest and newest. */
export const nextSort = (sort: FileSort, column: FileColumn): FileSort => ({
  column,
  isDescending: sort.column === column ? !sort.isDescending : column === 'size' || column === 'modified',
});

/** macOS and Linux write umlauts differently. */
const searchable = (text: string): string => text.normalize('NFC').toLocaleLowerCase('de');

/** What the list shows. `total` counts what it would show without the filter. */
export function visibleFiles<T extends FileItem>(
  files: readonly T[],
  { sort, showHidden }: FileView,
  filter: string
): { rows: T[]; total: number } {
  const listed = showHidden ? files : files.filter(({ name }) => !name.startsWith('.'));
  const needle = searchable(filter.trim());
  const matching = needle ? listed.filter(({ name }) => searchable(name).includes(needle)) : listed;
  return { rows: sortFiles(matching, sort), total: listed.length };
}

// ── Columns ────────────────────────────────────────────────────────────

const COLUMN_WIDTHS: Readonly<Record<Exclude<FileColumn, 'name'>, number>> = { size: 64, modified: 100, permissions: 52 };
const COLUMN_GAP = 8;
const MIN_NAME_WIDTH = 140;
/** Padding of the list and of a row on both sides, and the scrollbar. */
const LIST_PADDING = 38;

/** Columns for a list of this width. The names need room; of the others the sorted one is the last to go. */
export function columnsFor(listWidth: number, hasPermissions: boolean, sorted: FileColumn): FileColumn[] {
  const optional = (['size', 'modified', 'permissions'] as const)
    .filter((column) => column !== 'permissions' || hasPermissions)
    .sort((a, b) => Number(b === sorted) - Number(a === sorted));
  let free = listWidth - LIST_PADDING - MIN_NAME_WIDTH;
  const shown = new Set<FileColumn>(['name']);
  for (const column of optional) {
    free -= COLUMN_WIDTHS[column] + COLUMN_GAP;
    if (free < 0) break;
    shown.add(column);
  }
  return COLUMNS.filter((column) => shown.has(column));
}

/** For `grid-template-columns`. */
export const columnTemplate = (columns: readonly FileColumn[]): string =>
  columns.map((column) => (column === 'name' ? 'minmax(0, 1fr)' : `${COLUMN_WIDTHS[column]}px`)).join(' ');

// ── Texts ──────────────────────────────────────────────────────────────

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
const sizeFormat = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '–';
  let [value, unit] = [bytes, 0];
  // 1023.95 would be rounded to 1024.
  while (value >= 1023.95 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${sizeFormat.format(value)} ${SIZE_UNITS[unit]}`;
}

const shortTime = new Intl.DateTimeFormat('de-DE', { dateStyle: 'short', timeStyle: 'short' });
const longTime = new Intl.DateTimeFormat('de-DE', { dateStyle: 'full', timeStyle: 'medium' });

/** Times a server makes up can be outside of what a date can hold. */
const formatTime = (format: Intl.DateTimeFormat, time: number): string =>
  Number.isNaN(new Date(time).getTime()) ? '–' : format.format(time);

/** `24.12.26, 09:17` */
export const formatFileTime = (time: number): string => formatTime(shortTime, time);

/** Everything about an entry, for its tooltip: narrow lists do not show all of it. */
export function describeFile({ name, isDirectory, isSymlink, size, modifyTime, permissions }: FileItem): string {
  const kind = `${isDirectory ? 'Ordner' : 'Datei'}${isSymlink ? ' (Verknüpfung)' : ''}`;
  return [
    name,
    isDirectory ? kind : `${kind}, ${formatFileSize(size)}`,
    `Geändert: ${formatTime(longTime, modifyTime)}`,
    ...(permissions === undefined ? [] : [`Rechte: ${permissions}`]),
  ].join('\n');
}

/** `3 Dateien`, `1 Ordner` or, if there are both, `4 Einträge`. */
export function countFiles(items: readonly Pick<FileItem, 'isDirectory'>[]): string {
  const folders = items.filter(({ isDirectory }) => isDirectory).length;
  if (folders === items.length && folders > 0) return `${folders} Ordner`;
  if (folders > 0) return `${items.length} Einträge`;
  return `${items.length} ${items.length === 1 ? 'Datei' : 'Dateien'}`;
}

/** What is selected, in one line. Without folders also how large it is. */
export function describeSelection(items: readonly FileItem[]): string {
  if (items.length === 0) return 'Nichts ausgewählt';
  if (items.length === 1) return `Ausgewählt: ${items[0].name}${items[0].isDirectory ? ' (Ordner)' : ''}`;
  const size = items.some(({ isDirectory }) => isDirectory) ? '' : `, ${formatFileSize(items.reduce((sum, item) => sum + item.size, 0))}`;
  return `Ausgewählt: ${countFiles(items)}${size}`;
}

const MAX_LISTED_PATHS = 10;

/** One path in each line, for a tooltip. */
export function listPaths(paths: readonly string[]): string {
  const more = paths.length - MAX_LISTED_PATHS;
  return [...paths.slice(0, MAX_LISTED_PATHS), ...(more > 0 ? [`… und ${more} weitere`] : [])].join('\n');
}

// ── Paths ──────────────────────────────────────────────────────────────

/** Path of an entry of a folder. `.` is the start folder of a server. */
export function childPath(folder: string, name: string): string {
  const child = name.replace(/^\/+/, '');
  if (!folder || folder === '.') return child;
  return `${folder.replace(/\/+$/, '')}/${child}`;
}

/** Entry of `folder` that leads to `former`, the folder shown before; null if it is not in there. */
export function entryTowards(folder: string, former: string): string | null {
  const start = childPath(folder, '');
  if (!start.startsWith('/') || !former.startsWith(start)) return null;
  const name = former.slice(start.length).split('/')[0];
  return name ? childPath(folder, name) : null;
}

// ── Storage ────────────────────────────────────────────────────────────

const storageKey = (side: FilePaneSide): string => `putty_plus_files_${side}`;

/** Every part that cannot be used is replaced by the default. */
export function parseFileView(raw: string | null, side: FilePaneSide): FileView {
  let stored: { sort?: Partial<FileSort> | null; showHidden?: unknown } | null = null;
  try {
    stored = JSON.parse(raw ?? 'null');
  } catch {
    // Damaged: start again with the default.
  }
  const column = COLUMNS.find((candidate) => candidate === stored?.sort?.column);
  const isKnown = column !== undefined && (column !== 'permissions' || side === 'remote');
  return {
    sort: isKnown ? { column, isDescending: stored?.sort?.isDescending === true } : DEFAULT_FILE_VIEW.sort,
    showHidden: typeof stored?.showHidden === 'boolean' ? stored.showHidden : DEFAULT_FILE_VIEW.showHidden,
  };
}

export function loadFileView(side: FilePaneSide): FileView {
  try {
    return parseFileView(localStorage.getItem(storageKey(side)), side);
  } catch {
    return DEFAULT_FILE_VIEW;
  }
}

export function saveFileView(side: FilePaneSide, view: FileView): void {
  try {
    localStorage.setItem(storageKey(side), JSON.stringify(view));
  } catch {
    // Storage unavailable: the view simply is not remembered.
  }
}
