import React, { useEffect, useRef } from 'react';
import { Laptop, Server, Cable, X, Plus, ChevronDown, Pencil, RefreshCw, Radio, Layers, SquareArrowOutDownLeft, SquareArrowOutUpRight } from 'lucide-react';
import type { SSHHost, SSHSession } from '../../types';
import { HOST_COLOR_CLASSES, HOST_COLOR_NAMES } from '../../utils/hostGroups';
import { ProductionBadge } from '../hosts/ProductionBadge';
import { dragOutProps } from './dragOut';
import { describeReconnect, type PaneSessions, type SessionConnectionState } from './model';
import { shortcutName } from '../../utils/shortcuts';

interface TerminalTabBarProps {
  sessions: SSHSession[];
  /** Host of every SSH tab as it is saved now, by session id. */
  hostsBySession: ReadonlyMap<string, SSHHost>;
  activeSessionId: string | null;
  /** Sessions with a window of their own. A click brings it to the front. */
  detached: ReadonlyMap<string, unknown>;
  /** `place`: where the tab was dragged to on the screen. */
  onDetachSession: (id: string, place: { x: number; y: number }) => void;
  onAttachSession: (id: string) => void;
  /** Session per split pane (row-major); null when the view is not split. */
  splitPanes: PaneSessions | null;
  /** Members of the active broadcast group; null when broadcast is off. */
  broadcastIds: ReadonlySet<string> | null;
  bellSessionIds: Set<string>;
  activitySessionIds: Set<string>;
  connectionStates: Record<string, SessionConnectionState>;
  renamingId: string | null;
  renameValue: string;
  renameError: boolean;
  renameInputRef: React.RefObject<HTMLInputElement>;
  onRenameValueChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onBeginRename: (session: SSHSession) => void;
  onSelectSession: (id: string) => void;
  onCloseSession: (id: string) => void;
  isMenuOpen: boolean;
  onMenuButtonClick: (anchor: HTMLElement) => void;
  isWorkspacesMenuOpen: boolean;
  onWorkspacesButtonClick: (anchor: HTMLElement) => void;
}

