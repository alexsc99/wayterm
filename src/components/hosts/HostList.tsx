import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, FolderPlus, FolderX, ListChecks, MoreHorizontal, Pencil, Terminal } from 'lucide-react';
import type { SSHHost, SSHKeyFile, TunnelState } from '../../types';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { HostChanges, type HostChange } from '../../utils/hostChanges';
import { moveGroup, patchHost } from '../../utils/hostEdit';
import { forgetMissingGroups, groupHosts, hostName, type HostGroup } from '../../utils/hostGroups';
import { DissolveGroupDialog, NewGroupDialog, OpenHostsDialog, RenameGroupDialog } from './GroupDialogs';
import { HostCard } from './HostCard';
import { HostListMenu, HostListMenuItem } from './HostListMenu';
import { useCollapsedGroups } from './useCollapsedGroups';

const MAX_OPENED_AT_ONCE = 5;
const NO_GROUP_LABEL = 'Ohne Gruppe';

type OpenMenu = { kind: 'host'; hostId: string } | { kind: 'group'; name: string };

type OpenDialog =
  | { kind: 'rename' | 'dissolve'; name: string }
  | { kind: 'newGroup'; host: SSHHost }
  | { kind: 'openHosts'; hosts: SSHHost[] };

interface HostListProps {
  /** All saved hosts. */
  hosts: SSHHost[];
  /** Those that match the search and the filter. */
  visibleHosts: SSHHost[];
  /** A search or filter is active. Its hits are shown even in collapsed groups. */
  isFiltered: boolean;
  keys: SSHKeyFile[];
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

/** The host cards in their groups. Without any groups there are only the cards. */
export const HostList: React.FC<HostListProps> = ({
  hosts,
  visibleHosts,
  isFiltered,
  keys,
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

  const groups = useMemo(() => groupHosts(visibleHosts), [visibleHosts]);
  const groupSizes = useMemo(
    () => new Map(groupHosts(hosts).filter(({ name }) => name !== '').map(({ name, hosts: members }) => [name, members.length])),
    [hosts]
  );
  const hostsById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);
  const tunnelHostIds = useMemo(() => new Set(tunnels.map(({ hostId }) => hostId)), [tunnels]);
  const ungroupedCount = hosts.length - Array.from(groupSizes.values()).reduce((sum, size) => sum + size, 0);

  useLayoutEffect(() => changes.update(hosts), [changes, hosts]);

  // A closed group that is gone must not come back closed: a new host in it would seem to be missing.
  useEffect(() => editCollapsed((names) => forgetMissingGroups(names, hosts)), [hosts, editCollapsed]);

  useEffect(() => {
    const wanted = focusAfterChangeRef.current;
    focusAfterChangeRef.current = [];
    if (wanted.length === 0 || document.activeElement !== document.body) return;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-menu-of]') ?? []);
    const target = wanted.map((name) => buttons.find(({ dataset }) => dataset.menuOf === name)).find((button) => button);
    target?.focus();
  }, [hosts]);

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

  const moveHost = (hostId: string, group: string | undefined) =>
    changeAndFocus([`host:${hostId}`, `group:${group ?? ''}`], (all) => patchHost(all, hostId, () => ({ group })));

  const renameGroup = async (from: string, to: string): Promise<boolean> => {
    const [isMerging, wasCollapsed] = [groupSizes.has(to), collapsed.has(from)];
    const isSaved = await changeAndFocus([`group:${to}`], (all) => moveGroup(all, from, to));
    if (isSaved) {
      editCollapsed((names) => {
        names.delete(from);
        if (wasCollapsed && !isMerging) names.add(to);
      });
    }
    return isSaved;
  };

  const dissolveGroup = async (name: string): Promise<boolean> => {
    // Without another group there is no heading any more.
    const memberButtons = hosts.filter(({ group }) => group === name).map(({ id }) => `host:${id}`);
    const isSaved = await changeAndFocus(['group:', ...memberButtons], (all) => moveGroup(all, name, undefined));
    if (isSaved) editCollapsed((names) => names.delete(name));
    return isSaved;
  };

  const connectHosts = (targets: SSHHost[]) => {
    if (targets.length > MAX_OPENED_AT_ONCE) setDialog({ kind: 'openHosts', hosts: targets });
    else onConnectHosts(targets);
  };

