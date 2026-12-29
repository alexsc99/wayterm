import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, FolderInput, FolderPlus, FolderX, IdCard, ListChecks, MoreHorizontal, Pencil, Terminal, X } from 'lucide-react';
import type { SavedLogin, SSHHost, SSHKeyFile, TunnelState } from '../../types';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { HostChanges, type HostChange } from '../../utils/hostChanges';
import { extendTo, NO_SELECTION, toggleSelected } from '../../utils/fileSelection';
import { moveGroup, moveHosts, patchHost } from '../../utils/hostEdit';
import { forgetMissingGroups, groupHosts, hostName, type HostGroup, type HostView } from '../../utils/hostGroups';
import { assignLogin, findLogin, keyName } from '../../utils/logins';
import { AssignLoginDialog } from './AssignLoginDialog';
import { DissolveGroupDialog, NewGroupDialog, OpenHostsDialog, RenameGroupDialog } from './GroupDialogs';
import { HostCard, type SelectMode } from './HostCard';
import { isSameTarget, startHostDrag, type DropProps, type DropTarget } from './hostDrag';
import { HostFolderNav, HostFolderSelect, NO_FOLDER_LABEL, type HostCounts } from './HostFolderNav';
import { HostListMenu, HostListMenuItem } from './HostListMenu';
import { useCollapsedGroups } from './useCollapsedGroups';
import type { HostFolders } from './useHostFolders';

const MAX_OPENED_AT_ONCE = 5;

/** `owner` is the button the menu belongs to: the one of a card or that of the selection. */
type OpenMenu =
  | { kind: 'hosts'; owner: string; ids: string[] }
  | { kind: 'group'; name: string; isInNav: boolean };

type OpenDialog =
  | { kind: 'rename' | 'dissolve'; name: string }
  | { kind: 'newGroup' | 'openHosts' | 'assignLogin'; hosts: SSHHost[] };

const EmptyHint: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="px-4 py-6 rounded-xl border border-dashed border-zinc-800 text-center text-xs text-zinc-500">{children}</p>
);

const EmptyFolder: React.FC = () => <EmptyHint>Dieser Ordner ist leer. Zieh Hosts hierher oder nimm das Ordner-Symbol auf ihrer Karte.</EmptyHint>;

interface HostListProps {
  /** All saved hosts. */
  hosts: SSHHost[];
  /** Those in the shown folder that match the search and the filter. */
  visibleHosts: SSHHost[];
  folders: HostFolders;
  view: HostView;
  onChangeView: (view: HostView) => void;
  /** Shown if the search or the filter finds nothing. */
  noMatches: React.ReactNode;
  /** A search or filter is active. Its hits are shown even in collapsed groups. */
  isFiltered: boolean;
  keys: SSHKeyFile[];
  /** Saved logins that hosts can share, sorted. */
  logins: SavedLogin[];
  /** Why they could not be read. */
  loginsProblem: string | null;
  /** Opens the dialog that manages them, for a new one with its form. */
  onOpenLogins: (isNew: boolean) => void;
  tunnels: TunnelState[];
  onEdit: (host: SSHHost) => void;
  onDeleteHost: (id: string) => void;
  onSaveHosts: (hosts: SSHHost[]) => Promise<boolean>;
  onConnectTerminal: (host: SSHHost) => void;
  onConnectHosts: (hosts: SSHHost[]) => void;
  onRunCommand: (hostIds: string[]) => void;
  onOpenSFTP: (host: SSHHost) => void;
  onOpenSCP: (host: SSHHost) => void;
  onStartTunnel: (hostId: string) => void;
  onStopTunnel: (hostId: string) => void;
}

