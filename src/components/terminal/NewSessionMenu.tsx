import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Laptop, Server, Cable, Plus, Search, Star } from 'lucide-react';
import type { SSHHost } from '../../types';
import { filterHosts } from '../../utils/hostFilter';
import { groupHosts, HOST_COLOR_CLASSES, hostName } from '../../utils/hostGroups';
import type { MenuPosition } from '../../hooks/useAnchoredMenu';
import { ProductionBadge } from '../hosts/ProductionBadge';

/** More hosts than this get a search field. */
const MAX_HOSTS_WITHOUT_SEARCH = 8;
const ITEM = 'w-full px-3 py-2 flex items-center gap-2 text-left hover:bg-zinc-800';

interface NewSessionMenuProps {
  menuRef: React.RefObject<HTMLDivElement>;
  position: MenuPosition;
  hosts: SSHHost[];
  onClose: () => void;
  /** Closes the menu without a choice. */
  onLeave: () => void;
  onNewLocalSession: () => void;
  onOpenSerialConnectModal?: () => void;
  onOpenNewHostModal?: () => void;
  onNewSessionFromHost: (host: SSHHost) => void;
}

/** Arrow keys go through the search field and the entries; within the field, Home and End belong to the text. */
function moveFocus(event: React.KeyboardEvent<HTMLElement>): void {
  const isInField = event.target instanceof HTMLInputElement;
  if (isInField && (event.key === 'Home' || event.key === 'End')) return;
  event.preventDefault();
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input, [role="menuitem"]'));
  const index = items.indexOf(document.activeElement as HTMLElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
}

/** Portal menu for opening a local, serial or saved SSH session (arrow-key navigable). */
export const NewSessionMenu: React.FC<NewSessionMenuProps> = ({
  menuRef,
  position,
  hosts,
  onClose,
  onLeave,
  onNewLocalSession,
  onOpenSerialConnectModal,
  onOpenNewHostModal,
  onNewSessionFromHost,
}) => {
  const [query, setQuery] = useState('');
  const isSearching = query.trim() !== '';
  const groups = useMemo(() => groupHosts(filterHosts(hosts, 'all', query)), [hosts, query]);
  const hasNamedGroups = useMemo(() => hosts.some(({ group }) => group), [hosts]);

  const openHost = (host: SSHHost) => {
    onClose();
    onNewSessionFromHost(host);
  };

  return createPortal(
    <div
      ref={menuRef}
      style={{ position: 'fixed', ...position, zIndex: 1000 }}
      className="flex flex-col bg-zinc-900 border border-zinc-700 rounded-xl shadow-2xl text-xs text-zinc-200 overflow-hidden"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) moveFocus(event);
        if (event.key === 'Tab') {
          event.preventDefault();
          onLeave();
        }
      }}
    >
      {hosts.length > MAX_HOSTS_WITHOUT_SEARCH && (
        <div className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-zinc-800">
          <Search className="w-4 h-4 shrink-0 text-zinc-400" />
          <input
            type="text"
            aria-label="Host suchen"
            placeholder="Host suchen (Enter: erster Treffer)"
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (isSearching && groups.length > 0) openHost(groups[0].hosts[0]);
            }}
            className="flex-1 min-w-0 bg-transparent text-zinc-100 placeholder-zinc-500 focus-visible:outline-none"
          />
        </div>
      )}
      <div role="menu" aria-label="Neue Sitzung öffnen" className="min-h-0 overflow-y-auto overscroll-contain py-1">
        {!isSearching && (
          <>
            <button role="menuitem" type="button" className={ITEM} onClick={() => { onClose(); onNewLocalSession(); }}>
              <Laptop className="w-4 h-4 text-blue-400 shrink-0" />Lokales Terminal (zsh)
            </button>
            {onOpenSerialConnectModal && (
              <button role="menuitem" type="button" className={ITEM} onClick={() => { onClose(); onOpenSerialConnectModal(); }}>
                <Cable className="w-4 h-4 text-amber-400 shrink-0" />Serielles Terminal (USB) …
              </button>
            )}
            {onOpenNewHostModal && (
              <button role="menuitem" type="button" className={`${ITEM} text-blue-400`} onClick={() => { onClose(); onOpenNewHostModal(); }}>
                <Plus className="w-4 h-4 shrink-0" />Neuen SSH-Host anlegen und verbinden …
              </button>
            )}
          </>
        )}
        {groups.map(({ name, hosts: members }, index) => {
          const heading = name || (hasNamedGroups ? 'Ohne Gruppe' : 'Gespeicherte SSH-Hosts');
          return (
            <div key={name} role="group" aria-label={heading}>
              <div
                title={heading}
                className={`px-3 pt-2 pb-1 truncate text-zinc-500 ${isSearching && index === 0 ? '' : 'border-t border-zinc-800'}`}
              >{heading}</div>
              {members.map((host) => (
                <button
                  key={host.id}
                  role="menuitem"
                  type="button"
                  aria-label={`SSH verbinden: ${hostName(host)}${host.isProduction ? ' (Produktivserver)' : ''}`}
                  title={`${host.username}@${host.hostname}:${host.port}`}
                  className={ITEM}
                  onClick={() => openHost(host)}
                >
                  <Server className={`w-4 h-4 shrink-0 ${host.color ? HOST_COLOR_CLASSES[host.color].text : ''}`} />
                  <span className="flex-1 min-w-0 break-words">{hostName(host)}</span>
                  {host.favorite && <Star aria-hidden="true" className="w-3 h-3 shrink-0 text-amber-400" fill="currentColor" />}
                  {host.isProduction && <ProductionBadge />}
                </button>
              ))}
            </div>
          );
        })}
        {isSearching && groups.length === 0 && (
          <p role="status" className="px-3 py-2 text-zinc-400">Kein Host passt zu dieser Suche.</p>
        )}
      </div>
    </div>,
    document.body
  );
};