  const keyNameOf = ({ keyPath }: SSHHost): string =>
    keys.find(({ path }) => path === keyPath)?.name ?? (keyPath ? keyPath.split(/[\\/]/).pop() ?? keyPath : 'SSH-Key');

  const renderCards = (members: SSHHost[]) => (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {members.map((host) => (
        <HostCard
          key={host.id}
          host={host}
          jumpHost={host.jumpHostId ? hostsById.get(host.jumpHostId) : undefined}
          keyName={keyNameOf(host)}
          hasTunnel={tunnelHostIds.has(host.id)}
          isMenuOpen={menuAnchor !== null && openMenu?.kind === 'host' && openMenu.hostId === host.id}
          onOpenMenu={(anchor) => toggleMenu({ kind: 'host', hostId: host.id }, anchor)}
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
    const isOpen = isFiltered || !collapsed.has(name);
    const label = name || NO_GROUP_LABEL;
    const total = name ? groupSizes.get(name) ?? members.length : ungroupedCount;
    const Chevron = isOpen ? ChevronDown : ChevronRight;
    return (
      <section key={name} aria-label={label} className="space-y-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => toggleGroup(name)}
            disabled={isFiltered}
            aria-expanded={isOpen}
            aria-controls={`${contentId}-${index}`}
            title={isFiltered ? 'Beim Suchen und Filtern sind alle Gruppen offen' : isOpen ? 'Gruppe zuklappen' : 'Gruppe aufklappen'}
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
            onClick={(event) => toggleMenu({ kind: 'group', name }, event.currentTarget)}
            aria-haspopup="menu"
            aria-expanded={menuAnchor !== null && openMenu?.kind === 'group' && openMenu.name === name}
            aria-label={`Menü der Gruppe „${label}“`}
            title="Alle öffnen, umbenennen …"
            className="shrink-0 p-1.5 hover:bg-zinc-800 rounded-lg text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
        </div>
        <div id={`${contentId}-${index}`} hidden={!isOpen}>
          {isOpen && renderCards(members)}
        </div>
      </section>
    );
  };

  const renderHostMenu = (host: SSHHost) => (
    <HostListMenu menuRef={menuRef} position={menuPosition} label={`Gruppe von ${hostName(host)}`} onClose={closeMenu}>
      <div className="px-3 pt-1 pb-1.5 text-zinc-500">In Gruppe verschieben</div>
      {Array.from(groupSizes.keys(), (name) => (
        <HostListMenuItem
          key={name}
          label={name}
          isChecked={host.group === name}
          onClick={() => {
            closeMenu();
            if (host.group !== name) void moveHost(host.id, name);
          }}
        />
      ))}
      {groupSizes.size > 0 && <div className="my-1 border-t border-zinc-800" />}
      <HostListMenuItem
        icon={FolderPlus}
        label="Neue Gruppe …"
        onClick={() => {
          closeMenu();
          setDialog({ kind: 'newGroup', host });
        }}
      />
      <HostListMenuItem
        label="Keine Gruppe"
        isChecked={!host.group}
        onClick={() => {
          closeMenu();
          if (host.group) void moveHost(host.id, undefined);
        }}
      />
    </HostListMenu>
  );

  const renderGroupMenu = ({ name, hosts: members }: HostGroup) => {
    const isPartial = members.length < (name ? groupSizes.get(name) ?? 0 : ungroupedCount);
    return (
      <HostListMenu menuRef={menuRef} position={menuPosition} label={`Gruppe „${name || NO_GROUP_LABEL}“`} onClose={closeMenu}>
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
        {name && (
          <>
            <div className="my-1 border-t border-zinc-800" />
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
              label="Gruppe auflösen"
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
    if (openMenu.kind === 'host') {
      const host = hostsById.get(openMenu.hostId);
      return host && renderHostMenu(host);
    }
    const group = groups.find(({ name }) => name === openMenu.name);
    return group && renderGroupMenu(group);
  };

  const closeDialog = () => setDialog(null);

  return (
    <div ref={listRef} className="space-y-5">
      {groupSizes.size > 0 ? groups.map(renderGroup) : renderCards(groups.flatMap(({ hosts: members }) => members))}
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
          host={dialog.host}
          groups={[...groupSizes.keys()]}
          onMove={(group) => moveHost(dialog.host.id, group)}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'openHosts' && (
        <OpenHostsDialog hosts={dialog.hosts} onOpen={() => onConnectHosts(dialog.hosts)} onClose={closeDialog} />
      )}
    </div>
  );
};