/** The host cards in their folders, and the folders beside them. Without any folder there are only the cards. */
export const HostList: React.FC<HostListProps> = ({
  hosts,
  visibleHosts,
  folders: { folders, addFolder, renameFolder, removeFolder },
  view,
  onChangeView,
  noMatches,
  isFiltered,
  keys,
  logins,
  loginsProblem,
  onOpenLogins,
  tunnels,
  onEdit,
  onDeleteHost,
  onSaveHosts,
  onConnectTerminal,
  onConnectHosts,
  onRunCommand,
  onOpenSFTP,
  onOpenSCP,
  onStartTunnel,
  onStopTunnel,
}) => {
  const listRef = useRef<HTMLDivElement>(null);
  const contentId = useId();
  const [changes] = useState(() => new HostChanges(hosts));
  const { collapsed, editCollapsed } = useCollapsedGroups();
  const { menuAnchor, setMenuAnchor, menuRef, menuPosition } = useAnchoredMenu(listRef);
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  /** Menu buttons that take the focus after a change that has moved the former one; the first one that exists. */
  const focusAfterChangeRef = useRef<string[]>([]);

  const [selection, setSelection] = useState(NO_SELECTION);
  const [draggedIds, setDraggedIds] = useState<string[]>([]);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  /** For screen readers: a moved card is just somewhere else. */
  const [announcement, setAnnouncement] = useState('');

  const groups = useMemo((): HostGroup[] => {
    const filled = groupHosts(visibleHosts);
    if (view.kind !== 'all' || isFiltered) return filled;
    // Empty folders can only be seen where all are, and hosts can be dropped there too.
    const byName = new Map(filled.map((group) => [group.name, group]));
    const ungrouped = byName.get('');
    return [...folders.map((name) => byName.get(name) ?? { name, hosts: [] }), ...(ungrouped ? [ungrouped] : [])];
  }, [visibleHosts, view, isFiltered, folders]);
  const allGroups = useMemo(() => groupHosts(hosts), [hosts]);
  const groupSizes = useMemo(() => {
    const sizes = new Map(allGroups.map(({ name, hosts: members }) => [name, members.length]));
    return new Map(folders.map((name) => [name, sizes.get(name) ?? 0]));
  }, [allGroups, folders]);
  const hostsById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);
  const tunnelHostIds = useMemo(() => new Set(tunnels.map(({ hostId }) => hostId)), [tunnels]);
  const ungroupedCount = hosts.filter(({ group }) => !group).length;
  const counts: HostCounts = {
    all: hosts.length,
    favorites: hosts.filter(({ favorite }) => favorite).length,
    ungrouped: ungroupedCount,
    folders: groupSizes,
  };
  const hasSections = view.kind === 'all' && folders.length > 0;
  const isOpen = (name: string): boolean => !hasSections || isFiltered || !collapsed.has(name);
  /** The cards on the screen in their order. What is not among them is not moved, even if it was selected before. */
  const shownHosts = groups.filter(({ name }) => isOpen(name)).flatMap(({ hosts: members }) => members);
  const selectedHosts = shownHosts.filter(({ id }) => selection.selected.has(id));
  const isSelecting = selectedHosts.length > 0;

  useLayoutEffect(() => changes.update(hosts), [changes, hosts]);

  // A closed group that is gone must not come back closed: a new host in it would seem to be missing.
  useEffect(() => editCollapsed((names) => forgetMissingGroups(names, hosts)), [hosts, editCollapsed]);

  useEffect(() => {
    const wanted = focusAfterChangeRef.current;
    focusAfterChangeRef.current = [];
    if (wanted.length === 0 || document.activeElement !== document.body) return;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-menu-of]') ?? []);
    // There may be two for a folder, and one of them is hidden in a narrow window.
    const isShown = (button: HTMLElement) => button.getClientRects().length > 0;
    const target = wanted.map((name) => buttons.find((button) => button.dataset.menuOf === name && isShown(button))).find((button) => button);
    target?.focus();
  }, [hosts, folders]);

  useEffect(() => {
    if (!isSelecting) return;
    const clearOnEscape = (event: KeyboardEvent) => {
      // The page stays in the background while another one is shown.
      if (event.key !== 'Escape' || event.defaultPrevented || !listRef.current?.getClientRects().length) return;
      if (document.querySelector('[role="dialog"]')) return;
      setSelection(NO_SELECTION);
    };
    window.addEventListener('keydown', clearOnEscape);
    return () => window.removeEventListener('keydown', clearOnEscape);
  }, [isSelecting]);

  const closeMenu = () => {
    menuAnchor?.focus();
    setMenuAnchor(null);
  };

  const toggleMenu = (menu: OpenMenu, anchor: HTMLElement) => {
    if (menuAnchor === anchor) {
      setMenuAnchor(null);
      return;
    }
    setOpenMenu(menu);
    setMenuAnchor(anchor);
  };

  const toggleGroup = (name: string) => editCollapsed((names) => names.delete(name) || names.add(name));

  const changeHosts = (change: HostChange): Promise<boolean> => changes.apply(change, onSaveHosts);

  const changeAndFocus = async (menuButtons: string[], change: HostChange): Promise<boolean> => {
    focusAfterChangeRef.current = menuButtons;
    const isSaved = await changeHosts(change);
    if (!isSaved) focusAfterChangeRef.current = [];
    return isSaved;
  };

  const announceMove = (ids: string[], group: string | undefined) => {
    const moved = ids.length === 1 ? `„${hostName(hostsById.get(ids[0]) ?? { label: '', hostname: 'Host' })}“` : `${ids.length} Hosts`;
    setAnnouncement(group ? `${moved} in den Ordner „${group}“ verschoben.` : `${moved} aus dem Ordner genommen.`);
  };

  /** With `keepsFocus` it goes on from the moved hosts, for whoever has used the keyboard. After dragging it would only scroll. */
  const moveTo = async (ids: string[], group: string | undefined, keepsFocus = true): Promise<boolean> => {
    // What the button of the selection belongs to must be gone before the focus looks for a new place.
    const former = selection;
    setSelection(NO_SELECTION);
    const change: HostChange = (all) => moveHosts(all, ids, group);
    const isSaved = await (keepsFocus ? changeAndFocus([`host:${ids[0]}`, `group:${group ?? ''}`], change) : changeHosts(change));
    if (isSaved) announceMove(ids, group);
    else setSelection(former);
    return isSaved;
  };

  const createFolder = (name: string, members: SSHHost[]): Promise<boolean> =>
    members.length > 0 ? moveTo(members.map(({ id }) => id), name) : Promise.resolve(addFolder(name));

  const renameGroup = async (from: string, to: string): Promise<boolean> => {
    const [isMerging, wasCollapsed] = [groupSizes.has(to), collapsed.has(from)];
    const isSaved = await changeAndFocus([`group:${to}`], (all) => moveGroup(all, from, to));
    if (!isSaved) return false;
    editCollapsed((names) => {
      names.delete(from);
      if (wasCollapsed && !isMerging) names.add(to);
    });
    if (!renameFolder(from, to)) return false;
    if (view.kind === 'folder' && view.name === from) onChangeView({ kind: 'folder', name: to });
    return true;
  };

  const dissolveGroup = async (name: string): Promise<boolean> => {
    // Without another folder there is no heading any more.
    const memberButtons = hosts.filter(({ group }) => group === name).map(({ id }) => `host:${id}`);
    const isSaved = await changeAndFocus(['group:', ...memberButtons], (all) => moveGroup(all, name, undefined));
    if (!isSaved) return false;
    editCollapsed((names) => names.delete(name));
    return removeFolder(name);
  };

  /** Without a login they keep a copy of what they have as data of their own. */
  const giveLogin = async (targets: SSHHost[], login: SavedLogin | undefined): Promise<boolean> => {
    const isSaved = await changeHosts((all) => assignLogin(all, targets.map(({ id }) => id), login?.id));
    if (!isSaved) return false;
    const [who, isOne] = targets.length === 1 ? [`„${hostName(targets[0])}“`, true] : [`${targets.length} Hosts`, false];
    setAnnouncement(login ? `${who} ${isOne ? 'benutzt' : 'benutzen'} jetzt die Zugangsdaten „${login.name}“.` : `${who} ${isOne ? 'hat' : 'haben'} jetzt eigene Daten.`);
    return true;
  };

  const connectHosts = (targets: SSHHost[]) => {
    if (targets.length > MAX_OPENED_AT_ONCE) setDialog({ kind: 'openHosts', hosts: targets });
    else onConnectHosts(targets);
  };

  const select = (id: string, mode: SelectMode) => {
    const order = shownHosts.map((host) => host.id);
    // Without those that are not shown, or a range would bring them back.
    const current = { ...selection, selected: new Set(selectedHosts.map((host) => host.id)) };
    setSelection(mode === 'range' ? extendTo(current, order, id, true) : toggleSelected(current, id));
  };

  /** All selected hosts, if this one is among them. */
  const withSelected = (host: SSHHost): SSHHost[] => (selectedHosts.includes(host) ? selectedHosts : [host]);

  const dragHosts = (event: React.DragEvent<HTMLElement>, host: SSHHost) => {
    const dragged = withSelected(host);
    const ids = dragged.map(({ id }) => id);
    startHostDrag(event, ids, dragged.length === 1 ? hostName(host) : `${dragged.length} Hosts`);
    setDraggedIds(ids);
  };

  const endDrag = () => {
    setDraggedIds([]);
    setDropTarget(null);
  };

  const dropProps = (target: DropTarget): DropProps => {
    const group = target.kind === 'folder' ? target.name || undefined : undefined;
    const isUseful = target.kind === 'new' ? draggedIds.length > 0 : moveHosts(hosts, draggedIds, group).length > 0;
    if (!isUseful) return {};
    return {
      onDragOver: (event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (!isSameTarget(dropTarget, target)) setDropTarget(target);
      },
      onDragLeave: (event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null);
      },
      onDrop: (event) => {
        event.preventDefault();
        // The card can be gone before its drag has ended, and then nobody reports the end.
        endDrag();
        if (target.kind === 'new') setDialog({ kind: 'newGroup', hosts: hosts.filter(({ id }) => draggedIds.includes(id)) });
        else void moveTo(draggedIds, group, false);
      },
    };
  };

  const isDropTarget = (target: DropTarget): boolean => isSameTarget(dropTarget, target);

  const renderCards = (members: SSHHost[]) => (
    <div className="grid grid-cols-1 [@container_(min-width:42rem)]:grid-cols-2 gap-3">
      {members.map((host) => (
        <HostCard
          key={host.id}
          host={host}
          jumpHost={host.jumpHostId ? hostsById.get(host.jumpHostId) : undefined}
          keyName={keyName(host.keyPath, keys)}
          loginName={findLogin(logins, host)?.name}
          hasTunnel={tunnelHostIds.has(host.id)}
          isSelected={selection.selected.has(host.id)}
          isSelecting={isSelecting}
          isDragged={draggedIds.includes(host.id)}
          onSelect={(mode) => select(host.id, mode)}
          onClearSelection={() => setSelection(NO_SELECTION)}
          onDragStart={(event) => dragHosts(event, host)}
          onDragEnd={endDrag}
          isMenuOpen={menuAnchor !== null && openMenu?.kind === 'hosts' && openMenu.owner === host.id}
          onOpenMenu={(anchor) => toggleMenu({ kind: 'hosts', owner: host.id, ids: withSelected(host).map(({ id }) => id) }, anchor)}
          onToggleFavorite={() => void changeHosts((all) => patchHost(all, host.id, ({ favorite }) => ({ favorite: !favorite })))}
          onEdit={() => onEdit(host)}
          onDelete={() => onDeleteHost(host.id)}
          onConnectTerminal={() => onConnectTerminal(host)}
          onOpenSFTP={() => onOpenSFTP(host)}
          onOpenSCP={() => onOpenSCP(host)}
          onStartTunnel={() => onStartTunnel(host.id)}
          onStopTunnel={() => onStopTunnel(host.id)}
        />
      ))}
    </div>
  );

  const renderGroup = ({ name, hosts: members }: HostGroup, index: number) => {
    const isExpanded = isOpen(name);
    const target: DropTarget = { kind: 'folder', name };
    const label = name || NO_FOLDER_LABEL;
    const total = name ? groupSizes.get(name) ?? members.length : ungroupedCount;
    const Chevron = isExpanded ? ChevronDown : ChevronRight;
    return (
      <section
        key={name}
        aria-label={label}
        {...dropProps(target)}
        className={`space-y-2 rounded-xl ${isDropTarget(target) ? 'outline outline-2 outline-offset-4 outline-blue-500' : ''}`}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => toggleGroup(name)}
            disabled={isFiltered}
            aria-expanded={isExpanded}
            aria-controls={`${contentId}-${index}`}
            title={isFiltered ? 'Beim Suchen und Filtern sind alle Ordner offen' : isExpanded ? 'Ordner zuklappen' : 'Ordner aufklappen'}
            className="min-w-0 flex-1 flex items-center gap-2 px-1.5 py-1.5 rounded-lg text-left text-zinc-300 enabled:hover:bg-zinc-900 enabled:hover:text-zinc-100 transition-colors"
          >
            <Chevron className="w-4 h-4 shrink-0 text-zinc-400" />
            <span className={`truncate text-sm font-semibold ${name ? '' : 'text-zinc-400'}`}>{label}</span>
            <span className="shrink-0 text-xs text-zinc-500">
              {members.length === total ? total : `${members.length} von ${total}`}
            </span>
          </button>
          <button
            type="button"
            data-menu-of={`group:${name}`}
            onClick={(event) => toggleMenu({ kind: 'group', name, isInNav: false }, event.currentTarget)}
            aria-haspopup="menu"
            aria-expanded={menuAnchor !== null && openMenu?.kind === 'group' && !openMenu.isInNav && openMenu.name === name}
            aria-label={`Menü von „${label}“`}
            title="Alle öffnen, umbenennen …"
            className="shrink-0 p-1.5 hover:bg-zinc-800 rounded-lg text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
        </div>
        <div id={`${contentId}-${index}`} hidden={!isExpanded}>
          {isExpanded && (members.length > 0 ? renderCards(members) : <EmptyFolder />)}
        </div>
      </section>
    );
  };

  const renderHostsMenu = (targets: SSHHost[]) => {
    const what = targets.length === 1 ? hostName(targets[0]) : `${targets.length} Hosts`;
    const ids = targets.map(({ id }) => id);
    const areAllIn = (group: string) => targets.every((host) => (host.group ?? '') === group);
    const choose = (group: string) => {
      closeMenu();
      if (!areAllIn(group)) void moveTo(ids, group || undefined);
    };
    return (
      <HostListMenu menuRef={menuRef} position={menuPosition} label={`Ordner und Zugangsdaten von ${what}`} onClose={closeMenu}>
        <div className="px-3 pt-1 pb-1.5 text-zinc-500">
          {targets.length === 1 ? 'In Ordner verschieben' : `${what} in Ordner verschieben`}
        </div>
        {folders.map((name) => (
          <HostListMenuItem key={name} label={name} isChecked={areAllIn(name)} onClick={() => choose(name)} />
        ))}
        {folders.length > 0 && <div className="my-1 border-t border-zinc-800" />}
        <HostListMenuItem
          icon={FolderPlus}
          label="Neuer Ordner …"
          onClick={() => {
            closeMenu();
            setDialog({ kind: 'newGroup', hosts: targets });
          }}
        />
        <HostListMenuItem label="Kein Ordner" isChecked={areAllIn('')} onClick={() => choose('')} />
        <div className="my-1 border-t border-zinc-800" />
        <HostListMenuItem
          icon={IdCard}
          label="Zugangsdaten zuweisen …"
          onClick={() => {
            closeMenu();
            setDialog({ kind: 'assignLogin', hosts: targets });
          }}
        />
      </HostListMenu>
    );
  };

  const renderGroupMenu = ({ name, hosts: members }: HostGroup) => {
    const isPartial = members.length < (name ? groupSizes.get(name) ?? 0 : ungroupedCount);
    return (
      <HostListMenu menuRef={menuRef} position={menuPosition} label={`Ordner „${name || NO_FOLDER_LABEL}“`} onClose={closeMenu}>
        {members.length > 0 && (
          <>
            <HostListMenuItem
              icon={Terminal}
              label={isPartial ? `Angezeigte öffnen (${members.length})` : 'Alle öffnen'}
              onClick={() => {
                closeMenu();
                connectHosts(members);
              }}
            />
            <HostListMenuItem
              icon={ListChecks}
              label={isPartial ? `Befehl auf angezeigten ausführen … (${members.length})` : 'Befehl ausführen …'}
              onClick={() => {
                closeMenu();
                onRunCommand(members.map(({ id }) => id));
              }}
            />
          </>
        )}
        {name && (
          <>
            {members.length > 0 && <div className="my-1 border-t border-zinc-800" />}
            <HostListMenuItem
              icon={Pencil}
              label="Umbenennen …"
              onClick={() => {
                closeMenu();
                setDialog({ kind: 'rename', name });
              }}
            />
            <HostListMenuItem
              icon={FolderX}
              label="Ordner löschen …"
              onClick={() => {
                closeMenu();
                setDialog({ kind: 'dissolve', name });
              }}
            />
          </>
        )}
      </HostListMenu>
    );
  };

  const renderMenu = () => {
    if (!menuAnchor || !openMenu) return null;
    if (openMenu.kind === 'hosts') {
      const targets = hosts.filter(({ id }) => openMenu.ids.includes(id));
      return targets.length > 0 && renderHostsMenu(targets);
    }
    // The menu beside the hosts is about the whole folder, whatever is shown of it.
    const group = (openMenu.isInNav ? allGroups : groups).find(({ name }) => name === openMenu.name);
    return renderGroupMenu(group ?? { name: openMenu.name, hosts: [] });
  };

  const closeDialog = () => setDialog(null);

  const openNewFolder = () => setDialog({ kind: 'newGroup', hosts: [] });

  const renderContent = () => {
    if (hasSections && groups.length > 0) return groups.map(renderGroup);
    if (visibleHosts.length > 0) return renderCards(shownHosts);
    if (isFiltered) return noMatches;
    return view.kind === 'favorites' ? <EmptyHint>Noch keine Favoriten. Der Stern auf einer Karte macht einen Host dazu.</EmptyHint> : <EmptyFolder />;
  };

  return (
    <div ref={listRef} className="[container-type:inline-size]">
      <div className="flex flex-col [@container_(min-width:56rem)]:flex-row gap-5">
        <div className="hidden [@container_(min-width:56rem)]:block w-52 shrink-0">
          <div className="sticky top-6 max-h-[calc(100vh-7rem)] overflow-y-auto">
            <HostFolderNav
              view={view}
              counts={counts}
              onChangeView={onChangeView}
              onNewFolder={openNewFolder}
              openMenuOf={menuAnchor !== null && openMenu?.kind === 'group' && openMenu.isInNav ? openMenu.name : null}
              onOpenMenu={(name, anchor) => toggleMenu({ kind: 'group', name, isInNav: true }, anchor)}
              dropProps={dropProps}
              isDropTarget={isDropTarget}
            />
          </div>
        </div>
        <div className="[@container_(min-width:56rem)]:hidden">
          <HostFolderSelect view={view} counts={counts} onChangeView={onChangeView} onNewFolder={openNewFolder} />
        </div>
        <div className="min-w-0 flex-1 space-y-5">
          {renderContent()}
          {isSelecting && (
            <div
              role="toolbar"
              aria-label="Auswahl"
              data-selection-bar
              className="sticky bottom-4 z-10 mx-auto w-fit max-w-full flex flex-wrap items-center gap-1 pl-4 pr-1.5 py-1.5 rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl text-xs"
            >
              <span role="status" className="mr-2 font-medium text-zinc-200">{selectedHosts.length} ausgewählt</span>
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={menuAnchor !== null && openMenu?.kind === 'hosts' && openMenu.owner === ''}
                onClick={(event) => toggleMenu({ kind: 'hosts', owner: '', ids: selectedHosts.map(({ id }) => id) }, event.currentTarget)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-medium transition-colors"
              >
                <FolderInput className="w-3.5 h-3.5" />
                In Ordner verschieben
              </button>
              <button
                type="button"
                aria-haspopup="dialog"
                onClick={() => setDialog({ kind: 'assignLogin', hosts: selectedHosts })}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-medium transition-colors"
              >
                <IdCard className="w-3.5 h-3.5" />
                Zugangsdaten zuweisen
              </button>
              <button
                type="button"
                onClick={() => setSelection(NO_SELECTION)}
                aria-label="Auswahl aufheben"
                title="Auswahl aufheben (Esc)"
                className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </div>
      <p role="status" className="sr-only">{announcement}</p>
      {renderMenu()}
      {dialog?.kind === 'rename' && (
        <RenameGroupDialog name={dialog.name} groupSizes={groupSizes} onRename={(to) => renameGroup(dialog.name, to)} onClose={closeDialog} />
      )}
      {dialog?.kind === 'dissolve' && (
        <DissolveGroupDialog
          name={dialog.name}
          hostCount={groupSizes.get(dialog.name) ?? 0}
          onDissolve={() => dissolveGroup(dialog.name)}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'newGroup' && (
        <NewGroupDialog
          hosts={dialog.hosts}
          groups={folders}
          onCreate={(name) => createFolder(name, dialog.hosts)}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'assignLogin' && (
        <AssignLoginDialog
          hosts={dialog.hosts}
          logins={logins}
          keys={keys}
          problem={loginsProblem}
          onAssign={(login) => giveLogin(dialog.hosts, login)}
          onOpenLogins={() => onOpenLogins(!loginsProblem)}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'openHosts' && (
        <OpenHostsDialog hosts={dialog.hosts} onOpen={() => onConnectHosts(dialog.hosts)} onClose={closeDialog} />
      )}
    </div>
  );
};
