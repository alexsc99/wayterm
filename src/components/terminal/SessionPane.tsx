import React from 'react';
import type { SSHSession } from '../../types';
import { quoteShellPath } from '../../utils/snippets';
import { ConnectionBanner } from './ConnectionBanner';
import type { SessionConnectionState } from './model';

interface SessionPaneProps {
  session: SSHSession;
  visible: boolean;
  pane: number;
  highlightBroadcast: boolean;
  style: React.CSSProperties;
  /** True when this pane is the focused pane of a split; false in single view. */
  isFocusedPane: boolean;
  isProduction: boolean;
  header: React.ReactNode;
  connectionState?: SessionConnectionState;
  /** Element xterm opens into; must stay mounted for the session's lifetime. */
  surfaceRef: (element: HTMLDivElement | null) => void;
  onSurfacePointerDown: () => void;
  onTerminalFocus: () => void;
  onReconnect?: () => void;
  onCancelConnect?: () => void;
  onDuplicate?: () => void;
  /** Shell-quoted paths of files dropped onto the terminal. */
  onDropPaths: (paths: string[]) => void;
}

/** One session's terminal surface with the banner of a missing connection. */
export const SessionPane: React.FC<SessionPaneProps> = ({
  session,
  visible,
  pane,
  highlightBroadcast,
  style,
  isFocusedPane,
  isProduction,
  header,
  connectionState,
  surfaceRef,
  onSurfacePointerDown,
  onTerminalFocus,
  onReconnect,
  onCancelConnect,
  onDuplicate,
  onDropPaths,
}) => (
  <div
    data-session-id={session.id}
    data-pane={visible ? pane + 1 : undefined}
    data-focused-pane={isFocusedPane || undefined}
    aria-label={`Terminal ${session.title}${isProduction ? ' (Produktivserver)' : ''}`}
    className={`absolute min-w-0 min-h-0 flex flex-col overflow-hidden ${
      highlightBroadcast ? 'ring-1 ring-inset ring-amber-500/50' : ''
    }`}
    style={style}
    onPointerDown={(event) => {
      if ((event.target as HTMLElement).closest('[data-terminal-surface]')) onSurfacePointerDown();
    }}
    onFocusCapture={(event) => {
      if ((event.target as HTMLElement).closest('.xterm')) onTerminalFocus();
    }}
  >
    {isProduction && <div key="production" title="Produktivserver" className="shrink-0 h-[3px] bg-red-600" />}
    {header && <div key="header" className="shrink-0">{header}</div>}
    {!session.connected && visible && (
      <ConnectionBanner
        title={session.title}
        state={connectionState}
        onReconnect={onReconnect}
        onCancel={onCancelConnect}
        onDuplicate={onDuplicate}
      />
    )}
    <div
      key="terminal"
      data-terminal-surface
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={(e) => {
        const files = e.dataTransfer?.files;
        if (!files || files.length === 0) return;
        e.preventDefault();
        const paths = Array.from(files)
          .map((file) => window.electronAPI?.getPathForFile(file) ?? '')
          .filter((path) => path !== '')
          .map((path) => quoteShellPath(path));
        if (paths.length > 0) {
          onDropPaths(paths);
        }
      }}
      className="flex-1 min-w-0 min-h-0 p-2 overflow-hidden"
    >
      {/* xterm's FitAddon measures this element, so it must not carry padding or borders. */}
      <div ref={surfaceRef} className="h-full w-full min-w-0 min-h-0 overflow-hidden" />
    </div>
  </div>
);
