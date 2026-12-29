import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  Edit2,
  FolderGit2,
  FolderInput,
  IdCard,
  Key,
  KeyRound,
  Lock,
  MousePointerClick,
  Route,
  Send,
  Server,
  Square,
  Star,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { SSHHost } from '../../types';
import { HOST_COLOR_CLASSES, hostName } from '../../utils/hostGroups';
import { IS_WINDOWS } from '../../utils/platform';
import { describeForward, EXPOSED_FORWARD, isExposed } from '../../utils/tunnels';
import { ProductionBadge } from './ProductionBadge';

interface HostCardProps {
  host: SSHHost;
  /** The saved host that `jumpHostId` stands for, if it still exists. */
  jumpHost?: SSHHost;
  keyName: string;
  /** Name of the saved login it uses. */
  loginName?: string;
  hasTunnel: boolean;
  isSelected: boolean;
  /** Some host is selected: all cards show their checkbox. */
  isSelecting: boolean;
  isDragged: boolean;
  onSelect: (mode: SelectMode) => void;
  onClearSelection: () => void;
  onDragStart: (event: React.DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  isMenuOpen: boolean;
  onOpenMenu: (anchor: HTMLElement) => void;
  onToggleFavorite: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onConnectTerminal: () => void;
  onOpenSFTP: () => void;
  onOpenSCP: () => void;
  onStartTunnel: () => void;
  onStopTunnel: () => void;
}

/** Click on a card with a key held: ⌘ (on Windows Ctrl) adds or removes this one, Shift takes all up to it. */
export type SelectMode = 'toggle' | 'range';

const selectModeOf = (event: React.MouseEvent): SelectMode | null => {
  if (event.shiftKey) return 'range';
  return (IS_WINDOWS ? event.ctrlKey : event.metaKey) ? 'toggle' : null;
};

const stopPropagation = (event: React.SyntheticEvent): void => event.stopPropagation();

export const HostCard: React.FC<HostCardProps> = ({
  host,
  jumpHost,
  keyName,
  loginName,
  hasTunnel,
  isSelected,
  isSelecting,
  isDragged,
  onSelect,
  onClearSelection,
  onDragStart,
  onDragEnd,
  isMenuOpen,
  onOpenMenu,
  onToggleFavorite,
  onEdit,
  onDelete,
  onConnectTerminal,
  onOpenSFTP,
  onOpenSCP,
  onStartTunnel,
  onStopTunnel,
}) => {
  // `declined`: the button has the focus again.
  const [deletion, setDeletion] = useState<'idle' | 'asking' | 'declined'>('idle');
  /** The press a drag begins with. */
  const canDragRef = useRef(false);
  const name = hostName(host);
  const address = `${host.username}@${host.hostname}:${host.port}`;
  const forwards = host.portForwards ?? [];
  const lacksPassword = host.authType === 'password' && !host.password;
  const method = host.authType === 'key' ? `Key: ${keyName}` : lacksPassword ? 'Passwortabfrage bei Verbindung' : 'Passwort gespeichert';
  const MethodIcon = loginName !== undefined ? IdCard : host.authType === 'key' ? Key : Lock;

  return (
    <div
      role="group"
      aria-label={name}
      draggable
      onMouseDown={(event) => {
        // Two pixels are enough for a drag, and then there is no click: buttons, double clicks and selecting must not become one.
        canDragRef.current = !(event.target as HTMLElement).closest('button') && event.detail === 1 && !selectModeOf(event);
      }}
      onDragStart={(event) => {
        if (canDragRef.current) onDragStart(event);
        else event.preventDefault();
      }}
      onDragEnd={onDragEnd}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button')) return;
        const mode = selectModeOf(event);
        if (mode) onSelect(mode);
        else onClearSelection();
      }}
      onDoubleClick={(event) => {
        if (!selectModeOf(event)) onConnectTerminal();
      }}
      className={`group relative border rounded-xl p-4 flex flex-col justify-between gap-3.5 transition-all cursor-pointer select-none ${
        isSelected
          ? 'bg-blue-500/10 border-blue-500'
          : 'bg-zinc-900/70 hover:bg-zinc-900/90 border-zinc-800/80 hover:border-zinc-700'
      } ${isDragged ? 'opacity-50' : ''}`}
    >
      {host.color && (
        <span aria-hidden="true" className={`absolute left-0 inset-y-3 w-1 rounded-r-full ${HOST_COLOR_CLASSES[host.color].dot}`} />
      )}
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-3 min-w-0">
          <button
            type="button"
            role="checkbox"
            aria-checked={isSelected}
            aria-label={`${name} auswählen`}
            title={`Auswählen (auch ${IS_WINDOWS ? 'Strg' : '⌘'}-Klick auf die Karte)`}
            onClick={(event) => onSelect(event.shiftKey ? 'range' : 'toggle')}
            onDoubleClick={stopPropagation}
            className={`group/select w-9 h-9 rounded-lg border flex items-center justify-center shrink-0 mt-0.5 transition-colors ${
              isSelected ? 'bg-blue-600 border-blue-500 text-white' : 'bg-blue-500/10 hover:bg-blue-500/20 border-blue-500/20 text-blue-400'
            }`}
          >
            {isSelected ? (
              <Check className="w-4 h-4" />
            ) : (
              <>
                <Server className={`w-4 h-4 ${isSelecting ? 'hidden' : 'group-hover/select:hidden group-focus-visible/select:hidden'}`} />
                <Square className={`w-4 h-4 ${isSelecting ? '' : 'hidden group-hover/select:block group-focus-visible/select:block'}`} />
              </>
            )}
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="max-w-full flex items-center gap-2">
                <span className="font-semibold text-sm text-zinc-100 truncate" title={name}>
                  {name}
                </span>
                {host.isProduction && <ProductionBadge />}
              </span>
              <span className="text-xs text-zinc-400 font-mono truncate" title={address}>
                {address}
              </span>
            </div>
            <div className="text-xs text-zinc-500 mt-1 flex items-center gap-2">
              <span
                title={loginName !== undefined ? `Zugangsdaten „${loginName}“ · ${method}` : undefined}
                className={`flex items-center gap-1 truncate ${
                  lacksPassword ? 'text-amber-300' : host.authType === 'key' ? 'text-emerald-300' : 'text-zinc-400'
                }`}
              >
                <MethodIcon className="w-3 h-3 shrink-0" />
                <span className="truncate">
                  {loginName === undefined ? method : `${loginName}${lacksPassword ? ' · Passwort fehlt' : ''}`}
                </span>
              </span>
            </div>
            {(host.jumpHostId || host.proxyCommand || host.agentForwarding || forwards.length > 0) && (
              <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                {host.jumpHostId && (
                  <span
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium max-w-[12rem] ${
                      jumpHost ? 'border-sky-500/30 bg-sky-500/10 text-sky-300' : 'border-red-500/30 bg-red-500/10 text-red-300'
                    }`}
                    title={`Verbindung über Jump-Host ${jumpHost ? hostName(jumpHost) : 'gelöschter Host'}`}
                  >
                    <Route className="w-3 h-3 shrink-0" />
                    <span className="truncate">via {jumpHost ? hostName(jumpHost) : 'gelöschter Host'}</span>
                  </span>
                )}
                {host.proxyCommand && (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-sky-500/30 bg-sky-500/10 text-sky-300 text-[10px] font-medium"
                    title={`Verbindung über ${host.proxyCommand}`}
                  >
                    <Route className="w-3 h-3 shrink-0" />
                    Proxy-Befehl
                  </span>
                )}
                {host.agentForwarding && (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-violet-500/30 bg-violet-500/10 text-violet-300 text-[10px] font-medium"
                    title="SSH-Agent wird weitergeleitet"
                  >
                    <KeyRound className="w-3 h-3 shrink-0" />
                    Agent
                  </span>
                )}
                {forwards.length > 0 && (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-amber-500/30 bg-amber-500/10 text-amber-300 text-[10px] font-medium"
                    title={forwards.map(describeForward).join('\n')}
                  >
                    <ArrowRightLeft className="w-3 h-3 shrink-0" />
                    {forwards.length} {forwards.length === 1 ? 'Weiterleitung' : 'Weiterleitungen'}
                  </span>
                )}
                {forwards.some(isExposed) && (
                  <span className="inline-flex items-center gap-1 text-amber-300 text-[10px] font-medium">
                    <AlertTriangle className="w-3 h-3 shrink-0" />
                    {EXPOSED_FORWARD}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-0.5 shrink-0" onClick={stopPropagation} onDoubleClick={stopPropagation}>
          {deletion === 'asking' ? (
            <div
              className="flex items-center gap-1.5 bg-red-950/40 border border-red-500/30 px-2 py-1 rounded-lg"
              onKeyDown={(event) => {
                if (event.key === 'Escape') setDeletion('declined');
              }}
            >
              <span className="text-xs text-red-300 font-medium">Löschen?</span>
              <button
                type="button"
                onClick={() => {
                  onDelete();
                  setDeletion('declined');
                }}
                className="px-2 py-0.5 bg-red-600 hover:bg-red-500 text-white text-[11px] font-medium rounded transition-colors"
              >
                Ja
              </button>
              <button
                type="button"
                autoFocus
                onClick={() => setDeletion('declined')}
                className="px-2 py-0.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-[11px] rounded transition-colors"
              >
                Nein
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={(event) => {
                  // The card moves: the second click of a double click would hit the star of another host.
                  if (event.detail <= 1) onToggleFavorite();
                }}
                aria-pressed={host.favorite === true}
                aria-label={`Favorit: ${name}`}
                title={host.favorite ? 'Aus den Favoriten entfernen' : 'Zu den Favoriten hinzufügen'}
                className={`p-1.5 hover:bg-zinc-800 rounded-lg transition-colors ${host.favorite ? 'text-amber-400' : 'text-zinc-400 hover:text-zinc-200'}`}
              >
                <Star className={`w-4 h-4 ${host.favorite ? 'fill-current' : ''}`} />
              </button>
              <button
                type="button"
                onClick={onEdit}
                className="p-1.5 hover:bg-zinc-800 rounded-lg text-zinc-400 hover:text-zinc-200 transition-colors"
                aria-label={`${name} bearbeiten`}
                title="Bearbeiten"
              >
                <Edit2 className="w-4 h-4" />
              </button>
              <button
                type="button"
                autoFocus={deletion === 'declined'}
                onClick={() => setDeletion('asking')}
                className="p-1.5 hover:bg-red-500/10 rounded-lg text-zinc-400 hover:text-red-400 transition-colors"
                aria-label={`${name} löschen`}
                title="Löschen"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Quick Connection Actions & Double-click hint */}
      <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-zinc-800/60 mt-auto">
        <div className="min-w-0 flex flex-wrap items-center gap-1.5" onClick={stopPropagation} onDoubleClick={stopPropagation}>
          <button
            type="button"
            onClick={onConnectTerminal}
            className="group/button flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-blue-600 hover:text-white text-zinc-200 text-xs font-medium transition-colors border border-zinc-700"
            title="Terminal-Sitzung starten"
          >
            <Terminal className="w-3.5 h-3.5 text-blue-400 group-hover/button:text-white" />
            <span>Terminal</span>
          </button>

          <button
            type="button"
            onClick={onOpenSFTP}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-emerald-600 hover:text-white text-zinc-200 text-xs font-medium transition-colors border border-zinc-700"
            title="SFTP Dateimanager öffnen"
          >
            <FolderGit2 className="w-3.5 h-3.5 text-emerald-400" />
            <span>SFTP</span>
          </button>

          <button
            type="button"
            onClick={onOpenSCP}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-purple-600 hover:text-white text-zinc-200 text-xs font-medium transition-colors border border-zinc-700"
            title="SCP Befehl bauen"
          >
            <Send className="w-3.5 h-3.5 text-purple-400" />
            <span>SCP</span>
          </button>

          {forwards.length > 0 && (
            <button
              type="button"
              onClick={(event) => {
                // The second click of a double click would stop it again.
                if (event.detail > 1) return;
                if (hasTunnel) onStopTunnel();
                else onStartTunnel();
              }}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-amber-600 hover:text-white text-zinc-200 text-xs font-medium transition-colors border border-zinc-700"
              title={hasTunnel ? 'Weiterleitungen dieses Hosts beenden' : 'Weiterleitungen ohne Terminal starten'}
            >
              <ArrowRightLeft className="w-3.5 h-3.5 text-amber-400" />
              <span>{hasTunnel ? 'Tunnel stoppen' : 'Tunnel'}</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {forwards.length === 0 && (
            <span className="text-[11px] text-zinc-500 opacity-0 group-hover:opacity-100 transition-opacity hidden [@container_(min-width:76rem)]:flex items-center gap-1 select-none pointer-events-none">
              <MousePointerClick className="w-3 h-3 text-zinc-400" />
              <span>Doppelklick zum Verbinden</span>
            </span>
          )}
          <button
            type="button"
            data-menu-of={`host:${host.id}`}
            onClick={(event) => onOpenMenu(event.currentTarget)}
            onDoubleClick={stopPropagation}
            aria-haspopup="menu"
            aria-expanded={isMenuOpen}
            aria-label={`Ordner oder Zugangsdaten von ${name} ändern`}
            title="In einen Ordner verschieben, Zugangsdaten zuweisen"
            className="p-1.5 hover:bg-zinc-800 rounded-lg text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            <FolderInput className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
};