/** Session tabs with status dot, marks of the host, split-pane badge, inline rename and the menu buttons. */
export const TerminalTabBar: React.FC<TerminalTabBarProps> = ({
  sessions,
  hostsBySession,
  activeSessionId,
  detached,
  onDetachSession,
  onAttachSession,
  splitPanes,
  broadcastIds,
  bellSessionIds,
  activitySessionIds,
  connectionStates,
  renamingId,
  renameValue,
  renameError,
  renameInputRef,
  onRenameValueChange,
  onCommitRename,
  onCancelRename,
  onBeginRename,
  onSelectSession,
  onCloseSession,
  isMenuOpen,
  onMenuButtonClick,
  isWorkspacesMenuOpen,
  onWorkspacesButtonClick,
}) => {
  const activeTabRef = useRef<HTMLDivElement | null>(null);

  const stripRef = useRef<HTMLDivElement | null>(null);

  // Keep the active tab reachable when the tab strip overflows, also after the window has become narrower.
  useEffect(() => {
    const showActiveTab = () => activeTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    showActiveTab();
    const observer = new ResizeObserver(showActiveTab);
    if (stripRef.current) observer.observe(stripRef.current);
    return () => observer.disconnect();
  }, [activeSessionId]);

  return (
    <div className="h-11 shrink-0 min-w-0 surface-chrome border-b border-zinc-800 flex items-center px-2 gap-2">
      <div ref={stripRef} role="tablist" aria-label="Terminal-Sitzungen" className="flex items-center gap-1 overflow-x-auto min-w-0 flex-1">
        {sessions.map((session) => {
          const isActive = session.id === activeSessionId;
          const isDetached = detached.has(session.id);
          const hasBell = !isActive && !isDetached && bellSessionIds.has(session.id);
          const hasActivity = !isActive && !isDetached && activitySessionIds.has(session.id);
          const state = connectionStates[session.id];
          const host = hostsBySession.get(session.id);
          const paneIndex = splitPanes ? splitPanes.indexOf(session.id) : -1;
          const tabTone = isActive
            ? 'bg-zinc-950 border-zinc-700 text-blue-400 shadow-[inset_0_-2px_0_0_rgb(var(--c-blue-500))]'
            : `${paneIndex >= 0 ? 'border-zinc-700' : 'border-transparent'} text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/60`;
          return (
            <div
              key={session.id}
              ref={isActive ? activeTabRef : undefined}
              className={`group shrink-0 flex items-center gap-1 px-2 py-1 rounded-lg border transition-colors ${tabTone}`}
              // While it is renamed the mouse selects text.
              {...(isDetached || renamingId === session.id ? {} : dragOutProps(session.id, onDetachSession, () => onSelectSession(session.id)))}
              onMouseDown={(event) => {
                // Suppress the middle-button autoscroll so the click can close the tab.
                if (event.button === 1) event.preventDefault();
                // No drag begins on the small buttons, which would take their click away.
                if ((event.target as HTMLElement).closest('button:not([role="tab"])')) event.preventDefault();
              }}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                onCloseSession(session.id);
              }}
            >
              {host?.color && (
                <span
                  title={`Farbe des Hosts: ${HOST_COLOR_NAMES[host.color]}`}
                  className={`shrink-0 w-1 h-4 rounded-full ${HOST_COLOR_CLASSES[host.color].dot}`}
                />
              )}
              {session.type === 'local' ? <Laptop className="w-3.5 h-3.5" /> : session.type === 'serial' ? <Cable className="w-3.5 h-3.5 text-amber-400" /> : <Server className="w-3.5 h-3.5" />}
              {state?.phase === 'connecting' ? (
                <span title="Verbinde …" aria-label="Verbinde" className="flex">
                  <RefreshCw className="w-3 h-3 text-zinc-400 animate-spin" />
                </span>
              ) : state && state.phase !== 'login' ? (
                <span title={`Verbinde neu … ${describeReconnect(state)}`} aria-label="Verbinde neu" className="flex">
                  <RefreshCw className="w-3 h-3 text-amber-400 animate-spin" />
                </span>
              ) : (
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    state
                      ? 'bg-amber-400'
                      : !session.connected
                        ? 'bg-red-500'
                        : hasBell
                          ? 'bg-amber-400 animate-ping'
                          : hasActivity
                            ? 'bg-sky-400 animate-pulse'
                            : 'bg-emerald-500'
                  }`}
                  title={state ? 'Anmeldung nötig' : hasBell ? 'Signalton (Bell)' : hasActivity ? 'Neue Ausgabe' : session.connected ? 'Verbunden' : 'Getrennt'}
                />
              )}
              {renamingId === session.id ? (
                <input
                  ref={renameInputRef}
                  aria-label="Sitzung umbenennen"
                  aria-invalid={renameError}
                  title={renameError ? 'Bitte einen nicht leeren Namen eingeben' : 'Enter: Speichern · Escape: Abbrechen'}
                  className={`w-40 text-xs text-zinc-100 bg-zinc-950 rounded border px-1 py-0.5 outline-none ${renameError ? 'border-red-500' : 'border-blue-500'}`}
                  value={renameValue}
                  onChange={(event) => onRenameValueChange(event.target.value)}
                  onBlur={onCancelRename}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === 'Enter') { event.preventDefault(); onCommitRename(); }
                    if (event.key === 'Escape') { event.preventDefault(); onCancelRename(); }
                  }}
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-label={`Sitzung ${session.title}${host?.isProduction ? ' (Produktivserver)' : ''}`}
                  title={isDetached ? `${session.title} · Klick zeigt das eigene Fenster` : `${session.title} · Doppelklick zum Umbenennen, aus dem Fenster ziehen für ein eigenes`}
                  onClick={() => onSelectSession(session.id)}
                  onDoubleClick={() => onBeginRename(session)}
                  className="max-w-[160px] truncate text-xs py-1 text-left cursor-pointer"
                >{session.title}</button>
              )}
              {isDetached && (
                <span title="In eigenem Fenster" aria-label="In eigenem Fenster" className="flex">
                  <SquareArrowOutUpRight className="w-3 h-3 text-blue-300" />
                </span>
              )}
              {host?.isProduction && <ProductionBadge />}
              {broadcastIds?.has(session.id) && (
                <span title="Empfängt Broadcast-Eingaben" aria-label="Broadcast" className="flex">
                  <Radio className="w-3 h-3 text-amber-400" />
                </span>
              )}
              {paneIndex >= 0 && (
                <span
                  title={`In Bereich ${paneIndex + 1} sichtbar`}
                  className="shrink-0 text-[10px] leading-4 font-medium px-1 rounded bg-blue-600/20 text-blue-300"
                >{paneIndex + 1}</span>
              )}
              {isDetached && (
                <button
                  type="button"
                  aria-label={`Sitzung ${session.title} zurück ins Hauptfenster`}
                  title="Zurück ins Hauptfenster"
                  onClick={() => onAttachSession(session.id)}
                  className="p-1 rounded hover:bg-zinc-700 cursor-pointer"
                ><SquareArrowOutDownLeft className="w-3 h-3" /></button>
              )}
              <button
                type="button"
                aria-label={`Sitzung ${session.title} umbenennen`}
                title="Sitzung umbenennen"
                onClick={() => onBeginRename(session)}
                className={`p-1 rounded hover:bg-zinc-700 transition-opacity cursor-pointer ${
                  isActive ? '' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
                }`}
              ><Pencil className="w-3 h-3" /></button>
              <button
                type="button"
                aria-label={`Sitzung ${session.title} schließen`}
                title={`Tab schließen (${shortcutName('⌘W', 'shell')})`}
                onClick={() => onCloseSession(session.id)}
                className="p-1 rounded hover:bg-zinc-700 cursor-pointer"
              ><X className="w-3 h-3" /></button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        aria-label="Tab-Gruppen"
        title="Tab-Gruppen: mehrere Tabs auf einmal öffnen"
        aria-haspopup="menu"
        aria-expanded={isWorkspacesMenuOpen}
        onClick={(event) => onWorkspacesButtonClick(event.currentTarget)}
        className="shrink-0 flex items-center gap-1 p-2 rounded text-zinc-200 hover:bg-zinc-800 cursor-pointer"
      ><Layers className="w-4 h-4" /><ChevronDown className="w-3 h-3" /></button>
      <button
        type="button"
        aria-label="Neue Sitzung"
        title="Neue Sitzung öffnen"
        aria-haspopup="menu"
        aria-expanded={isMenuOpen}
        onClick={(event) => onMenuButtonClick(event.currentTarget)}
        className="shrink-0 flex items-center gap-1 p-2 rounded text-zinc-200 hover:bg-zinc-800 cursor-pointer"
      ><Plus className="w-4 h-4" /><ChevronDown className="w-3 h-3" /></button>
    </div>
  );
};
