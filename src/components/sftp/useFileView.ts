import { useMemo, useState } from 'react';
import {
  loadFileView,
  nextSort,
  saveFileView,
  visibleFiles,
  type FileColumn,
  type FileItem,
  type FilePaneSide,
  type FileView,
} from '../../utils/fileList';
import { activeOnly, keepExisting, NO_SELECTION, type FileSelection } from '../../utils/fileSelection';
import { LOCAL_PATHS, POSIX_PATHS } from '../../utils/localPath';

const pathsOf = (files: readonly FileItem[]): string[] => files.map(({ path }) => path);

/** Folder that a list shows. Its files are the same array until they are loaded again. */
interface ShownFolder<T> {
  hostId: string;
  path: string;
  files: readonly T[];
}

/** What a list shows of a folder, in which order, and what is selected in it. */
export interface FileViewState<T extends FileItem = FileItem> {
  folder: ShownFolder<T>;
  rows: T[];
  /** Paths of `rows`. */
  order: string[];
  /** Entries without the filter. */
  total: number;
  view: FileView;
  filter: string;
  setFilter: (filter: string) => void;
  sortBy: (column: FileColumn) => void;
  toggleHidden: () => void;
  selection: FileSelection;
  setSelection: (selection: FileSelection) => void;
  /** Selected entries the list shows, from top to bottom. What the filter hides must not be deleted unseen. */
  selected: T[];
}

/** `hostId` is empty for this Mac. */
export function useFileView<T extends FileItem>(side: FilePaneSide, hostId: string, path: string, files: readonly T[]): FileViewState<T> {
  const [view, setView] = useState(() => loadFileView(side));
  const [filter, setFilter] = useState('');
  const [selection, setSelection] = useState<FileSelection>(NO_SELECTION);
  const [folder, setFolder] = useState<ShownFolder<T>>({ hostId, path, files });

  if (folder.files !== files || folder.path !== path || folder.hostId !== hostId) {
    setFolder({ hostId, path, files });
    if (folder.path !== path || folder.hostId !== hostId) {
      setFilter('');
      // After „one up“ the keyboard is at the folder one has come from.
      const origin = folder.hostId === hostId ? (side === 'local' ? LOCAL_PATHS : POSIX_PATHS).entryTowards(path, folder.path) : null;
      setSelection(activeOnly(files.some((file) => file.path === origin) ? origin : null));
    } else {
      setSelection(keepExisting(selection, pathsOf(visibleFiles(folder.files, view, filter).rows), pathsOf(files)));
    }
  }

  const { rows, total } = useMemo(() => visibleFiles(files, view, filter), [files, view, filter]);
  const order = useMemo(() => pathsOf(rows), [rows]);
  const selected = useMemo(() => rows.filter((file) => selection.selected.has(file.path)), [rows, selection]);

  const changeView = (next: FileView) => {
    setView(next);
    saveFileView(side, next);
  };

  return {
    folder,
    rows,
    order,
    total,
    view,
    filter,
    setFilter,
    sortBy: (column) => changeView({ ...view, sort: nextSort(view.sort, column) }),
    toggleHidden: () => changeView({ ...view, showHidden: !view.showHidden }),
    selection,
    setSelection,
    selected,
  };
}
