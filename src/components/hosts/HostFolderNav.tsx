import React from 'react';
import { Folder, FolderMinus, FolderPlus, MoreHorizontal, Server, Star, type LucideIcon } from 'lucide-react';
import { ALL_HOSTS, isSameView, type HostView } from '../../utils/hostGroups';
import type { DropProps, DropTarget } from './hostDrag';

export const NO_FOLDER_LABEL = 'Ohne Ordner';

export interface HostCounts {
  all: number;
  favorites: number;
  ungrouped: number;
  /** Of every folder, in the order they are shown. */
  folders: ReadonlyMap<string, number>;
}

interface HostFolderNavProps {
  view: HostView;
  counts: HostCounts;
  onChangeView: (view: HostView) => void;
  onNewFolder: () => void;
  /** Name of the folder whose menu is open. */
  openMenuOf: string | null;
  onOpenMenu: (name: string, anchor: HTMLElement) => void;
  dropProps: (target: DropTarget) => DropProps;
  isDropTarget: (target: DropTarget) => boolean;
}

interface Entry {
  view: HostView;
  label: string;
  count: number;
  icon: LucideIcon;
}

const entriesOf = ({ all, favorites, ungrouped, folders }: HostCounts): Entry[] => [
  { view: ALL_HOSTS, label: 'Alle', count: all, icon: Server },
  { view: { kind: 'favorites' }, label: 'Favoriten', count: favorites, icon: Star },
  ...Array.from(folders, ([name, count]) => ({ view: { kind: 'folder' as const, name }, label: name, count, icon: Folder })),
  ...(folders.size > 0 ? [{ view: { kind: 'folder' as const, name: '' }, label: NO_FOLDER_LABEL, count: ungrouped, icon: FolderMinus }] : []),
];

/** Value of a view in the `<select>`. */
const valueOf = (view: HostView): string => (view.kind === 'folder' ? `folder:${view.name}` : view.kind);

const DROP_CLASSES = 'ring-2 ring-inset ring-blue-500 bg-blue-500/20';

/** The folders beside the hosts. Hosts can be dropped on them. */
export const HostFolderNav: React.FC<HostFolderNavProps> = ({
  view, counts, onChangeView, onNewFolder, openMenuOf, onOpenMenu, dropProps, isDropTarget,
}) => (
  <nav aria-label="Ordner" className="space-y-0.5">
    {entriesOf(counts).map(({ view: target, label, count, icon: Icon }) => {
      const isActive = isSameView(view, target);
      const folder = target.kind === 'folder' ? target : null;
      const isDrop = folder !== null && isDropTarget(folder);
      return (
        <div
          key={valueOf(target)}
          {...(folder ? dropProps(folder) : {})}
          className={`group/folder flex items-center rounded-lg transition-colors ${
            isDrop ? DROP_CLASSES : isActive ? 'bg-blue-500/10' : 'hover:bg-zinc-900'
          }`}
        >
          <button
            type="button"
            aria-current={isActive ? 'true' : undefined}
            onClick={() => onChangeView(target)}
            title={label}
            className={`min-w-0 flex-1 flex items-center gap-2 pl-2.5 pr-1 py-2 rounded-lg text-left text-xs font-medium ${
              isActive ? 'text-blue-400' : 'text-zinc-300'
            }`}
          >
            <Icon className={`w-4 h-4 shrink-0 ${isActive ? '' : 'text-zinc-400'}`} />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <span className={`shrink-0 tabular-nums ${isActive ? '' : 'text-zinc-500'}`}>{count}</span>
          </button>
          {folder && (folder.name !== '' || count > 0) ? (
            <button
              type="button"
              data-menu-of={`group:${folder.name}`}
              onClick={(event) => onOpenMenu(folder.name, event.currentTarget)}
              aria-haspopup="menu"
              aria-expanded={openMenuOf === folder.name}
              aria-label={`Menü von „${label}“`}
              title="Alle öffnen, umbenennen …"
              className="shrink-0 p-1 mr-1 rounded-md text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 opacity-0 group-hover/folder:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 transition-opacity"
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
          ) : (
            <span className="shrink-0 w-7" />
          )}
        </div>
      );
    })}
    <button
      type="button"
      onClick={onNewFolder}
      {...dropProps({ kind: 'new' })}
      className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition-colors ${
        isDropTarget({ kind: 'new' }) ? DROP_CLASSES : ''
      }`}
    >
      <FolderPlus className="w-4 h-4 shrink-0" />
      Neuer Ordner
    </button>
    {counts.folders.size === 0 && (
      <p className="px-2.5 pt-1 text-[11px] leading-relaxed text-zinc-500">Zieh Hosts hierher, um sie in einen Ordner zu legen.</p>
    )}
  </nav>
);

/** The same choice where there is no room for the folders beside the hosts. */
export const HostFolderSelect: React.FC<Pick<HostFolderNavProps, 'view' | 'counts' | 'onChangeView' | 'onNewFolder'>> = ({
  view, counts, onChangeView, onNewFolder,
}) => {
  const entries = entriesOf(counts);
  return (
    <div className="flex items-center gap-2">
      <select
        aria-label="Ordner"
        value={valueOf(view)}
        onChange={(event) => {
          const chosen = entries.find((entry) => valueOf(entry.view) === event.target.value);
          if (chosen) onChangeView(chosen.view);
        }}
        className="min-w-0 flex-1 bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-blue-500"
      >
        {entries.map((entry) => (
          <option key={valueOf(entry.view)} value={valueOf(entry.view)}>{`${entry.label} (${entry.count})`}</option>
        ))}
      </select>
      <button
        type="button"
        onClick={onNewFolder}
        className="shrink-0 flex items-center gap-1.5 px-3 py-2 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 text-xs font-medium transition-colors"
      >
        <FolderPlus className="w-3.5 h-3.5" />
        Neuer Ordner
      </button>
    </div>
  );
};
